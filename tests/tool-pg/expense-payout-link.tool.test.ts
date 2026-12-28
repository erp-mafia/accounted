/**
 * Utlägg linked to a verifikat already booked, over a real PostgREST and
 * Postgres: by the person in the app (their own session, with row level
 * security) and by an agent (gnubok_link_expense_payout, staged and then
 * approved). The books are the app's own: the claims are registered, the
 * repayment is booked with createJournalEntry, and it is corrected and
 * reversed with correctEntry and reverseEntry. The rules themselves are in
 * tests/pg/expense-payout-link.pg.test.ts.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { tools } from '@/extensions/general/mcp-server/server'
import { createJournalEntry, reverseEntry } from '@/lib/bookkeeping/engine'
import { correctEntry } from '@/lib/core/bookkeeping/storno-service'
import { registerExpenseClaim } from '@/lib/expenses/expense-claims-service'
import { linkExpensePayout, listExpensePayoutLinkCandidates, unlinkExpensePayout } from '@/lib/expenses/expense-payout-link'
import { whenInitialized } from '@/lib/initialized'
import { createLogger } from '@/lib/logger'
import { commitPendingOperation } from '@/lib/pending-operations/commit'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import type { PendingOperation } from '@/types'
import { installClaimsAuthUid } from './claims-auth-uid'
import { createToolPgClient } from './client'
import { sessionClient } from './session-client'

const log = createLogger('test')
let service: SupabaseClient
let session: SupabaseClient
let companyId: string
let userId: string
let fiscalPeriodId: string

beforeAll(async () => {
  await installClaimsAuthUid()
  ;({ companyId, userId, fiscalPeriodId } = await seedCompany())
  // Names the owner in its claims: the image's legacy auth.role() does not see
  // the service role over HTTP, so the RPC asks who is signed in.
  service = createToolPgClient({ actingUserId: userId })
  session = sessionClient(userId)
  const pool = getPool()
  await pool.query(`INSERT INTO public.company_settings (user_id, company_id, company_name, accounting_method) VALUES ($1, $2, 'Utlägg AB', 'accrual')`, [
    userId,
    companyId,
  ])
  await pool.query(
    `INSERT INTO public.chart_of_accounts (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
     VALUES ($1, $2, '1930', 'Företagskonto', 1, 'asset', 'debit'),
            ($1, $2, '5800', 'Resekostnader', 5, 'expense', 'debit'),
            ($1, $2, '2893', 'Skulder till närstående personer, kortfristig del', 2, 'liability', 'credit')`,
    [userId, companyId],
  )
  await whenInitialized()
}, 180_000)

async function register(amount: number): Promise<string> {
  const description = `Taxi ${randomUUID()}`
  const registered = await registerExpenseClaim(service, companyId, userId, {
    description,
    expense_date: '2026-03-02',
    amount,
    vat_amount: 0,
    currency: 'SEK',
    expense_account: '5800',
    claimant_name: 'Ägaren',
  })
  expect(registered).toMatchObject({ ok: true })
  const { rows } = await getPool().query<{ id: string }>('SELECT id FROM public.expense_claims WHERE company_id = $1 AND description = $2', [
    companyId,
    description,
  ])
  return rows[0]!.id
}

/** The person books the transfer by hand: the debt against the bank. */
const repayByHand = (amount: number) =>
  createJournalEntry(service, companyId, userId, {
    fiscal_period_id: fiscalPeriodId,
    entry_date: '2026-03-31',
    description: 'Återbetalning till ägaren',
    source_type: 'manual',
    lines: [
      { account_number: '2893', debit_amount: amount, credit_amount: 0 },
      { account_number: '1930', debit_amount: 0, credit_amount: amount },
    ],
  })

async function claims(ids: string[]) {
  const { rows } = await getPool().query('SELECT status, payout_batch_id FROM public.expense_claims WHERE id = ANY($1::uuid[]) ORDER BY amount_sek', [ids])
  return rows
}

const entryCount = async () =>
  Number((await getPool().query('SELECT count(*) AS n FROM public.journal_entries WHERE company_id = $1', [companyId])).rows[0].n)

const OPEN = { status: 'registered', payout_batch_id: null }

