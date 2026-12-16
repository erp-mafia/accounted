import { describe, expect, it } from 'vitest'
import { insertPostedJournalEntry, seedCompany } from '@/tests/pg/fixtures'
import { getPool, runAsServiceRole, withUserContext } from '@/tests/pg/setup'

/**
 * Covers 20261216174513_skattekonto_transactions_kronofogden_status: a
 * Kronofogden-only row (status 'kronofogden', src/lib/skatteverket/
 * skattekonto-open-rows.ts) is stored as the sync writes it, 0 kr at
 * Skatteverket and an amount at Kronofogden, and no write path can link it to
 * a verifikat, propose one for it or ignore it: not the signed-in owner
 * through RLS, not the service role the sync and the MCP tools run as. A
 * status outside the three is still refused, and a row Skatteverket later
 * completes becomes an ordinary booked row. A forecast from an older answer
 * never replaces a carried-out row (keep_carried_out_skattekonto_transactions).
 */

const CHECK_VIOLATION = { code: '23514' }

/** The row as the sync upserts it: the service role, ON CONFLICT on the dedup key. */
async function upsertAsSync(companyId: string, row: {
  dedupKey: string
  status: string
  beloppSkatteverket: number
  beloppKronofogden: number | null
  text?: string
}): Promise<string> {
  return runAsServiceRole(async (client) => {
    const res = await client.query<{ id: string }>(
      `INSERT INTO public.skattekonto_transactions
         (company_id, transaktionsidentitet, dedup_key, transaktionsdatum, transaktionstext,
          belopp_skatteverket, belopp_kronofogden, status, source)
       VALUES ($1, $2, $3, '2026-06-15', $4, $5, $6, $7, 'api')
       ON CONFLICT (company_id, dedup_key) DO UPDATE
         SET belopp_skatteverket = EXCLUDED.belopp_skatteverket,
             belopp_kronofogden = EXCLUDED.belopp_kronofogden,
             status = EXCLUDED.status,
             transaktionstext = EXCLUDED.transaktionstext
       RETURNING id`,
      [
        companyId,
        Number(row.dedupKey.replace('id:', '')),
        row.dedupKey,
        row.text ?? 'Inbetalt till KFM',
        row.beloppSkatteverket,
        row.beloppKronofogden,
        row.status,
      ],
    )
    return res.rows[0].id
  })
}

/** The sync's write of a forecast (a kommande row): upcoming, upserted on its key. */
async function upsertForecast(companyId: string, dedupKey: string, beloppSkatteverket: number): Promise<void> {
  await runAsServiceRole(async (client) => {
    await client.query(
      `INSERT INTO public.skattekonto_transactions
         (company_id, transaktionsidentitet, dedup_key, transaktionsdatum, forfallodatum, transaktionstext,
          belopp_skatteverket, belopp_kronofogden, status, source)
       VALUES ($1, $2, $3, '2026-07-12', '2026-07-12', 'Debiterad preliminärskatt', $4, NULL, 'upcoming', 'api')
       ON CONFLICT (company_id, dedup_key) DO UPDATE
         SET transaktionsdatum = EXCLUDED.transaktionsdatum,
             forfallodatum = EXCLUDED.forfallodatum,
             transaktionstext = EXCLUDED.transaktionstext,
             belopp_skatteverket = EXCLUDED.belopp_skatteverket,
             belopp_kronofogden = EXCLUDED.belopp_kronofogden,
             status = EXCLUDED.status`,
      [companyId, Number(dedupKey.replace('id:', '')), dedupKey, beloppSkatteverket],
    )
  })
}

async function rowByKey(companyId: string, dedupKey: string): Promise<{
  status: string
  transaktionstext: string
  belopp_skatteverket: string
  belopp_kronofogden: string | null
}> {
  const { rows } = await getPool().query(
    `SELECT status, transaktionstext, belopp_skatteverket, belopp_kronofogden
       FROM public.skattekonto_transactions WHERE company_id = $1 AND dedup_key = $2`,
    [companyId, dedupKey],
  )
  return rows[0]
}

