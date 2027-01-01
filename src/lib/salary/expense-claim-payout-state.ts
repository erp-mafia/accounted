/**
 * Whether an expense claim (utlägg) still waits for a payout of its own.
 *
 * A registered claim is repaid one of two ways: by a transfer (a payout
 * batch, create_expense_payout_batch) or with a salary (a payslip line that
 * points at it through salary_line_items.source_expense_claim_id, #2331).
 * The claim's status stays 'registered' until the salary run is booked and
 * settle_expense_claims_via_salary_run marks it paid, so the status alone
 * does not say that somebody is owed a transfer: a claim on a payslip is
 * repaid by that salary run, and the payout RPC refuses it (ON_PAYSLIP).
 *
 * A third way holds a claim too: a bank payment of it (purpose
 * expense_payout, migration 20261213235400) from its draft until the claim is
 * paid. Its debit books the claim paid, and no other payout may; an executed
 * payment whose debit never books it is let go only by an owner or admin
 * (release_expense_payout_claims).
 *
 * The one definition (crm#1942): a claim waits for a payout when it is
 * registered, on no payslip line, in no live bank payment, its own verifikat
 * stands (readClaimsWithoutDebt) and does not say that the company paid the
 * purchase itself (readClaimsPaidByOwnVerifikat). Every reader that offers a
 * payout asks here: Att göra, the bank row suggestion, the utlägg page, the
 * claim picker, "Lägg till öppna utlägg", and the lists behind the v1 API and
 * the MCP tools.
 *
 * Plain reads on any data client, so the browser pages and the server share
 * them. The file lives with payroll because the payslip link is payroll's
 * table: expenses depends on payroll, never the other way
 * (lib/modules/manifest.ts).
 */
import type { SupabaseDataClient } from '@/lib/supabase/data-client'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { chunk } from '@/lib/utils'
import type { ClaimBankPayment } from './expense-claim-bank-payment'

export { bankPaymentLetsBankRowPay, EXPENSE_PAYOUT_MAX_CLAIMS, LIVE_BANK_PAYMENT_STATUSES, type ClaimBankPayment } from './expense-claim-bank-payment'

/**
 * Claim ids per `.in()` read: the ids travel in the GET query string, and a
 * long list overruns the gateway's URL limit (#2395).
 */
const CLAIM_ID_READ_CHUNK = 100

/** The salary run whose payslip repays a claim. */
export interface ClaimSalaryRun {
  salary_run_id: string
  status: string
  period_year: number
  period_month: number
  /** The run's utbetalningsdag: the day the claim is paid with the salary. */
  payment_date: string
}

/**
 * The payslip line a claim is on. `salary_run` is null only when the run row
 * could not be read; the line alone already means the claim is scheduled.
 */
export interface ClaimPayslipLine {
  line_id: string
  salary_run: ClaimSalaryRun | null
}

type Embedded<T> = T | T[] | null | undefined

interface SalaryRunEmbed {
  id: string
  status: string
  period_year: number
  period_month: number
  payment_date: string
}

interface RunEmployeeEmbed {
  salary_run: Embedded<SalaryRunEmbed>
}

interface PayslipLineRow {
  id: string
  source_expense_claim_id: string | null
  salary_run_employee: Embedded<RunEmployeeEmbed>
}

/** A to-one embed arrives as an object; the generated types allow an array. */
function one<T>(value: Embedded<T>): T | null {
  return Array.isArray(value) ? (value[0] ?? null) : (value ?? null)
}

/** A claim read with its own verifikat, for readClaimsWithoutDebt. */
export interface WithClaimVerifikat {
  journal_entry_id?: string | null
  entry?: Embedded<{ status: string }>
}

/**
 * The claims nothing is owed on, by id: the claim's own verifikat is reversed
 * (the storno took the debt back), or it has none (a reset of the fiscal year
 * deleted it, or its booking failed), so no debt is in the books for it. One
 * that was booked and only lost its link still stands: its verifikat is found
 * by its source. create_expense_payout_batch asks the same before a payout,
 * and answers CLAIMS_NOT_FOUND. Only a claim that is on a payslip already is
 * still settled when the salary run is booked: the salary may be paid.
 *
 * Reads the database only for claims without a link. A claim read without
 * `entry` and `journal_entry_id` is not judged.
 */
