/**
 * Utlägg on the payslip ("Betala ut via lön", #2331).
 *
 * An employee's registered expense claim (2820 K at registration) can be
 * repaid with the next salary instead of by a bank transfer. The payslip
 * carries one `expense_reimbursement` line per claim, linked through
 * salary_line_items.source_expense_claim_id:
 *
 *   - the calculation engine adds the line to the net payout only (no tax,
 *     no arbetsgivaravgifter, outside the AGI gross)
 *   - the salary verifikat debits the claim's liability account (2820) for it
 *   - once the run is booked, settle_expense_claims_via_salary_run marks the
 *     claims paid with an expense_payout_batches row that points at the
 *     salary verifikat: the same batch mechanism as the bank-side payout,
 *     without a second verifikat
 *
 * Everything that touches a draft payslip goes through the same gates as the
 * other line commands (lib/salary/payslip-lines.ts): draft only, the
 * employee must be on the run. A claim the company's attest policy holds
 * back until it is attested (PAYMENT_ATTEST_GATE) stays off the payslip, and
 * where the policy attests utlägg the lines go in as the service role after
 * that check: the database refuses a session that links a claim itself
 * (guard_salary_line_expense_claim_link).
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { PAYMENT_ATTEST_GATE } from '@/lib/composition/payment-attest-gate'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { createServiceClient } from '@/lib/supabase/server'
import { roundOre, sumOre } from '@/lib/money'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { hintedRefusalCode } from '@/lib/errors/get-structured-error'
import { listExpenseClaimsAwaitingPayout, readClaimsPaidByOwnVerifikat } from './expense-claim-payout-state'
import { invalidateRunCalculation, invalidateRunCalculationAgain } from './invalidate-calculation'
import { payslipLineFlags } from './line-item-roles'
import { runNoLongerOpen, whileRunOpen } from './open-run'
import {
  assertRunDraft,
  resolveRunEmployee,
  type PayslipLineResult,
  type SalaryLineItemRow,
} from '@/lib/salary/payslip-lines'

/** After mileage (100), absence (200/250), premiums (300); before rounding (900). */
export const EXPENSE_REIMBURSEMENT_SORT_ORDER = 500

const LINE_COLUMNS =
  'id, salary_run_employee_id, company_id, item_type, description, quantity, unit_price, amount, ' +
  'is_taxable, is_avgift_basis, is_vacation_basis, is_gross_deduction, is_net_deduction, ' +
  'account_number, sort_order, source_expense_claim_id, created_at, updated_at'

export type ExpenseClaimLineRow = SalaryLineItemRow & { source_expense_claim_id: string | null }

export interface OpenExpenseClaim {
  id: string
  description: string
  expense_date: string
  amount_sek: number
  liability_account: string
}

/**
 * The employee's claims that still wait for a payout: registered and not yet
 * on any payslip line (this run or another one). The rule is
 * listExpenseClaimsAwaitingPayout's, shared with Att göra and the payout
 * readers (expense-claim-payout-state.ts). Oldest first, like the worklist.
 */
export async function listOpenExpenseClaimsForEmployee(
  supabase: SupabaseClient,
  companyId: string,
  employeeId: string,
): Promise<OpenExpenseClaim[]> {
  const claims = await listExpenseClaimsAwaitingPayout(supabase, companyId, { employeeId })
  return claims.map((claim) => ({
    id: claim.id,
    description: claim.description,
    expense_date: claim.expense_date,
    amount_sek: roundOre(Number(claim.amount_sek)),
    liability_account: claim.liability_account,
  }))
}

export interface AddedExpenseClaimLines {
  lines: ExpenseClaimLineRow[]
  claim_count: number
  total_sek: number
  /** Open claims left off because they wait for their attest. */
  awaiting_attest_count: number
}

/**
 * The open claims that may go on a payslip, and how many wait for their
 * attest: a claim the attest policy requires attest for stays off until it
 * has it (PAYMENT_ATTEST_GATE). Nothing open but claims that wait is its own
 * refusal, so the person is told why nothing was added.
 */
