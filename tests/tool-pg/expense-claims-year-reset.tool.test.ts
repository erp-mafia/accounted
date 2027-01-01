/**
 * A reset of the fiscal year deletes its verifikat and keeps its utlägg, over
 * a real PostgREST and Postgres. The dialog counts the utlägg before the
 * person confirms, the ones a payout of the year paid among them: they are
 * unpaid again. What it and the Utlägg page say to do afterwards works: a
 * claim is removed without a storno, and one that came back in the books with
 * a SIE file is linked to the verifikat that repaid it.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { countClaimsBookedInYear, countClaimsPaidOutInYear } from '@/lib/expenses/claims-of-verifikat'
import { createPayoutBatch, deleteExpenseClaim, registerExpenseClaim } from '@/lib/expenses/expense-claims-service'
import { linkExpensePayout, listExpensePayoutLinkCandidates } from '@/lib/expenses/expense-payout-link'
import { whenInitialized } from '@/lib/initialized'
import { createLogger } from '@/lib/logger'
import { withExpenseClaimPayoutState } from '@/lib/salary/expense-claim-payout-state'
import { insertFiscalPeriod, insertPostedJournalEntry, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { installClaimsAuthUid } from './claims-auth-uid'
import { createToolPgClient } from './client'
import { sessionClient } from './session-client'

let service: SupabaseClient
let session: SupabaseClient
let companyId: string
let userId: string
let fiscalPeriodId: string

beforeAll(async () => {
  await installClaimsAuthUid()
  ;({ companyId, userId, fiscalPeriodId } = await seedCompany())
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

async function claims(ids: string[]) {
  const { data, error } = await session
    .from('expense_claims')
    .select('id, status, journal_entry_id')
    .in('id', ids)
    .order('amount_sek')
  if (error) throw error
  return data
}

describe('a reset of the fiscal year', () => {
  it('counts the utlägg it leaves without a verifikat, and leaves the ways on that the page offers', async () => {
    const [removed, repaid, paid] = [await register(100), await register(250), await register(400)]
    const payout = await createPayoutBatch(service, companyId, userId, { claim_ids: [paid], payout_date: '2026-03-31', cash_account: '1930' })
    expect(payout).toMatchObject({ ok: true })
    const otherYear = await insertFiscalPeriod({ userId, companyId, name: '2027', periodStart: '2027-01-01', periodEnd: '2027-12-31' })

    expect(await countClaimsBookedInYear(session, companyId, fiscalPeriodId)).toBe(3)
    expect(await countClaimsBookedInYear(session, companyId, otherYear)).toBe(0)
    expect(await countClaimsPaidOutInYear(session, companyId, fiscalPeriodId)).toBe(1)
    expect(await countClaimsPaidOutInYear(session, companyId, otherYear)).toBe(0)

    const reset = await session.rpc('reset_fiscal_year', { p_company_id: companyId, p_period_id: fiscalPeriodId, p_confirmed_name: '2026' })
    expect(reset.data).toMatchObject({ ok: true })

    const after = await claims([removed, repaid, paid])
    expect(after).toEqual([
      { id: removed, status: 'registered', journal_entry_id: null },
      { id: repaid, status: 'registered', journal_entry_id: null },
      { id: paid, status: 'registered', journal_entry_id: null },
    ])
    expect((await withExpenseClaimPayoutState(session, companyId, after)).map((claim) => claim.without_debt)).toEqual([true, true, true])

    // Ta bort: nothing is booked for the claim, so nothing is reversed.
    expect(await deleteExpenseClaim(service, companyId, userId, removed)).toEqual({ ok: true, reversal_entry_id: null })

    // The year comes back from a SIE file, the repayment with it.
    const repayment = await insertPostedJournalEntry({
      userId,
      companyId,
      fiscalPeriodId,
      entryDate: '2026-03-31',
      description: 'Återbetalning',
      voucherNumber: 1,
      sourceType: 'import',
      lines: [
        { accountNumber: '2893', debitAmount: 250, creditAmount: 0 },
        { accountNumber: '1930', debitAmount: 0, creditAmount: 250 },
      ],
    })
    const offered = await listExpensePayoutLinkCandidates(session, companyId, [repaid])
    expect(offered.candidates.map((candidate) => candidate.journal_entry_id)).toEqual([repayment])
    const ctx = { supabase: session, companyId, userId, log: createLogger('test') }
    expect(await linkExpensePayout(ctx, { claim_ids: [repaid], journal_entry_id: repayment })).toMatchObject({ ok: true })
    expect(await claims([repaid])).toEqual([{ id: repaid, status: 'paid', journal_entry_id: null }])
  })
})