export async function readClaimsWithoutDebt(
  supabase: SupabaseDataClient,
  companyId: string,
  claims: ReadonlyArray<{ id: string } & WithClaimVerifikat>,
): Promise<Set<string>> {
  const unlinked = claims.filter((claim) => claim.journal_entry_id === null).map((claim) => claim.id)
  const without = new Set(unlinked)
  for (const claim of claims) {
    const entry = one(claim.entry)
    if (entry !== null && entry.status !== 'posted') without.add(claim.id)
  }
  for (const part of chunk(unlinked, CLAIM_ID_READ_CHUNK)) {
    const { data, error } = await supabase
      .from('journal_entries')
      .select('source_id')
      .eq('company_id', companyId)
      .eq('source_type', 'expense_claim')
      .eq('status', 'posted')
      .in('source_id', part)
    if (error) throw new Error(`Failed to read the claims' verifikat: ${error.message}`)
    for (const row of (data ?? []) as Array<{ source_id: string }>) without.delete(row.source_id)
  }
  return without
}

/**
 * The given claims that are paid by their own verifikat, each with that
 * verifikat: it credits the bank and no debt account, because the company paid
 * the purchase after all and the verifikat was corrected to say so. Nothing is
 * owed on the claim, and linking it to that verifikat closes it
 * (lib/expenses/expense-payout-link.ts). Read through
 * expense_claims_paid_by_own_verifikat, which create_expense_payout_batch and
 * the link ask too, so this list and their answers never disagree.
 */
export async function readClaimsPaidByOwnVerifikat(
  supabase: SupabaseDataClient,
  companyId: string,
  claimIds: string[],
): Promise<Map<string, string>> {
  const entries = new Map<string, string>()
  for (const part of chunk([...new Set(claimIds)], CLAIM_ID_READ_CHUNK)) {
    const { data, error } = await supabase.rpc('expense_claims_paid_by_own_verifikat', { p_company_id: companyId, p_claim_ids: part })
    if (error) throw new Error(`Failed to read the claims paid by their own verifikat: ${error.message}`)
    for (const row of (data ?? []) as Array<{ expense_claim_id: string; journal_entry_id: string }>) {
      entries.set(row.expense_claim_id, row.journal_entry_id)
    }
  }
  return entries
}

/**
 * The payslip lines the given claims are on, by claim id. A claim that is on
 * no payslip has no entry. Lines of every run status count: draft, on its way
 * to booking, or booked.
 */
export async function readPayslipLinesForClaims(
  supabase: SupabaseDataClient,
  companyId: string,
  claimIds: string[],
): Promise<Map<string, ClaimPayslipLine>> {
  const lines = new Map<string, ClaimPayslipLine>()
  for (const part of chunk([...new Set(claimIds)], CLAIM_ID_READ_CHUNK)) {
    const { data, error } = await supabase
      .from('salary_line_items')
      .select(
        'id, source_expense_claim_id, salary_run_employee:salary_run_employees(salary_run:salary_runs(id, status, period_year, period_month, payment_date))',
      )
      .eq('company_id', companyId)
      .in('source_expense_claim_id', part)
    if (error) throw new Error(`Failed to read the claims' payslip lines: ${error.message}`)
    for (const row of (data ?? []) as unknown as PayslipLineRow[]) {
      if (!row.source_expense_claim_id) continue
      const run = one<SalaryRunEmbed>(one<RunEmployeeEmbed>(row.salary_run_employee)?.salary_run)
      lines.set(row.source_expense_claim_id, {
        line_id: row.id,
        salary_run: run
          ? {
              salary_run_id: run.id,
              status: run.status,
              period_year: run.period_year,
              period_month: run.period_month,
              payment_date: run.payment_date,
            }
          : null,
      })
    }
  }
  return lines
}

/**
 * The bank payments that hold the given claims, by claim id. A claim in none
 * has no entry. Read through expense_claim_bank_payments, which holds when a
 * payment holds its claims (migration 20261213235400), so this list and the
 * database's refusals never disagree. At most one row per claim, read in
 * parts of CLAIM_ID_READ_CHUNK ids: one call for a whole register would pass
 * the PostgREST row cap, and a hold left out reads as none.
 */
export async function readLiveBankPaymentsForClaims(
  supabase: SupabaseDataClient,
  companyId: string,
  claimIds: string[],
): Promise<Map<string, ClaimBankPayment>> {
  const payments = new Map<string, ClaimBankPayment>()
  for (const part of chunk([...new Set(claimIds)], CLAIM_ID_READ_CHUNK)) {
    const { data, error } = await supabase.rpc('expense_claim_bank_payments', { p_company_id: companyId, p_claim_ids: part })
    if (error) throw new Error(`Failed to read the claims' bank payments: ${error.message}`)
    for (const row of (data ?? []) as Array<ClaimBankPayment & { expense_claim_id: string }>) {
      payments.set(row.expense_claim_id, {
        payment_order_id: row.payment_order_id,
        status: row.status,
        requested_execution_date: row.requested_execution_date,
        matched_transaction_id: row.matched_transaction_id,
        claim_ids: row.claim_ids ?? [],
      })
    }
  }
  return payments
}

