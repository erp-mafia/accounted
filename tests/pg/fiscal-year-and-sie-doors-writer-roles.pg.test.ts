/**
 * 20261207054000_fiscal_periods_writer_role_and_sie_execution_writers.sql
 *
 * The invoicing-only role (`invoicer`) writes nothing in the books, and a
 * viewer writes nothing at all. redate_fiscal_period and
 * delete_empty_fiscal_period shut out `viewer` alone, and
 * authorize_sie_execution (the actor check of the SIE import job RPCs)
 * admitted any role but viewer, so an invoicer's own session could move or
 * remove a räkenskapsår, or start an SIE import that puts the year on import
 * hold. fiscal_periods now carries the table-level writer guard
 * (enforce_company_writer_role) and the SIE actor must be owner, admin or
 * member, which the SIE worker's claim and stall sweep read the same way.
 * Writers keep every door.
 */
import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { getClient, getPool, runAsServiceRole, withUserContext } from '@/tests/pg/setup'
import {
  insertAuthUser,
  insertCompany,
  insertCompanyMember,
  insertFiscalPeriod,
  insertPostedJournalEntry,
} from '@/tests/pg/fixtures'

interface Book {
  ownerId: string
  companyId: string
  ghostId: string
  firstId: string
}

/** An empty first year before the company's real first year, which holds a verifikat. */
async function seedBook(): Promise<Book> {
  const ownerId = await insertAuthUser()
  const companyId = await insertCompany({ createdBy: ownerId, entityType: 'aktiebolag' })
  await insertCompanyMember({ companyId, userId: ownerId, role: 'owner' })
  const ghostId = await insertFiscalPeriod({
    userId: ownerId,
    companyId,
    periodStart: '2025-03-01',
    periodEnd: '2026-02-28',
    name: 'Räkenskapsår 2025/2026',
  })
  const firstId = await insertFiscalPeriod({
    userId: ownerId,
    companyId,
    periodStart: '2026-03-01',
    periodEnd: '2027-04-30',
    name: 'Räkenskapsår 2026/2027',
  })
  await getPool().query(`UPDATE public.fiscal_periods SET previous_period_id = $1 WHERE id = $2`, [ghostId, firstId])
  await insertPostedJournalEntry({
    userId: ownerId,
    companyId,
    fiscalPeriodId: firstId,
    entryDate: '2026-03-05',
    voucherNumber: 1,
  })
  return { ownerId, companyId, ghostId, firstId }
}

async function addMember(companyId: string, role: 'member' | 'viewer' | 'invoicer'): Promise<string> {
  const userId = await insertAuthUser()
  await insertCompanyMember({ companyId, userId, role })
  return userId
}

const REDATE = `SELECT public.redate_fiscal_period($1::uuid, $2::uuid, $3::date, $4::date, NULL::text, false, NULL::uuid) AS result`
const DELETE = `SELECT public.delete_empty_fiscal_period($1::uuid, $2::uuid, NULL::uuid) AS result`
const START_SIE = `SELECT (public.start_sie_import_job($1::uuid, $2::uuid, $3::uuid, 'import.se', $4, $5::jsonb)).id AS id`

function sieManifest(start: string, end: string): string {
  return JSON.stringify({
    input: { filename: 'import.se', options: {}, mappings: [], fiscalYear: { start, end } },
    file_storage_path: 'import.se',
  })
}

describe('a räkenskapsår is re-dated or removed only by those who keep the books (pg)', () => {
  it('refuses an invoicer re-dating a year from its session', async () => {
    const book = await seedBook()
    const invoicer = await addMember(book.companyId, 'invoicer')
    await expect(
      withUserContext(invoicer, (c) => c.query(REDATE, [book.companyId, book.firstId, '2026-03-01', '2027-03-31'])),
    ).rejects.toMatchObject({ code: '42501' })
  })

  it('refuses an invoicer removing the empty first year from its session', async () => {
    const book = await seedBook()
    const invoicer = await addMember(book.companyId, 'invoicer')
    await expect(
      withUserContext(invoicer, (c) => c.query(DELETE, [book.companyId, book.ghostId])),
    ).rejects.toMatchObject({ code: '42501' })
    const { rows } = await getPool().query(`SELECT 1 FROM public.fiscal_periods WHERE id = $1`, [book.ghostId])
    expect(rows).toHaveLength(1)
  })

  it('still lets a writing member re-date and remove', async () => {
    const book = await seedBook()
    const member = await addMember(book.companyId, 'member')
    const redated = await withUserContext(member, async (c) => {
      const { rows } = await c.query<{ result: { ok: boolean } }>(REDATE, [
        book.companyId,
        book.firstId,
        '2026-03-01',
        '2027-03-31',
      ])
      return rows[0]!.result
    })
    expect(redated).toMatchObject({ ok: true })

    const removed = await withUserContext(member, async (c) => {
      const { rows } = await c.query<{ result: { ok: boolean } }>(DELETE, [book.companyId, book.ghostId])
      return rows[0]!.result
    })
    expect(removed).toMatchObject({ ok: true })
  })
})