describe('utlägg linked to a verifikat already booked', () => {
  it('by the person in the app, taken back, and following the verifikat', async () => {
    const ctx = { supabase: session, companyId, userId, log }
    const ids = [await register(100), await register(250.5)]
    const entry = await repayByHand(5000)
    const before = await entryCount()

    const offered = await listExpensePayoutLinkCandidates(session, companyId, ids)
    expect(offered).toEqual({
      candidates: [
        {
          journal_entry_id: entry.id,
          entry_date: '2026-03-31',
          voucher_series: entry.voucher_series,
          voucher_number: entry.voucher_number,
          description: 'Återbetalning till ägaren',
          debited_sek: 5000,
        },
      ],
      more: 0,
    })

    const first = await linkExpensePayout(ctx, { claim_ids: ids, journal_entry_id: entry.id })
    if (!first.ok || first.dryRun) throw new Error(`refused: ${JSON.stringify(first)}`)
    expect(first.data).toMatchObject({ journal_entry_id: entry.id, total_sek: 350.5, claim_count: 2 })
    expect(await claims(ids)).toEqual(ids.map(() => ({ status: 'paid', payout_batch_id: first.data.batch_id })))

    expect(await unlinkExpensePayout(ctx, first.data.batch_id)).toMatchObject({ ok: true, data: { claim_count: 2 } })
    expect(await claims(ids)).toEqual([OPEN, OPEN])
    expect(await unlinkExpensePayout(ctx, first.data.batch_id)).toMatchObject({ ok: false, code: 'EXPENSE_PAYOUT_LINK_NOT_FOUND' })
    expect(await entryCount()).toBe(before)

    const again = await linkExpensePayout(ctx, { claim_ids: ids, journal_entry_id: entry.id })
    if (!again.ok || again.dryRun) throw new Error('refused')
    const { corrected } = await correctEntry(service, companyId, userId, entry.id, [
      { account_number: '2893', debit_amount: 400, credit_amount: 0 },
      { account_number: '1930', debit_amount: 0, credit_amount: 400 },
    ])
    expect(await claims(ids)).toEqual(ids.map(() => ({ status: 'paid', payout_batch_id: again.data.batch_id })))
    const { rows } = await getPool().query('SELECT journal_entry_id FROM public.expense_payout_batches WHERE id = $1', [again.data.batch_id])
    expect(rows[0].journal_entry_id).toBe(corrected.id)

    await reverseEntry(service, companyId, userId, corrected.id)
    expect(await claims(ids)).toEqual([OPEN, OPEN])
  })

  it('by an agent: staged with nothing changed, linked when approved', async () => {
    const ids = [await register(70), await register(30)]
    const entry = await repayByHand(100)
    const before = await entryCount()
    const stage = (journalEntryId: string) =>
      tools
        .find((tool) => tool.name === 'gnubok_link_expense_payout')!
        .execute({ claim_ids: ids, journal_entry_id: journalEntryId }, companyId, userId, service, {
          type: 'api_key',
          label: 'test',
        }) as Promise<{ operation_id: string; preview: Record<string, unknown> }>

    await expect(stage((await repayByHand(99)).id)).rejects.toMatchObject({ code: 'EXPENSE_PAYOUT_LINK_VOUCHER_TOO_SMALL' })

    const staged = await stage(entry.id)
    expect(staged.preview).toMatchObject({
      name: 'Ägaren',
      total_amount: 100,
      total_sek: 100,
      claim_count: 2,
      voucher_label: `${entry.voucher_series}${entry.voucher_number}`,
      voucher_date: '2026-03-31',
    })
    expect(await claims(ids)).toEqual([OPEN, OPEN])

    const { rows } = await getPool().query<PendingOperation>('SELECT * FROM public.pending_operations WHERE id = $1', [staged.operation_id])
    expect(rows[0]).toMatchObject({ operation_type: 'link_expense_payout', risk_level: 'medium' })
    expect(await commitPendingOperation(service, userId, companyId, rows[0]!, { commitMethod: 'user_accept' })).toMatchObject({ status: 'committed' })
    expect((await claims(ids)).map((c) => c.status)).toEqual(['paid', 'paid'])
    // The repayment of 99 above is the only verifikat since.
    expect(await entryCount()).toBe(before + 1)
  })
})
