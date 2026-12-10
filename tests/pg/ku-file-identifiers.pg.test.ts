/**
 * pg-real tests for 20261209163917_ku_file_identifiers.sql: the identifiers
 * of each KU31 or KU20 kontrolluppgift a downloaded file carried are out of
 * reach for members (they hold a personnummer), one row per kontrolluppgift,
 * "never filed" always says by whom, the forms are checked, and the backfill
 * records the files downloaded before the table: a KU31 year once a file was
 * made, a KU20 year from its numbers, never a recipient without a
 * personnummer and never a migration reset source; run twice, it adds nothing.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool, runAsServiceRole, withUserContext } from './setup'
import { insertCompany, seedCompany } from './fixtures'

type Company = { userId: string; companyId: string }

const MIGRATION_PATH = join(process.cwd(), 'supabase/migrations/20261209163917_ku_file_identifiers.sql')

// Run the statement that ships, not a copy of it.
function backfillStatement(): string {
  const sql = readFileSync(MIGRATION_PATH, 'utf8')
  const start = sql.indexOf('-- backfill:begin')
  const end = sql.indexOf('-- backfill:end')
  expect(start).toBeGreaterThan(-1)
  expect(end).toBeGreaterThan(start)
  return sql.slice(start + '-- backfill:begin'.length, end)
}

async function party(company: Company, name: string): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.parties (id, company_id, user_id, display_name, kind, origin) VALUES ($1, $2, $3, $4, 'person', 'bolaget')`,
    [id, company.companyId, company.userId, name],
  )
  return id
}

async function personnummer(company: Company, partyId: string, hmacChar: string, last4: string): Promise<void> {
  await getPool().query(
    `INSERT INTO public.party_person_private (party_id, company_id, personnummer_encrypted, personnummer_hmac, personnummer_masked)
     VALUES ($1, $2, '\\x0102'::bytea, $3, $4)`,
    [partyId, company.companyId, hmacChar.repeat(64), `XXXXXXXX-${last4}`],
  )
}

const row = (company: Company, over: Record<string, unknown> = {}) => ({
  company_id: company.companyId,
  form: 'KU31',
  income_year: 2026,
  personnummer_hmac: 'a'.repeat(64),
  personnummer_masked: 'XXXXXXXX-1234',
  specification_number: 1,
  never_filed_at: null as string | null,
  never_filed_by: null as string | null,
  ...over,
})

async function insertRow(values: ReturnType<typeof row>) {
  return getPool().query(
    `INSERT INTO public.ku_file_identifiers
       (company_id, form, income_year, personnummer_encrypted, personnummer_hmac, personnummer_masked, specification_number, never_filed_at, never_filed_by)
     VALUES ($1, $2, $3, '\\x00'::bytea, $4, $5, $6, $7, $8)`,
    [values.company_id, values.form, values.income_year, values.personnummer_hmac, values.personnummer_masked, values.specification_number, values.never_filed_at, values.never_filed_by],
  )
}

describe('ku_file_identifiers', () => {
  it('is out of reach for members and reachable for the service role', async () => {
    const a = await seedCompany()
    await runAsServiceRole((client) =>
      client.query(
        `INSERT INTO public.ku_file_identifiers (company_id, form, income_year, personnummer_encrypted, personnummer_hmac, personnummer_masked, specification_number)
         VALUES ($1, 'KU20', 2026, '\\x00'::bytea, $2, 'XXXXXXXX-1234', 1)`,
        [a.companyId, 'c'.repeat(64)],
      ),
    )
    await expect(withUserContext(a.userId, (client) => client.query('SELECT id FROM public.ku_file_identifiers WHERE company_id = $1', [a.companyId]))).rejects.toMatchObject({ code: '42501' })
    await expect(
      withUserContext(a.userId, (client) =>
        client.query(
          `INSERT INTO public.ku_file_identifiers (company_id, form, income_year, personnummer_encrypted, personnummer_hmac, personnummer_masked, specification_number)
           VALUES ($1, 'KU20', 2026, '\\x00'::bytea, $2, 'XXXXXXXX-1234', 2)`,
          [a.companyId, 'd'.repeat(64)],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' })
    const seen = await runAsServiceRole(async (client) => (await client.query('SELECT form, specification_number::int AS n FROM public.ku_file_identifiers WHERE company_id = $1', [a.companyId])).rows)
    expect(seen).toEqual([{ form: 'KU20', n: 1 }])
  })

  it('holds one row per kontrolluppgift: KU type, inkomstår, FK215 and FK570', async () => {
    const a = await seedCompany()
    await insertRow(row(a))
    await expect(insertRow(row(a))).rejects.toMatchObject({ code: '23505' })
    // Another FK570, another person, another form or year: another kontrolluppgift.
    await insertRow(row(a, { specification_number: 2 }))
    await insertRow(row(a, { personnummer_hmac: 'b'.repeat(64) }))
    await insertRow(row(a, { form: 'KU20' }))
    await insertRow(row(a, { income_year: 2027 }))
  })

  it('says by whom a file was never filed, and checks the forms', async () => {
    const a = await seedCompany()
    await expect(insertRow(row(a, { never_filed_at: '2026-12-09T10:00:00Z' }))).rejects.toMatchObject({ code: '23514' })
    await expect(insertRow(row(a, { never_filed_by: a.userId }))).rejects.toMatchObject({ code: '23514' })
    await insertRow(row(a, { never_filed_at: '2026-12-09T10:00:00Z', never_filed_by: a.userId }))
    for (const bad of [
      { form: 'KU10' },
      { income_year: 1999 },
      { personnummer_hmac: 'A'.repeat(64) },
      { personnummer_masked: '198001011234' },
      { specification_number: 0 },
      { specification_number: 10_000_000_000 },
    ]) {
      await expect(insertRow(row(a, { specification_number: 5, ...bad }))).rejects.toMatchObject({ code: '23514' })
    }
  })
})

describe('the backfill: files downloaded before the table', () => {
  it('records KU31 years with a file made and KU20 numbers, with the register\'s personnummer; skips the rest; adds nothing run twice', async () => {
    const a = await seedCompany()
    const anna = await party(a, 'Anna Ek')
    const bo = await party(a, 'Bo Ek') // no personnummer on file: nothing to withdraw with
    await personnummer(a, anna, 'e', '1234')
    await getPool().query(`INSERT INTO public.ku31_filings (company_id, income_year, famansforetag, last_generated_at, last_generated_by) VALUES ($1, 2026, true, now(), $2)`, [a.companyId, a.userId])
    await getPool().query(`INSERT INTO public.ku31_filings (company_id, income_year, famansforetag) VALUES ($1, 2025, true)`, [a.companyId])
    await getPool().query(
      `INSERT INTO public.ku31_specification_numbers (company_id, income_year, party_id, specification_number, created_at)
       VALUES ($1, 2026, $2, 1, '2026-12-01T10:00:00Z'), ($1, 2026, $3, 2, '2026-12-01T10:00:00Z'), ($1, 2025, $2, 1, '2026-12-01T10:00:00Z')`,
      [a.companyId, anna, bo],
    )
    await getPool().query(`INSERT INTO public.ku20_specification_numbers (company_id, income_year, party_id, specification_number) VALUES ($1, 2026, $2, 3)`, [a.companyId, anna])

    await withUserContext(a.userId, async (client) => {
      await client.query('RESET ROLE')
      await client.query(backfillStatement())
      const rows = (
        await client.query(
          `SELECT form, income_year, specification_number::int AS n, party_id, recipient_name, personnummer_hmac, personnummer_masked,
                  last_in_file_at IS NOT NULL AS in_file, withdrawn_in_file_at, never_filed_at
             FROM public.ku_file_identifiers WHERE company_id = $1 ORDER BY form, income_year, specification_number`,
          [a.companyId],
        )
      ).rows
      expect(rows).toEqual([
        { form: 'KU20', income_year: 2026, n: 3, party_id: anna, recipient_name: 'Anna Ek', personnummer_hmac: 'e'.repeat(64), personnummer_masked: 'XXXXXXXX-1234', in_file: true, withdrawn_in_file_at: null, never_filed_at: null },
        { form: 'KU31', income_year: 2026, n: 1, party_id: anna, recipient_name: 'Anna Ek', personnummer_hmac: 'e'.repeat(64), personnummer_masked: 'XXXXXXXX-1234', in_file: true, withdrawn_in_file_at: null, never_filed_at: null },
      ])
      const ku31 = await client.query(`SELECT last_in_file_at FROM public.ku_file_identifiers WHERE company_id = $1 AND form = 'KU31'`, [a.companyId])
      expect(new Date(ku31.rows[0].last_in_file_at).toISOString()).toBe('2026-12-01T10:00:00.000Z')

      await client.query(backfillStatement())
      const again = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.ku_file_identifiers WHERE company_id = $1`, [a.companyId])
      expect(again.rows[0]!.n).toBe(2)
    })
  })

  it('never touches a migration reset source', async () => {
    const source = await seedCompany()
    const anna = await party(source, 'Anna Källa')
    await personnummer(source, anna, 'f', '5678')
    await getPool().query(`INSERT INTO public.ku31_filings (company_id, income_year, famansforetag, last_generated_at, last_generated_by) VALUES ($1, 2026, true, now(), $2)`, [source.companyId, source.userId])
    await getPool().query(`INSERT INTO public.ku31_specification_numbers (company_id, income_year, party_id, specification_number) VALUES ($1, 2026, $2, 1)`, [source.companyId, anna])
    await getPool().query(`INSERT INTO public.ku20_specification_numbers (company_id, income_year, party_id, specification_number) VALUES ($1, 2026, $2, 1)`, [source.companyId, anna])
    const replacement = await insertCompany({ createdBy: source.userId })
    await getPool().query(
      `INSERT INTO public.company_migration_resets (source_company_id, replacement_company_id, reason, confirmation_snapshot, source_counts)
       VALUES ($1, $2, 'owner confirmed archive and replace for the test', '{}', '{}')`,
      [source.companyId, replacement],
    )

    await withUserContext(source.userId, async (client) => {
      await client.query('RESET ROLE')
      // Must not raise: a row for the source trips block_migration_reset_source_mutation.
      await client.query(backfillStatement())
      const rows = await client.query(`SELECT id FROM public.ku_file_identifiers WHERE company_id = $1`, [source.companyId])
      expect(rows.rows).toEqual([])
    })
  })
})