describe('an SIE import is run only for those who keep the books (pg)', () => {
  it('refuses an invoicer starting an import from its session, and the year stays free', async () => {
    const book = await seedBook()
    const invoicer = await addMember(book.companyId, 'invoicer')
    await expect(
      withUserContext(invoicer, (c) =>
        c.query(START_SIE, [book.companyId, invoicer, book.ghostId, 'c'.repeat(64), sieManifest('2025-03-01', '2026-02-28')]),
      ),
    ).rejects.toMatchObject({ code: '42501' })
    const { rows } = await getPool().query<{ import_hold: string | null }>(
      `SELECT import_hold FROM public.fiscal_periods WHERE id = $1`,
      [book.ghostId],
    )
    expect(rows[0]!.import_hold).toBeNull()
  })

  it('refuses a service-role door that names an invoicer as the actor', async () => {
    const book = await seedBook()
    const invoicer = await addMember(book.companyId, 'invoicer')
    await expect(
      runAsServiceRole((c) =>
        c.query(START_SIE, [book.companyId, invoicer, book.ghostId, 'd'.repeat(64), sieManifest('2025-03-01', '2026-02-28')]),
      ),
    ).rejects.toMatchObject({ code: '42501' })
  })

  it('still lets a writing member start an import', async () => {
    const book = await seedBook()
    const member = await addMember(book.companyId, 'member')
    const jobId = await withUserContext(member, async (c) => {
      const { rows } = await c.query<{ id: string }>(START_SIE, [
        book.companyId,
        member,
        book.ghostId,
        'e'.repeat(64),
        sieManifest('2025-03-01', '2026-02-28'),
      ])
      return rows[0]!.id
    })
    expect(jobId).toEqual(expect.any(String))
  })
})

async function actAsServiceRole(client: PoolClient): Promise<void> {
  await client.query(`SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true)`)
  await client.query(`SELECT set_config('request.jwt.claim.role', 'service_role', true)`)
  await client.query('SET LOCAL ROLE service_role')
}

describe('the SIE worker reads an actor who became an invoicer as one who can no longer write (pg)', () => {
  it('leaves the job unclaimed, and the sweep fails it at once and gives the year back', async () => {
    const client = await getClient()
    try {
      await client.query('BEGIN')
      const [company, actor, period, worker] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()]
      await client.query(
        `INSERT INTO auth.users (id, email, instance_id) VALUES ($1, $2, '00000000-0000-0000-0000-000000000000')`,
        [actor, `sie-invoicer-${actor}@test.invalid`],
      )
      await client.query(
        `INSERT INTO public.companies (id, name, entity_type, created_by) VALUES ($1, 'Synthetic SIE AB', 'aktiebolag', $2)`,
        [company, actor],
      )
      await client.query(`INSERT INTO public.company_members (company_id, user_id, role) VALUES ($1, $2, 'owner')`, [
        company,
        actor,
      ])
      await client.query(
        `INSERT INTO public.fiscal_periods (id, company_id, user_id, name, period_start, period_end)
         VALUES ($1, $2, $3, '2026', '2026-01-01', '2026-12-31')`,
        [period, company, actor],
      )

      await actAsServiceRole(client)
      const started = await client.query<{ id: string }>(START_SIE, [
        company,
        actor,
        period,
        'f'.repeat(64),
        sieManifest('2026-01-01', '2026-12-31'),
      ])
      const job = started.rows[0]!.id

      await client.query('RESET ROLE')
      await client.query(`UPDATE public.company_members SET role = 'invoicer' WHERE company_id = $1 AND user_id = $2`, [
        company,
        actor,
      ])
      await actAsServiceRole(client)

      const claimed = await client.query<{ id: string | null }>(
        'SELECT j.id FROM public.claim_sie_import_job($1, $2) j',
        [worker, job],
      )
      expect(claimed.rows[0]!.id).toBeNull()

      const swept = await client.query<{ r: { companyId: string } }>('SELECT r FROM public.sweep_stalled_sie_import_jobs() r')
      expect(swept.rows.map((row) => row.r).filter((r) => r.companyId === company)).toEqual([
        expect.objectContaining({ importId: job, outcome: 'failed', reason: 'actor_not_member', holdReleased: true }),
      ])

      await client.query('RESET ROLE')
      const { rows } = await client.query<{ job_state: string; import_hold: string | null }>(
        `SELECT i.job_state, p.import_hold
           FROM public.sie_imports i JOIN public.fiscal_periods p ON p.id = i.fiscal_period_id
          WHERE i.id = $1`,
        [job],
      )
      expect(rows[0]).toEqual({ job_state: 'failed', import_hold: null })
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
    }
  })
})

describe('fiscal_periods carries the table-level writer guard (pg)', () => {
  it('has aa_enforce_company_writer_role like the other company tables', async () => {
    const { rows } = await getPool().query<{ tgname: string }>(
      `SELECT tgname FROM pg_trigger
        WHERE tgrelid = 'public.fiscal_periods'::regclass
          AND tgfoid = 'public.enforce_company_writer_role'::regproc
          AND NOT tgisinternal`,
    )
    expect(rows.map((r) => r.tgname)).toEqual(['aa_enforce_company_writer_role'])
  })
})
