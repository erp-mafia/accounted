/**
 * The storno of a payout of utlägg over a real PostgREST and Postgres.
 *
 * reverseEntry put the debt to the person back in the books and left the
 * claims paid: they could not be paid out again, put on a payslip or removed.
 * Its hook now registers them again (lib/expenses/payout-reversal.ts), and
 * correctEntry, which runs no hooks, leaves them paid. A claim whose own
 * verifikat is reversed is not paid at all. Nothing in the books is faked: the
 * claims, the payout, the storno and the rättelse are the app's own.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { reverseEntry } from '@/lib/bookkeeping/engine'
import { correctEntry } from '@/lib/core/bookkeeping/storno-service'
import { recordExpensePayout } from '@/lib/expenses/expense-claim-actions'
import { createPayoutBatch, deleteExpenseClaim, registerExpenseClaim } from '@/lib/expenses/expense-claims-service'
import { whenInitialized } from '@/lib/initialized'
import { createLogger } from '@/lib/logger'
import { listExpenseClaimsAwaitingPayout, readClaimsWithoutDebt } from '@/lib/salary/expense-claim-payout-state'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import type { SupabaseClient } from '@supabase/supabase-js'
import { installClaimsAuthUid } from './claims-auth-uid'
import { createToolPgClient } from './client'

/** Acts as the owner: create_expense_payout_batch asks who is signed in. */
let supabase: SupabaseClient
let companyId: string
let userId: string

beforeAll(async () => {
  await installClaimsAuthUid()
  ;({ companyId, userId } = await seedCompany())
  supabase = createToolPgClient({ actingUserId: userId })
  const pool = getPool()
  await pool.query(`INSERT INTO public.company_settings (user_id, company_id, company_name, accounting_method) VALUES ($1, $2, 'Utlägg AB', 'accrual')`, [
    userId,
    companyId,
  ])
  await pool.query(
    `INSERT INTO public.chart_of_accounts (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
     VALUES ($1, $2, '1930', 'Företagskonto', 1, 'asset', 'debit'),
            ($1, $2, '1940', 'Övriga bankkonton', 1, 'asset', 'debit'),
            ($1, $2, '5800', 'Resekostnader', 5, 'expense', 'debit'),
            ($1, $2, '2641', 'Debiterad ingående moms', 2, 'liability', 'debit'),
            ($1, $2, '2893', 'Skulder till närstående personer, kortfristig del', 2, 'liability', 'credit')`,
    [userId, companyId],
  )
  await whenInitialized()
}, 180_000)