/** What a list says about a claim's repayment, next to its status. */
export interface ExpenseClaimPayoutState {
  /** Registered, booked as a debt, on no payslip line and in no live bank payment: the company still owes a transfer for it. */
  awaits_payout: boolean
  /** The salary run that repays the claim, while it is registered and on a payslip. */
  salary_run: ClaimSalaryRun | null
  /** The bank payment that holds the claim, while it is registered and in one. */
  bank_payment: ClaimBankPayment | null
  /** Registered, but its own verifikat is reversed or gone: nothing is owed on it, and what is left is to remove it. */
  without_debt: boolean
  /**
   * The claim's own verifikat, while it is registered and that verifikat says
   * the company paid the purchase itself: nothing is owed on it, and what is
   * left is to link it to that verifikat. Null while a payslip or a bank
   * payment has the claim.
   */
  paid_by_own_entry_id: string | null
}

/**
 * The claims with their payout state. Only registered claims are looked up:
 * a paid claim waits for nothing, and its payout batch names how it was paid.
 * Read the claims with `journal_entry_id` and
 * entry:journal_entries!expense_claims_journal_entry_id_fkey(status) wherever
 * awaits_payout is used.
 */
export async function withExpenseClaimPayoutState<T extends { id: string; status: string } & WithClaimVerifikat>(
  supabase: SupabaseDataClient,
  companyId: string,
  claims: T[],
): Promise<Array<T & ExpenseClaimPayoutState>> {
  const registered = claims.filter((claim) => claim.status === 'registered')
  const registeredIds = registered.map((claim) => claim.id)
  const [lines, payments, withoutDebt, paidByOwn] =
    registeredIds.length > 0
      ? await Promise.all([
          readPayslipLinesForClaims(supabase, companyId, registeredIds),
          readLiveBankPaymentsForClaims(supabase, companyId, registeredIds),
          readClaimsWithoutDebt(supabase, companyId, registered),
          readClaimsPaidByOwnVerifikat(supabase, companyId, registeredIds),
        ])
      : [new Map<string, ClaimPayslipLine>(), new Map<string, ClaimBankPayment>(), new Set<string>(), new Map<string, string>()]
  return claims.map((claim) => {
    const line = claim.status === 'registered' ? lines.get(claim.id) : undefined
    const payment = claim.status === 'registered' ? payments.get(claim.id) : undefined
    return {
      ...claim,
      awaits_payout: claim.status === 'registered' && !line && !payment && !withoutDebt.has(claim.id) && !paidByOwn.has(claim.id),
      salary_run: line?.salary_run ?? null,
      bank_payment: payment ?? null,
      without_debt: withoutDebt.has(claim.id),
      paid_by_own_entry_id: line || payment ? null : (paidByOwn.get(claim.id) ?? null),
    }
  })
}

/** A claim that waits for a payout, as the payout readers need it. */
export interface ExpenseClaimAwaitingPayout extends WithClaimVerifikat {
  id: string
  employee_id: string | null
  claimant_name: string
  description: string
  expense_date: string
  amount_sek: number | string
  liability_account: string
  journal_entry_id?: string | null
}

/**
 * Every claim that waits for a payout (registered and booked as a debt, on no
 * payslip, in no live bank payment), oldest first: the whole company's, or
 * one employee's. Paged past the PostgREST row cap: a claim left out here is
 * money the company owes someone.
 */
export async function listExpenseClaimsAwaitingPayout(
  supabase: SupabaseDataClient,
  companyId: string,
  options: { employeeId?: string } = {},
): Promise<ExpenseClaimAwaitingPayout[]> {
  const registered = await fetchAllRows<ExpenseClaimAwaitingPayout>(({ from, to }) => {
    let query = supabase
      .from('expense_claims')
      .select('id, employee_id, claimant_name, description, expense_date, amount_sek, liability_account, journal_entry_id, entry:journal_entries!expense_claims_journal_entry_id_fkey(status)')
      .eq('company_id', companyId)
      .eq('status', 'registered')
    if (options.employeeId) query = query.eq('employee_id', options.employeeId)
    return query
      .order('expense_date', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to)
  })
  if (registered.length === 0) return []
  const ids = registered.map((claim) => claim.id)
  const [lines, payments, withoutDebt, paidByOwn] = await Promise.all([
    readPayslipLinesForClaims(supabase, companyId, ids),
    readLiveBankPaymentsForClaims(supabase, companyId, ids),
    readClaimsWithoutDebt(supabase, companyId, registered),
    readClaimsPaidByOwnVerifikat(supabase, companyId, ids),
  ])
  return registered.filter(
    (claim) => !lines.has(claim.id) && !payments.has(claim.id) && !withoutDebt.has(claim.id) && !paidByOwn.has(claim.id),
  )
}