async function claimsForPayslip(
  supabase: SupabaseClient,
  companyId: string,
  employeeId: string,
): Promise<{ ok: true; claims: OpenExpenseClaim[]; awaiting: number } | { ok: false; code: string; details?: Record<string, unknown> }> {
  const open = await listOpenExpenseClaimsForEmployee(supabase, companyId, employeeId)
  if (open.length === 0) return { ok: false, code: 'SALARY_RUN_NO_OPEN_EXPENSE_CLAIMS' }
  const waiting = await PAYMENT_ATTEST_GATE.blockedExpenseClaimIds(supabase, companyId, open.map((claim) => claim.id))
  const claims = open.filter((claim) => !waiting.has(claim.id))
  if (claims.length === 0) return { ok: false, code: 'SALARY_RUN_EXPENSE_CLAIMS_AWAIT_ATTEST', details: { claim_count: open.length } }
  return { ok: true, claims, awaiting: open.length - claims.length }
}

/** The claim lines' insert, held to the run being before approval, on the client that may link the claims. */
function insertClaimLines(supabase: SupabaseClient, rows: Array<Record<string, unknown>>) {
  return whileRunOpen(supabase.from('salary_line_items').insert(rows)).select(LINE_COLUMNS)
}

/**
 * "Lägg till öppna utlägg": one expense_reimbursement line per open claim,
 * amount and liability account copied from the claim so the booking relieves
 * exactly what registration booked. The partial unique index on
 * source_expense_claim_id is the last line of defense against the same claim
 * landing on two payslips; a race there surfaces as
 * EXPENSE_CLAIM_ALREADY_ON_PAYSLIP.
 */
export async function addOpenExpenseClaimsToPayslip(
  supabase: SupabaseClient,
  args: { companyId: string; salaryRunId: string; employeeId: string },
): Promise<PayslipLineResult<AddedExpenseClaimLines>> {
  const gate = await assertRunDraft(supabase, args.companyId, args.salaryRunId)
  if (!gate.ok) return gate

  const sre = await resolveRunEmployee(supabase, args.companyId, args.salaryRunId, {
    employeeId: args.employeeId,
  })
  if (!sre.ok) return sre

  const open = await claimsForPayslip(supabase, args.companyId, args.employeeId)
  if (!open.ok) return open
  const { claims } = open
  // Where the policy attests utlägg, the link is the server's own write,
  // after the gate above: the database refuses a session that links a claim
  // (guard_salary_line_expense_claim_link). The run and the employee were
  // read on the caller's session, so the rows are the caller's company's.
  const writer = (await PAYMENT_ATTEST_GATE.expenseClaimLinksByServer(supabase, args.companyId)) ? createServiceClient() : supabase

  const rows = claims.map((claim, index) => ({
    salary_run_employee_id: sre.data.id,
    company_id: args.companyId,
    item_type: 'expense_reimbursement',
    description: `Utlägg: ${claim.description} (${claim.expense_date})`,
    quantity: null,
    unit_price: null,
    amount: claim.amount_sek,
    ...payslipLineFlags('expense_reimbursement'),
    account_number: claim.liability_account,
    sort_order: EXPENSE_REIMBURSEMENT_SORT_ORDER + index,
    source_expense_claim_id: claim.id,
  }))

  const invalidated = await invalidateRunCalculation(supabase, args.companyId, { salaryRunEmployeeId: sre.data.id })
  if (invalidated) return invalidated

  // In claim id order: salary_line_items_bank_payment_hold locks each claim
  // as its line goes in, and create_expense_payout_payment_order locks them
  // in that order too, so the two never wait on each other in a circle.
  const inClaimOrder = [...rows].sort((a, b) =>
    a.source_expense_claim_id < b.source_expense_claim_id ? -1 : a.source_expense_claim_id > b.source_expense_claim_id ? 1 : 0,
  )
  const { data: created, error } = await insertClaimLines(writer, inClaimOrder)
  if (error) {
    if ((error as { code?: string }).code === '23505') {
      return { ok: false, code: 'EXPENSE_CLAIM_ALREADY_ON_PAYSLIP' }
    }
    const status = runNoLongerOpen(error)
    if (status) return { ok: false, code: 'SALARY_RUN_LINE_NOT_DRAFT', details: { current_status: status } }
    // A bank payment took one of the claims after the list was read
    // (salary_line_items_bank_payment_hold): it is paid through the bank.
    const hinted = hintedRefusalCode(error)
    if (hinted) return { ok: false, code: hinted }
    return { ok: false, code: 'INTERNAL_ERROR', details: { message: error.message } }
  }
  await invalidateRunCalculationAgain(supabase, args.companyId, { salaryRunEmployeeId: sre.data.id })

  const lines = (created ?? []) as unknown as ExpenseClaimLineRow[]
  return {
    ok: true,
    data: {
      lines,
      claim_count: claims.length,
      total_sek: sumOre(claims.map((c) => c.amount_sek)),
      awaiting_attest_count: open.awaiting,
    },
  }
}

