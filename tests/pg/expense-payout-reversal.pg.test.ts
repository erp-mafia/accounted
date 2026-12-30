import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { bookExpenseClaims, insertAuthUser, insertCompanyMember, insertPostedJournalEntry, seedCompany } from './fixtures'
import { getClient, getPool, withUserContext } from './setup'

/**
 * Covers 20261226230500_expense_payout_reversal_reopens_claims.
 *
 * A payout of utlägg marks its claims paid. Once its verifikat no longer
 * stands (a storno, or Radera verifikat) the claims are unpaid again, so they
 * can be paid out anew; a rättelse of the payout leaves them paid. The storno
 * itself, through reverseEntry and its hook over PostgREST, is in
 * tests/tool-pg/expense-payout-storno.tool.test.ts.
 */

type Company = Awaited<ReturnType<typeof seedCompany>>

/** A signed-in user's session that commits: each statement is one the app sends. */
async function asUser<T>(userId: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getClient()
  try {
    await client.query('BEGIN')
    await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: userId, role: 'authenticated' })])
    await client.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [userId])
    await client.query('SET LOCAL ROLE authenticated')
    const result = await fn(client)
    await client.query('COMMIT')
    return result
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

async function company(): Promise<Company> {
  const c = await seedCompany()
  await getPool().query(
    `INSERT INTO public.chart_of_accounts
       (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance, is_active)
     VALUES ($1, $2, '1930', 'Företagskonto', 1, 'asset', 'debit', true),
            ($1, $2, '2893', 'Skulder till närstående personer', 2, 'liability', 'credit', true)`,
    [c.userId, c.companyId],
  )
  return c
}