async function register(amount: number): Promise<string> {
  const description = `Taxi ${randomUUID()}`
  const registered = await registerExpenseClaim(supabase, companyId, userId, {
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

async function payOut(claimIds: string[]) {
  const paid = await createPayoutBatch(supabase, companyId, userId, { claim_ids: claimIds, payout_date: '2026-03-31', cash_account: '1930' })
  if (!paid.ok) throw new Error(`payout refused: ${paid.code} ${paid.detail ?? ''}`)
  return paid
}

async function claims(ids: string[]) {
  const { rows } = await getPool().query('SELECT status, payout_batch_id FROM public.expense_claims WHERE id = ANY($1::uuid[]) ORDER BY amount_sek', [ids])
  return rows
}

/** What the company owes on 2893 over every verifikat, its stornos included. */
async function owed(): Promise<number> {
  const { rows } = await getPool().query<{ owed: number }>(
    `SELECT COALESCE(SUM(l.credit_amount - l.debit_amount), 0)::float8 AS owed
       FROM public.journal_entry_lines l JOIN public.journal_entries e ON e.id = l.journal_entry_id
      WHERE e.company_id = $1 AND e.status IN ('posted', 'reversed') AND l.account_number = '2893'`,
    [companyId],
  )
  return rows[0]!.owed
}

const OPEN = { status: 'registered', payout_batch_id: null }

describe('the storno of a payout of utlägg', () => {
  it('leaves the claims unpaid, so they are paid out again and the debt is settled once', async () => {
    const ids = [await register(100), await register(250.5)]
    const first = await payOut(ids)
    expect(await owed()).toBe(0)

    await reverseEntry(supabase, companyId, userId, first.journal_entry_id)
    expect(await claims(ids)).toEqual([OPEN, OPEN])
    expect(await owed()).toBe(350.5)

    const second = await payOut(ids)
    expect(await claims(ids)).toEqual(ids.map(() => ({ status: 'paid', payout_batch_id: second.batch_id })))
    expect(await owed()).toBe(0)
  })

  it('lets a claim be removed afterwards, with its own verifikat', async () => {
    const id = await register(80)
    const paid = await payOut([id])
    expect(await deleteExpenseClaim(supabase, companyId, userId, id)).toMatchObject({ ok: false, code: 'ALREADY_PAID' })

    await reverseEntry(supabase, companyId, userId, paid.journal_entry_id)
    expect(await deleteExpenseClaim(supabase, companyId, userId, id)).toMatchObject({ ok: true })
    expect(await claims([id])).toEqual([])
    expect(await owed()).toBe(0)
  })

  it('leaves the claims paid through a rättelse, and unpaid once the corrected payout is reversed', async () => {
    const id = await register(60)
    const paid = await payOut([id])

    const { corrected } = await correctEntry(supabase, companyId, userId, paid.journal_entry_id, [
      { account_number: '2893', debit_amount: 60, credit_amount: 0 },
      { account_number: '1940', debit_amount: 0, credit_amount: 60 },
    ])
    expect(await claims([id])).toEqual([{ status: 'paid', payout_batch_id: paid.batch_id }])

    await reverseEntry(supabase, companyId, userId, corrected.id)
    expect(await claims([id])).toEqual([OPEN])
    expect(await owed()).toBe(60)
  })
})

describe('a claim whose own verifikat is reversed', () => {
  it('is refused in the preview of a payout and in the payout, and waits for none', async () => {
    const [id, stands] = [await register(40), await register(45)]
    const { rows } = await getPool().query('SELECT journal_entry_id FROM public.expense_claims WHERE id = $1', [id])
    // The storno of Ta bort, before the claim itself goes.
    await reverseEntry(supabase, companyId, userId, rows[0].journal_entry_id, undefined, { expenseClaimRemoval: true })
    const before = await owed()

    const input = { claim_ids: [id, stands], payout_date: '2026-03-31', cash_account: '1930' }
    const ctx = { supabase, companyId, userId, log: createLogger('test') }
    const refused = { ok: false, code: 'EXPENSE_PAYOUT_CLAIMS_NOT_FOUND', details: { claim_id: id } }
    expect(await recordExpensePayout(ctx, input, { dryRun: true })).toEqual(refused)
    expect(await recordExpensePayout(ctx, input)).toEqual(refused)
    expect(await claims([id, stands])).toEqual([OPEN, OPEN])
    expect(await owed()).toBe(before)

    const open = (await listExpenseClaimsAwaitingPayout(supabase, companyId)).map((claim) => claim.id)
    expect(open).toContain(stands)
    expect(open).not.toContain(id)

    expect(await recordExpensePayout(ctx, { ...input, claim_ids: [stands] }, { dryRun: true })).toMatchObject({ ok: true })
    expect(await recordExpensePayout(ctx, { ...input, claim_ids: [stands] })).toMatchObject({ ok: true })
    expect(await deleteExpenseClaim(supabase, companyId, userId, id)).toMatchObject({ ok: true })
  })
})

describe('a claim that names no verifikat', () => {
  it('waits for a payout only when a posted verifikat still books it', async () => {
    const [lostLink, stands] = [await register(30), await register(35)]
    const pool = getPool()
    await pool.query('UPDATE public.expense_claims SET journal_entry_id = NULL WHERE id = $1', [lostLink])
    // A claim nothing was ever booked for, as a reset of the fiscal year leaves one.
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO public.expense_claims (user_id, company_id, claimant_name, description, expense_date, amount_sek, vat_sek, currency, expense_account, liability_account, status)
       SELECT user_id, company_id, claimant_name, 'Utan verifikat', expense_date, amount_sek, vat_sek, currency, expense_account, liability_account, 'registered'
         FROM public.expense_claims WHERE id = $1 RETURNING id`,
      [stands],
    )
    const unbooked = rows[0]!.id

    const open = (await listExpenseClaimsAwaitingPayout(supabase, companyId)).map((claim) => claim.id)
    expect(open).toEqual(expect.arrayContaining([lostLink, stands]))
    expect(open).not.toContain(unbooked)
    expect(await readClaimsWithoutDebt(supabase, companyId, [lostLink, unbooked].map((id) => ({ id, journal_entry_id: null })))).toEqual(
      new Set([unbooked]),
    )
  })
})