/**
 * "Lägg till öppna utlägg" as an operation outcome, for every door: the
 * dashboard route, the v1 operation salary-runs.attach-expense-claims and
 * gnubok_attach_salary_expense_claims (lib/operations/salary-run-lifecycle.ts).
 * A dry run runs the same gates (draft run, employee on the run, at least one
 * open claim) and answers the claims that would be added; it writes nothing.
 */
export async function attachOpenExpenseClaims(
  ctx: OperationContext,
  args: { salaryRunId: string; employeeId: string },
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<AddedExpenseClaimLines>> {
  const { supabase, companyId, log } = ctx
  try {
    if (!options.dryRun) {
      const result = await addOpenExpenseClaimsToPayslip(supabase, { companyId, ...args })
      if (!result.ok) return { ok: false, code: result.code, details: result.details }
      return { ok: true, data: result.data, created: true }
    }

    const gate = await assertRunDraft(supabase, companyId, args.salaryRunId)
    if (!gate.ok) return { ok: false, code: gate.code, details: gate.details }
    const sre = await resolveRunEmployee(supabase, companyId, args.salaryRunId, { employeeId: args.employeeId })
    if (!sre.ok) return { ok: false, code: sre.code, details: sre.details }
    const open = await claimsForPayslip(supabase, companyId, args.employeeId)
    if (!open.ok) return { ok: false, code: open.code, details: open.details }
    const { claims } = open
    return {
      ok: true,
      dryRun: true,
      preview: {
        salary_run_id: args.salaryRunId,
        employee_id: args.employeeId,
        claim_count: claims.length,
        total_sek: sumOre(claims.map((c) => c.amount_sek)),
        awaiting_attest_count: open.awaiting,
        claims: claims.map((c) => ({
          expense_claim_id: c.id,
          description: c.description,
          expense_date: c.expense_date,
          amount_sek: c.amount_sek,
          liability_account: c.liability_account,
        })),
        note: 'Tax-free expense_reimbursement lines; recalculate the run afterwards. Booking the run marks these claims paid.',
      },
    }
  } catch (err) {
    log.error('attach expense claims to payslip failed', err as Error)
    return { ok: false, code: 'UNKNOWN_ERROR', error: err }
  }
}

export interface PayslipLineForClaim {
  line_id: string
  salary_run_id: string
  run_status: string
  period_year: number
  period_month: number
}

/**
 * Where a claim is scheduled, if anywhere. deleteExpenseClaim consults this
 * before posting the storno: on a draft run the FK cascade simply drops the
 * line, but once the run has left draft its stored totals include the line,
 * so the claim must stay until the line is removed from the payslip.
 */
export async function findPayslipLineForClaim(
  supabase: SupabaseClient,
  companyId: string,
  claimId: string,
): Promise<PayslipLineForClaim | null> {
  const { data, error } = await supabase
    .from('salary_line_items')
    .select('id, salary_run_employee:salary_run_employees(salary_run_id, salary_run:salary_runs(id, status, period_year, period_month))')
    .eq('company_id', companyId)
    .eq('source_expense_claim_id', claimId)
    .maybeSingle()
  if (error) throw new Error(`Failed to look up the claim's payslip line: ${error.message}`)
  if (!data) return null
  const row = data as unknown as {
    id: string
    salary_run_employee: {
      salary_run_id: string
      salary_run: { id: string; status: string; period_year: number; period_month: number } | null
    } | null
  }
  const run = row.salary_run_employee?.salary_run
  if (!run) return null
  return {
    line_id: row.id,
    salary_run_id: run.id,
    run_status: run.status,
    period_year: run.period_year,
    period_month: run.period_month,
  }
}

interface RosterLineLike {
  employee_id: string
  line_items: Array<Record<string, unknown>> | null
}

interface LinkedClaimLine {
  claim_id: string
  employee_id: string
  amount: number
}

function linkedClaimLines(roster: RosterLineLike[]): LinkedClaimLine[] {
  const linked: LinkedClaimLine[] = []
  for (const sre of roster) {
    for (const li of sre.line_items ?? []) {
      const claimId = li.source_expense_claim_id
      if (typeof claimId !== 'string' || !claimId) continue
      linked.push({ claim_id: claimId, employee_id: sre.employee_id, amount: Number(li.amount) || 0 })
    }
  }
  return linked
}

/** True when any payslip line on the roster repays an expense claim. */
export function rosterHasLinkedExpenseClaims(roster: RosterLineLike[]): boolean {
  return linkedClaimLines(roster).length > 0
}

interface LinkedClaim {
  id: string
  status: string
  employee_id: string | null
  amount_sek: number | string
  description: string
  expense_date: string
}

/** The claims the lines repay, by id. */
async function readLinkedClaims(
  supabase: SupabaseClient,
  companyId: string,
  linked: LinkedClaimLine[],
): Promise<Map<string, LinkedClaim>> {
  const { data, error } = await readInSlices<LinkedClaim>([...new Set(linked.map((l) => l.claim_id))], (slice) =>
    supabase
      .from('expense_claims')
      .select('id, status, employee_id, amount_sek, description, expense_date')
      .eq('company_id', companyId)
      .in('id', slice),
  )
  if (error) throw new Error(`Failed to verify the payslip's expense claims: ${error.message}`)
  return new Map(data.map((c) => [c.id, c] as const))
}

/** An utlägg on a payslip that is paid already. */
export interface PaidClaimOnPayslip {
  employee_id: string
  description: string
  expense_date: string
  /** What the payslip pays for it, in kronor. */
  amount: number
}

/**
 * The utlägg on the roster's payslips that are paid already: marked paid, or
 * paid by their own verifikat, which was corrected to say that the company
 * paid the purchase itself (readClaimsPaidByOwnVerifikat). Such a claim stays
 * registered and its line stays on the payslip, so the salary would pay the
 * employee for it.
 *
 * For a run whose money has not left. The booking's own gate below does not
 * ask for the verifikat: the salary may have been paid, utlägg included, and
 * is then booked as it was paid. Zero queries when no line is linked.
 */
export async function linkedClaimsPaidAlready(
  supabase: SupabaseClient,
  companyId: string,
  roster: RosterLineLike[],
): Promise<PaidClaimOnPayslip[]> {
  const linked = linkedClaimLines(roster)
  if (linked.length === 0) return []
  const [claims, paidByOwn] = await Promise.all([
    readLinkedClaims(supabase, companyId, linked),
    readClaimsPaidByOwnVerifikat(supabase, companyId, linked.map((l) => l.claim_id)),
  ])
  return linked.flatMap(({ claim_id, employee_id, amount }) => {
    const claim = claims.get(claim_id)
    if (!claim || (claim.status !== 'paid' && !paidByOwn.has(claim_id))) return []
    return [{ employee_id, description: claim.description, expense_date: claim.expense_date, amount }]
  })
}

export type LinkedClaimProblem = {
  claim_id: string
  reason: 'missing' | 'not_open' | 'employee_mismatch' | 'amount_mismatch'
}

export type LinkedClaimsCheck =
  | { ok: true; claim_count: number }
  | { ok: false; code: 'SALARY_RUN_EXPENSE_CLAIM_NOT_OPEN'; details: { claims: LinkedClaimProblem[] } }

/**
 * Pre-booking gate: every claim the payslip repays must still be registered,
 * belong to the line's employee and carry the line's amount. Run BEFORE the
 * verifikat is posted: a refusal here costs nothing, while a refusal from the
 * settle RPC afterwards would leave a posted 2820 debit with no claim behind
 * it. Zero queries when no line is linked.
 */
export async function assertLinkedExpenseClaimsOpen(
  supabase: SupabaseClient,
  companyId: string,
  roster: RosterLineLike[],
): Promise<LinkedClaimsCheck> {
  const linked = linkedClaimLines(roster)
  if (linked.length === 0) return { ok: true, claim_count: 0 }

  const byId = await readLinkedClaims(supabase, companyId, linked)

  const problems: LinkedClaimProblem[] = []
  for (const line of linked) {
    const claim = byId.get(line.claim_id)
    if (!claim) {
      problems.push({ claim_id: line.claim_id, reason: 'missing' })
    } else if (claim.status !== 'registered') {
      problems.push({ claim_id: line.claim_id, reason: 'not_open' })
    } else if (claim.employee_id !== line.employee_id) {
      problems.push({ claim_id: line.claim_id, reason: 'employee_mismatch' })
    } else if (roundOre(line.amount) !== roundOre(Number(claim.amount_sek))) {
      problems.push({ claim_id: line.claim_id, reason: 'amount_mismatch' })
    }
  }
  if (problems.length > 0) {
    return { ok: false, code: 'SALARY_RUN_EXPENSE_CLAIM_NOT_OPEN', details: { claims: problems } }
  }
  return { ok: true, claim_count: linked.length }
}

export interface SettledExpenseClaims {
  claim_count: number
  already_settled: number
  total_sek: number
  batches: Array<{ batch_id: string; employee_id: string; total_sek: number; claim_count: number }>
}

export type SettleExpenseClaimsResult =
  | { ok: true; data: SettledExpenseClaims }
  | { ok: false; code: string; detail?: string }

interface SettleRpcRow {
  ok: boolean
  code?: string
  details?: unknown
  claim_count?: number
  already_settled?: number
  total_sek?: number | string
  batches?: Array<{ batch_id: string; employee_id: string; total_sek: number | string; claim_count: number }>
}

/**
 * Mark the claims a booked run repays as paid, through the
 * settle_expense_claims_via_salary_run RPC (migration 20260906210300). The
 * RPC locks the claims, refuses anything not open, and writes one
 * expense_payout_batches row per person pointing at the salary verifikat.
 * Idempotent: a retry after a partial failure counts the already settled
 * claims instead of refusing them.
 */
export async function settleExpenseClaimsForBookedRun(
  supabase: SupabaseClient,
  args: { companyId: string; userId: string; salaryRunId: string },
): Promise<SettleExpenseClaimsResult> {
  const { data, error } = await supabase.rpc('settle_expense_claims_via_salary_run', {
    p_company_id: args.companyId,
    p_salary_run_id: args.salaryRunId,
    // Honored only for service-role callers (API-key / MCP paths); an
    // authenticated caller is pinned to its own auth.uid() by the RPC.
    p_user_id: args.userId,
  })
  if (error) {
    return { ok: false, code: 'SETTLE_FAILED', detail: error.message }
  }
  const row = (data ?? null) as SettleRpcRow | null
  if (!row) return { ok: false, code: 'SETTLE_FAILED', detail: 'empty RPC response' }
  if (!row.ok) {
    return {
      ok: false,
      code: row.code ?? 'SETTLE_FAILED',
      detail: row.details ? JSON.stringify(row.details) : undefined,
    }
  }
  return {
    ok: true,
    data: {
      claim_count: row.claim_count ?? 0,
      already_settled: row.already_settled ?? 0,
      total_sek: roundOre(Number(row.total_sek ?? 0)),
      batches: (row.batches ?? []).map((b) => ({
        batch_id: b.batch_id,
        employee_id: b.employee_id,
        total_sek: roundOre(Number(b.total_sek)),
        claim_count: b.claim_count,
      })),
    },
  }
}