async function claim(c: Company, amount: number): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.expense_claims
       (id, company_id, user_id, claimant_name, description, expense_date, amount_sek, vat_sek, expense_account, liability_account)
     VALUES ($1, $2, $3, 'Ägare', 'Kvitto', '2026-05-20', $4, 0, '5410', '2893')`,
    [id, c.companyId, c.userId, amount],
  )
  await bookExpenseClaims([id])
  return id
}

type Payout = { ok: boolean; code?: string; batch_id: string; journal_entry_id: string }

async function payOut(c: Company, claimIds: string[]): Promise<Payout> {
  return asUser(c.userId, async (client) => {
    const { rows } = await client.query<{ r: Payout }>(
      `SELECT public.create_expense_payout_batch($1, $2::uuid[], '2026-05-31'::date, '1930') AS r`,
      [c.companyId, claimIds],
    )
    return rows[0]!.r
  })
}

/** What reverseEntry writes before its hooks: the storno, posted, and its original marked reversed. */
async function storno(c: Company, entryId: string): Promise<string> {
  const id = randomUUID()
  await asUser(c.userId, async (client) => {
    await client.query(
      `INSERT INTO public.journal_entries
         (id, user_id, company_id, fiscal_period_id, voucher_series, voucher_number, entry_date, description, source_type, reverses_id, status)
       SELECT $1, user_id, company_id, fiscal_period_id, voucher_series, 0, entry_date, 'Makulering', 'storno', id, 'draft'
         FROM public.journal_entries WHERE id = $2`,
      [id, entryId],
    )
    await client.query(
      `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount, sort_order)
       SELECT $1, account_number, credit_amount, debit_amount, sort_order FROM public.journal_entry_lines WHERE journal_entry_id = $2`,
      [id, entryId],
    )
    await client.query('SELECT public.commit_journal_entry($1::uuid, $2::uuid)', [c.companyId, id])
    await client.query(`UPDATE public.journal_entries SET status = 'reversed', reversed_by_id = $2 WHERE id = $1`, [entryId, id])
  })
  return id
}

/** What correctEntry writes: the storno and the corrected verifikat, with no hook run. */
async function correct(c: Company, entryId: string): Promise<string> {
  await storno(c, entryId)
  const id = randomUUID()
  await asUser(c.userId, async (client) => {
    await client.query(
      `INSERT INTO public.journal_entries
         (id, user_id, company_id, fiscal_period_id, voucher_series, voucher_number, entry_date, description, source_type, correction_of_id, status)
       SELECT $1, user_id, company_id, fiscal_period_id, voucher_series, 0, entry_date, 'Rättelse', 'correction', id, 'draft'
         FROM public.journal_entries WHERE id = $2`,
      [id, entryId],
    )
    await client.query(
      `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount, sort_order)
       SELECT $1, account_number, debit_amount, credit_amount, sort_order FROM public.journal_entry_lines WHERE journal_entry_id = $2`,
      [id, entryId],
    )
    await client.query('SELECT public.commit_journal_entry($1::uuid, $2::uuid)', [c.companyId, id])
  })
  return id
}

const reopen = (c: Company, batchId: string, userId = c.userId): Promise<number> =>
  asUser(userId, async (client) => {
    const { rows } = await client.query<{ n: number }>('SELECT public.reopen_expense_payout_claims($1, $2) AS n', [c.companyId, batchId])
    return rows[0]!.n
  })

const remove = (c: Company, entryId: string) =>
  asUser(c.userId, (client) => client.query('SELECT public.delete_last_voucher($1::uuid, $2::uuid)', [c.companyId, entryId]))

async function claims(ids: string[]) {
  const { rows } = await getPool().query<{ status: string; payout_batch_id: string | null }>(
    'SELECT status, payout_batch_id FROM public.expense_claims WHERE id = ANY($1::uuid[]) ORDER BY amount_sek',
    [ids],
  )
  return rows
}

const batchCount = async (c: Company) =>
  Number((await getPool().query('SELECT count(*) AS n FROM public.expense_payout_batches WHERE company_id = $1', [c.companyId])).rows[0].n)

const statusOf = async (entryId: string) =>
  (await getPool().query('SELECT status FROM public.journal_entries WHERE id = $1', [entryId])).rows[0]?.status

const OPEN = { status: 'registered', payout_batch_id: null }
const STORNO_KEPT = { code: 'PT409', message: 'JOURNAL_ENTRY_DELETE_EXPENSE_PAYOUT_STORNO' }

describe('a reversed payout of utlägg', () => {
  it('leaves its claims unpaid, and they are paid out again in a new payout', async () => {
    const c = await company()
    const ids = [await claim(c, 100), await claim(c, 250.5)]
    const first = await payOut(c, ids)
    expect(first).toMatchObject({ ok: true })
    await storno(c, first.journal_entry_id)
    // The bug: paid by a payout the books no longer hold.
    expect(await payOut(c, ids)).toMatchObject({ ok: false, code: 'ALREADY_PAID' })

    expect(await reopen(c, first.batch_id)).toBe(2)
    expect(await claims(ids)).toEqual([OPEN, OPEN])
    expect(await reopen(c, first.batch_id)).toBe(0)

    const second = await payOut(c, ids)
    expect(second).toMatchObject({ ok: true })
    // The first payout reaches the new one's claims no more.
    expect(await reopen(c, first.batch_id)).toBe(0)
    expect(await claims(ids)).toEqual(ids.map(() => ({ status: 'paid', payout_batch_id: second.batch_id })))
    expect(await batchCount(c)).toBe(2)
  })

  it('reopens nothing while the payout stands', async () => {
    const c = await company()
    const id = await claim(c, 100)
    const paid = await payOut(c, [id])

    expect(await reopen(c, paid.batch_id)).toBe(0)
    expect(await claims([id])).toEqual([{ status: 'paid', payout_batch_id: paid.batch_id }])
  })

  it('reopens nothing while a correction of the payout stands, and the claims once that is reversed', async () => {
    const c = await company()
    const id = await claim(c, 100)
    const paid = await payOut(c, [id])
    const correction = await correct(c, paid.journal_entry_id)
    expect(await reopen(c, paid.batch_id)).toBe(0)
    const again = await correct(c, correction)
    expect(await reopen(c, paid.batch_id)).toBe(0)

    const last = await storno(c, again)
    expect(await reopen(c, paid.batch_id)).toBe(1)
    expect(await claims([id])).toEqual([OPEN])

    // The corrected payout does not come back either.
    await expect(remove(c, last)).rejects.toMatchObject(STORNO_KEPT)
    expect(await statusOf(again)).toBe('reversed')
  })

  it('never reopens claims repaid with the salary', async () => {
    const c = await company()
    const id = await claim(c, 100)
    const entryId = await insertPostedJournalEntry({ ...c, sourceType: 'salary_payment', voucherNumber: 1 })
    const batchId = randomUUID()
    await getPool().query(
      `INSERT INTO public.expense_payout_batches
         (id, company_id, user_id, claimant_name, payout_date, cash_account, liability_account, total_sek, journal_entry_id)
       VALUES ($1, $2, $3, 'Ägare', '2026-05-25', '1930', '2893', 100, $4)`,
      [batchId, c.companyId, c.userId, entryId],
    )
    await getPool().query(`UPDATE public.expense_claims SET status = 'paid', payout_batch_id = $2 WHERE id = $1`, [id, batchId])

    expect(await reopen(c, batchId)).toBe(0)
    expect(await claims([id])).toEqual([{ status: 'paid', payout_batch_id: batchId }])
  })

  it('is reopened by neither a viewer nor a person outside the company', async () => {
    const c = await company()
    const id = await claim(c, 100)
    const paid = await payOut(c, [id])
    await storno(c, paid.journal_entry_id)
    const viewer = await insertAuthUser()
    await insertCompanyMember({ companyId: c.companyId, userId: viewer, role: 'viewer' })

    for (const userId of [viewer, await insertAuthUser()]) {
      // Refused, or no row it may write: either way the claim is as it was.
      await reopen(c, paid.batch_id, userId).catch(() => 0)
      expect(await claims([id])).toEqual([{ status: 'paid', payout_batch_id: paid.batch_id }])
    }
    await withUserContext(c.userId, async (client) => {
      const { rows } = await client.query(`SELECT has_function_privilege('anon', 'public.reopen_expense_payout_claims(uuid, uuid)', 'EXECUTE') AS anon`)
      expect(rows[0].anon).toBe(false)
    })
  })
})

describe('Radera verifikat and a payout of utlägg', () => {
  it('on the payout leaves its claims unpaid and takes the payout with it', async () => {
    const c = await company()
    const ids = [await claim(c, 100), await claim(c, 200)]
    const paid = await payOut(c, ids)

    await remove(c, paid.journal_entry_id)

    expect(await claims(ids)).toEqual([OPEN, OPEN])
    expect(await batchCount(c)).toBe(0)
    expect(await payOut(c, ids)).toMatchObject({ ok: true })
  })

  it('on its storno is refused once the claims are unpaid again', async () => {
    const c = await company()
    const id = await claim(c, 100)
    const paid = await payOut(c, [id])
    const stornoId = await storno(c, paid.journal_entry_id)
    await reopen(c, paid.batch_id)

    await expect(remove(c, stornoId)).rejects.toMatchObject(STORNO_KEPT)
    expect(await statusOf(stornoId)).toBe('posted')
    expect(await statusOf(paid.journal_entry_id)).toBe('reversed')
    expect(await claims([id])).toEqual([OPEN])
  })

  it('on a storno from before, whose claims stayed paid, still brings the payout back', async () => {
    const c = await company()
    const id = await claim(c, 100)
    const paid = await payOut(c, [id])
    const stornoId = await storno(c, paid.journal_entry_id)

    await remove(c, stornoId)
    expect(await statusOf(paid.journal_entry_id)).toBe('posted')
    expect(await claims([id])).toEqual([{ status: 'paid', payout_batch_id: paid.batch_id }])
  })

  it('on a correction of the payout keeps the claims paid', async () => {
    const c = await company()
    const id = await claim(c, 100)
    const paid = await payOut(c, [id])
    const correction = await correct(c, paid.journal_entry_id)

    await remove(c, correction)
    expect(await claims([id])).toEqual([{ status: 'paid', payout_batch_id: paid.batch_id }])
  })

  it('on the storno of any other verifikat is as before', async () => {
    const c = await company()
    const entryId = await insertPostedJournalEntry({ ...c, voucherNumber: 1, voucherSeries: 'B' })
    await getPool().query(
      `INSERT INTO public.voucher_sequences (company_id, user_id, fiscal_period_id, voucher_series, last_number) VALUES ($1, $2, $3, 'B', 1)
       ON CONFLICT DO NOTHING`,
      [c.companyId, c.userId, c.fiscalPeriodId],
    )
    const stornoId = await storno(c, entryId)

    await remove(c, stornoId)
    expect(await statusOf(entryId)).toBe('posted')
  })
})