function nextKey(): string {
  return `id:${Math.floor(Math.random() * 1_000_000_000) + 1}`
}

/** A company with its owner, a posted verifikat on 1630 and one Kronofogden-only row. */
async function companyWithKronofogdenRow(): Promise<{ ownerId: string; companyId: string; entryId: string; rowId: string }> {
  const { userId: ownerId, companyId, fiscalPeriodId } = await seedCompany()
  const entryId = await insertPostedJournalEntry({
    userId: ownerId,
    companyId,
    fiscalPeriodId,
    voucherNumber: 1,
    entryDate: '2026-06-15',
    description: 'Inbetalning skattekonto',
    lines: [
      { accountNumber: '1630', debitAmount: 500, creditAmount: 0 },
      { accountNumber: '1930', debitAmount: 0, creditAmount: 500 },
    ],
  })
  const rowId = await upsertAsSync(companyId, {
    dedupKey: nextKey(),
    status: 'kronofogden',
    beloppSkatteverket: 0,
    beloppKronofogden: 500,
  })
  return { ownerId, companyId, entryId, rowId }
}

describe('skattekonto_transactions: Kronofogden-only rows', () => {
  it('stores the row the sync writes: 0 kr at Skatteverket, the amount at Kronofogden', async () => {
    const { rowId } = await companyWithKronofogdenRow()
    const { rows } = await getPool().query(
      `SELECT status, belopp_skatteverket, belopp_kronofogden, journal_entry_id, is_ignored
         FROM public.skattekonto_transactions WHERE id = $1`,
      [rowId],
    )
    expect(rows[0]).toMatchObject({ status: 'kronofogden', journal_entry_id: null, is_ignored: false })
    expect(Number(rows[0].belopp_skatteverket)).toBe(0)
    expect(Number(rows[0].belopp_kronofogden)).toBe(500)
  })

  it('refuses a Kronofogden-only row with an amount at Skatteverket, or without one at Kronofogden', async () => {
    const { companyId } = await seedCompany()
    for (const amounts of [
      { beloppSkatteverket: -500, beloppKronofogden: 500 },
      { beloppSkatteverket: 0, beloppKronofogden: null },
      { beloppSkatteverket: 0, beloppKronofogden: 0 },
    ]) {
      await expect(
        upsertAsSync(companyId, { dedupKey: nextKey(), status: 'kronofogden', ...amounts }),
      ).rejects.toMatchObject({ ...CHECK_VIOLATION, constraint: 'skattekonto_transactions_kronofogden_row_inert' })
    }
  })

  it('still refuses any other status', async () => {
    const { companyId } = await seedCompany()
    await expect(
      upsertAsSync(companyId, { dedupKey: nextKey(), status: 'settled', beloppSkatteverket: -500, beloppKronofogden: null }),
    ).rejects.toMatchObject({ ...CHECK_VIOLATION, constraint: 'skattekonto_transactions_status_check' })
  })

  it('the owner cannot link, propose or ignore it through RLS', async () => {
    const { ownerId, entryId, rowId } = await companyWithKronofogdenRow()
    for (const set of [
      'journal_entry_id = $2',
      'suggested_journal_entry_id = $2, suggested_at = now()',
    ]) {
      await expect(
        withUserContext(ownerId, (client) =>
          client.query(`UPDATE public.skattekonto_transactions SET ${set} WHERE id = $1`, [rowId, entryId]),
        ),
      ).rejects.toMatchObject({ ...CHECK_VIOLATION, constraint: 'skattekonto_transactions_kronofogden_row_inert' })
    }
    await expect(
      withUserContext(ownerId, (client) =>
        client.query(`UPDATE public.skattekonto_transactions SET is_ignored = true WHERE id = $1`, [rowId]),
      ),
    ).rejects.toMatchObject({ ...CHECK_VIOLATION, constraint: 'skattekonto_transactions_kronofogden_row_inert' })
  })

  it('the service role cannot link, propose or ignore it either', async () => {
    const { entryId, rowId } = await companyWithKronofogdenRow()
    for (const [set, params] of [
      ['journal_entry_id = $2', [rowId, entryId]],
      ['suggested_journal_entry_id = $2, suggested_at = now()', [rowId, entryId]],
      ['is_ignored = true', [rowId]],
    ] as const) {
      await expect(
        runAsServiceRole((client) =>
          client.query(`UPDATE public.skattekonto_transactions SET ${set} WHERE id = $1`, [...params]),
        ),
      ).rejects.toMatchObject({ ...CHECK_VIOLATION, constraint: 'skattekonto_transactions_kronofogden_row_inert' })
    }
  })

  it('a row Skatteverket completes later becomes an ordinary booked row, which may be linked', async () => {
    const { ownerId, companyId, entryId, rowId } = await companyWithKronofogdenRow()
    const { rows: before } = await getPool().query<{ dedup_key: string }>(
      `SELECT dedup_key FROM public.skattekonto_transactions WHERE id = $1`,
      [rowId],
    )
    const sameId = await upsertAsSync(companyId, {
      dedupKey: before[0].dedup_key,
      status: 'booked',
      beloppSkatteverket: 500,
      beloppKronofogden: 500,
      text: 'Inbetalning bokförd',
    })
    expect(sameId).toBe(rowId)

    await withUserContext(ownerId, async (client) => {
      const res = await client.query(`UPDATE public.skattekonto_transactions SET journal_entry_id = $2 WHERE id = $1`, [rowId, entryId])
      expect(res.rowCount).toBe(1)
    })
  })

  it('a forecast from an older answer never replaces a row carried out since, at Kronofogden or at Skatteverket', async () => {
    const { companyId } = await seedCompany()
    const atKronofogden = nextKey()
    await upsertAsSync(companyId, { dedupKey: atKronofogden, status: 'kronofogden', beloppSkatteverket: 0, beloppKronofogden: 500 })
    const atSkatteverket = nextKey()
    await upsertAsSync(companyId, {
      dedupKey: atSkatteverket,
      status: 'booked',
      beloppSkatteverket: -1000,
      beloppKronofogden: null,
      text: 'Debiterad preliminärskatt',
    })

    await upsertForecast(companyId, atKronofogden, -700)
    await upsertForecast(companyId, atSkatteverket, -700)

    const kronofogden = await rowByKey(companyId, atKronofogden)
    expect(kronofogden).toMatchObject({ status: 'kronofogden', transaktionstext: 'Inbetalt till KFM' })
    expect(Number(kronofogden.belopp_skatteverket)).toBe(0)
    expect(Number(kronofogden.belopp_kronofogden)).toBe(500)
    const booked = await rowByKey(companyId, atSkatteverket)
    expect(booked.status).toBe('booked')
    expect(Number(booked.belopp_skatteverket)).toBe(-1000)
  })

  it('a forecast still updates a forecast, and a forecast still becomes a booked row', async () => {
    const { companyId } = await seedCompany()
    const key = nextKey()
    await upsertForecast(companyId, key, -700)
    await upsertForecast(companyId, key, -800)
    const forecast = await rowByKey(companyId, key)
    expect(forecast.status).toBe('upcoming')
    expect(Number(forecast.belopp_skatteverket)).toBe(-800)

    await upsertAsSync(companyId, {
      dedupKey: key,
      status: 'booked',
      beloppSkatteverket: -800,
      beloppKronofogden: null,
      text: 'Debiterad preliminärskatt',
    })
    expect((await rowByKey(companyId, key)).status).toBe('booked')
  })

  it('leaves booked rows as they were: a booked row may still be ignored', async () => {
    const { userId: ownerId, companyId } = await seedCompany()
    const rowId = await upsertAsSync(companyId, {
      dedupKey: nextKey(),
      status: 'booked',
      beloppSkatteverket: -1000,
      beloppKronofogden: null,
      text: 'Debiterad preliminärskatt',
    })
    await withUserContext(ownerId, async (client) => {
      const res = await client.query(`UPDATE public.skattekonto_transactions SET is_ignored = true WHERE id = $1`, [rowId])
      expect(res.rowCount).toBe(1)
    })
  })
})
