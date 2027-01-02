/**
 * Salary-run approval: the one rule set every door applies before a run is
 * authorized for payment, and the review → approved step itself.
 *
 * Five doors approve a run: the dashboard approve route, the v1 :approve
 * verb, the MCP approve tool (gnubok_approve_salary_run, which stops at
 * approved), and the MCP book tool (gnubok_book_salary_run) at staging and
 * at approval (advanceAndBookSalaryRun walks a calculated run through
 * approval on its way to booked). Each used to carry its own copy of these
 * checks, and they drifted: v1 demanded bank details for an employee with
 * nothing to pay out, and the MCP book tool let a draft through without the
 * review step's "is it calculated at all" rule.
 *
 * The move itself is approveRunAsChecked, for every door: the run becomes
 * approved only while its roster is the one the rules were checked against.
 * Every write to a calculation input clears the rows it reaches
 * (invalidate-calculation.ts), and the move used to hold to the run's status
 * alone, so a clear that landed between the check and the move went unseen
 * and the run was approved with a row whose calculation had just been
 * cleared.
 *
 * The rules:
 *   - blocking: a roster row without a calculation (calculation_breakdown),
 *     and, for a run still in draft (the MCP walks skip the review step), a
 *     run that was never calculated. Never overridable: the verifikat would
 *     carry figures nobody calculated.
 *   - blocking: an employee whose net payout (effectiveNetPayout) is below
 *     zero, which arises when the nettolöneavdrag (or a manual tax) exceed
 *     the pay. The salary verifikat credits the net to the bank and the
 *     payment file has no line for it, so the run cannot be booked or paid:
 *     before this rule the booking failed on an unbalanced verifikat after
 *     the approval. Never overridable (negativeNetPayees).
 *   - blocking: an avgift adjusted above 0 on a payslip calculated as
 *     idrottsersättning. A recalculation keeps the adjustment, so one saved
 *     before the employee was ticked would be booked and then stop the AGI.
 *   - blocking: an utlägg on a payslip that is paid already
 *     (paidClaimSentences): the salary would pay the employee for it again.
 *   - bank details: an employee with a payout (effectiveNetPayout > 0) whose
 *     clearing and account number name no payable account. A zero payout
 *     (nollkörning, or a net fully used by a nettolöneavdrag) produces no
 *     payment-file line, so it needs no destination account: the same rule
 *     the pain.001 and Bankgirot LB generators apply. Overridable where the
 *     door offers it (the dashboard's "Godkänn ändå"; the MCP walk records
 *     them as warnings), because the payment-file step refuses them anyway.
 *   - warnings: F-skatt not verified (f-skatt.md: 30 % skatteavdrag and full
 *     avgifter apply), no email (the lönebesked cannot be sent), a month
 *     nobody answered for FoU-avdraget (rd-month.ts), and one answered with
 *     yes that gives none: the run is booked and declared without it.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'
import { eventBus } from '@/lib/events'
import { effectiveNetPayout, type EffectiveNetInput } from '@/lib/salary/payment/effective-net'
import { employeeBankDetailsRemark } from '@/lib/payments/bank-account'
import { hasAmountsWithoutEmployees, runCalculationState, type RunCalculationSource } from '@/lib/salary/calculation-state'
import { refreshRunYtd } from '@/lib/salary/ytd'
import { linkedClaimsPaidAlready } from '@/lib/salary/expense-claim-lines'
import { snapshotRunVacationBalances } from '@/lib/salary/payslips/vacation-balance-snapshot'
import type { DeclaredAvgifterRunRow } from '@/lib/salary/declared-avgifter'
import { rdMonthUnanswered, rdMonthWithoutAvdrag, type RdMonthRow } from '@/lib/salary/rd-month-answers'
import { noUnderlagAvgiftError } from '@/lib/salary/no-underlag-category'
import { roundOre } from '@/lib/money'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { formatAmount } from '@/lib/utils'

/** The roster columns validateRunForApproval and paidClaimSentences read, and the id and updated_at the move holds to. */
export const APPROVAL_ROSTER_SELECT =
  'id, updated_at, employee_id, calculation_breakdown, net_salary, tax_withheld, tax_withheld_override, avgifter_category, avgifter_basis, avgifter_basis_override, avgifter_rate, avgifter_amount_override, removed_from_agi, rd_month, rd_month_period, employee:employees(first_name, last_name, clearing_number, bank_account_number, email, f_skatt_status, rd_deduction), line_items:salary_line_items(source_expense_claim_id, amount)'

export interface ApprovalEmployee {
  first_name: string
  last_name: string
  clearing_number: string | null
  bank_account_number: string | null
  email: string | null
  f_skatt_status?: string | null
  rd_deduction?: boolean | null
}

/** The run as the approval reads it: whether it is calculated, and when it is paid out. */
export type ApprovalRun = RunCalculationSource & { payment_date?: string | null }

export interface ApprovalRosterRow extends EffectiveNetInput, RdMonthRow, DeclaredAvgifterRunRow {
  employee_id: string
  calculation_breakdown?: unknown
  employee: ApprovalEmployee | null
  /** The payslip's lines, for paidClaimSentences: source_expense_claim_id and amount at least. */
  line_items?: Array<Record<string, unknown>> | null
}

/** A roster row as the approval read it: what approveRunAsChecked holds the move to. */
export interface CheckedRosterRow {
  id: string
  updated_at: string
}

export interface RunApprovalVerdict {
  /** Employees without a calculation, by name (employee id when nameless). */
  uncalculated: string[]
  /** Never overridable: one sentence per problem. */
  blocking: string[]
  /** Overridable where the door allows it: one sentence per employee. */
  bankDetails: string[]
  warnings: string[]
}

const NOT_CALCULATED_SV = 'Lönekörningen är inte beräknad: beräkna den först.'
const AMOUNTS_WITHOUT_EMPLOYEES_SV = 'Lönekörningen har belopp men inga anställda: beräkna om den.'
const CHANGED_WHILE_APPROVED_SV = 'Lönekörningen ändrades medan den godkändes: granska den och godkänn igen.'
/** A draft a calculation's save holds (salary_runs.save_token): in flight, or stopped half-way. */
export const BEING_CALCULATED_SV =
  'Lönekörningen beräknas just nu, eller avbröts mitt i en beräkning: vänta tills beräkningen är klar, eller beräkna den igen.'
/** Postgres cancelled one of two transactions waiting on each other's row locks. */
const DEADLOCK_DETECTED = '40P01'

function employeeName(row: ApprovalRosterRow): string {
  const emp = row.employee
  return (emp ? `${emp.first_name ?? ''} ${emp.last_name ?? ''}`.trim() : '') || row.employee_id
}

/** An employee on the run whose net payout is below zero. */
export interface NegativeNetPayee {
  employee_id: string
  /** The employee's name (employee id when nameless). */
  name: string
  /** The effective net payout, below zero, in kronor. */
  net_salary: number
}

/**
 * The calculated roster rows whose net payout (effectiveNetPayout, the tax
 * override applied) is below zero. One rule for the approval and the
 * booking: such a run is refused before anything is approved or posted.
 */
export function negativeNetPayees(roster: readonly ApprovalRosterRow[]): NegativeNetPayee[] {
  const found: NegativeNetPayee[] = []
  for (const row of roster) {
    if (row.calculation_breakdown == null) continue
    const net = roundOre(effectiveNetPayout(row))
    if (net < 0) found.push({ employee_id: row.employee_id, name: employeeName(row), net_salary: net })
  }
  return found
}

/** The Swedish sentence that names the employee and the way out. */
export function negativeNetSentence(payee: NegativeNetPayee): string {
  return (
    `${payee.name}: Nettolönen blir negativ (${formatAmount(payee.net_salary)} kr), avdragen är större än lönen. ` +
    'En negativ nettolön kan inte bokföras eller betalas ut: minska nettolöneavdragen eller skatten så att nettolönen blir minst 0 kr.'
  )
}

/**
 * One sentence per payslip calculated as no underlag for avgifter
 * (no-underlag-category.ts) with an avgift adjusted above 0. Apart from the
 * missing calculations, so the booking doors can say what it is instead of
 * asking for a calculation that keeps it.
 */
export function noUnderlagAvgiftSentences(roster: readonly ApprovalRosterRow[]): string[] {
  return roster.flatMap((row) => {
    const error = Number(row.avgifter_amount_override ?? 0) > 0 ? noUnderlagAvgiftError(row.avgifter_category) : null
    return error ? [`${employeeName(row)}: ${error}`] : []
  })
}

/**
 * One sentence per utlägg on the payslips that is paid already
 * (linkedClaimsPaidAlready): the employee, the utlägg and the way out. It
 * reads the claims, so it is asked beside validateRunForApproval, by every
 * door that approves. Throws when they cannot be read.
 */
export async function paidClaimSentences(
  supabase: SupabaseClient,
  companyId: string,
  roster: readonly ApprovalRosterRow[],
): Promise<string[]> {
  const names = new Map(roster.map((row) => [row.employee_id, employeeName(row)]))
  const lines = roster.map(({ employee_id, line_items }) => ({ employee_id, line_items: line_items ?? null }))
  const paid = await linkedClaimsPaidAlready(supabase, companyId, lines)
  return paid.map(
    (claim) =>
      `${names.get(claim.employee_id)}: Utlägget ${claim.description} (${claim.expense_date}) på ${formatAmount(claim.amount)} kr är redan betalt enligt bokföringen. ` +
      'Ta bort det från lönebeskedet (en lönekörning under granskning tas först tillbaka till utkast) och beräkna om, annars betalas det en gång till med lönen.',
  )
}

/**
 * Every problem with approving this roster, collected across all employees
 * so the caller fixes them in one pass. `run`, when given, adds the review
 * step's run-level rules: a draft never calculated is refused even with an
 * empty roster, and so are amounts nobody is on the run for.
 */
export function validateRunForApproval(
  roster: readonly ApprovalRosterRow[],
  run?: ApprovalRun,
): RunApprovalVerdict {
  const verdict: RunApprovalVerdict = { uncalculated: [], blocking: [], bankDetails: [], warnings: [] }
  const payoutMonth = run?.payment_date?.slice(0, 7)

  if (run?.status === 'draft' && runCalculationState(run, roster) === 'not_calculated') {
    verdict.blocking.push(NOT_CALCULATED_SV)
  }
  if (run && hasAmountsWithoutEmployees(run, roster)) verdict.blocking.push(AMOUNTS_WITHOUT_EMPLOYEES_SV)

  for (const row of roster) {
    const name = employeeName(row)
    if (row.calculation_breakdown == null) {
      verdict.uncalculated.push(name)
      verdict.blocking.push(`${name}: Beräkning saknas, kör beräkning först`)
    }
    const emp = row.employee
    if (!emp) continue
    if (emp.f_skatt_status === 'not_verified') {
      verdict.warnings.push(
        `${name}: F-skatten är inte kontrollerad: 30 % skatteavdrag och fulla avgifter tillämpas`,
      )
    }
    const bankRemark =
      effectiveNetPayout(row) > 0
        ? employeeBankDetailsRemark(name, emp.clearing_number, emp.bank_account_number)
        : null
    if (bankRemark) verdict.bankDetails.push(bankRemark)
    if (!emp.email) {
      verdict.warnings.push(`${name}: E-post saknas, lönebesked kan inte skickas`)
    }
    if (payoutMonth && rdMonthUnanswered(row, payoutMonth)) {
      verdict.warnings.push(`${name}: Ingen har svarat om FoU-avdrag för ${payoutMonth}, så inget avdrag görs`)
    }
  }
  const params = run?.calculation_params as Record<string, unknown> | null | undefined
  if (payoutMonth && params && verdict.uncalculated.length === 0) {
    // The calculation says it too, but the avgift can be adjusted after it.
    for (const { row, adjusted } of rdMonthWithoutAvdrag(roster, payoutMonth, params)) {
      verdict.warnings.push(
        `${employeeName(row)}: Inget FoU-avdrag görs fast svaret är ja, för ` +
          (adjusted
            ? 'arbetsgivaravgiften är justerad för hand. Ta bort justeringen om avdraget ska göras'
            : 'personen hade fyllt 67 vid årets ingång eller har ingen lön med arbetsgivaravgifter'),
      )
    }
  }
  for (const payee of negativeNetPayees(roster)) verdict.blocking.push(negativeNetSentence(payee))
  verdict.blocking.push(...noUnderlagAvgiftSentences(roster))
  return verdict
}

/**
 * Every roster row of the run as the approval checks it. Paged: PostgREST
 * answers at most 1000 rows to one read, and the move holds to the whole
 * roster, so a row left unread would refuse every approval of the run.
 */
async function readApprovalRoster(
  supabase: SupabaseClient,
  companyId: string,
  salaryRunId: string,
): Promise<{ ok: true; rows: Array<ApprovalRosterRow & CheckedRosterRow> } | { ok: false; dbError: unknown }> {
  try {
    const rows = await fetchAllRows(({ from, to }) =>
      supabase
        .from('salary_run_employees')
        .select(APPROVAL_ROSTER_SELECT)
        .eq('salary_run_id', salaryRunId)
        .eq('company_id', companyId)
        .order('id')
        .range(from, to),
    )
    // The employee embed is one row (many-to-one); the client types it as a list.
    return { ok: true, rows: rows as unknown as Array<ApprovalRosterRow & CheckedRosterRow> }
  } catch (err) {
    return { ok: false, dbError: err }
  }
}

/** The columns a door asked for ('*', or plain column names), from the run approve_salary_run returns whole. */
function pickColumns(run: Record<string, unknown>, columns: string): Record<string, unknown> {
  const names = columns.split(',').map((name) => name.trim()).filter(Boolean)
  if (names.includes('*')) return run
  return Object.fromEntries(names.map((name) => [name, run[name] ?? null]))
}

/** Why an approval did not approve, as every door phrases it. */
export type ApprovalRefusal = {
  ok: false
  code: string
  details?: Record<string, unknown>
  dbError?: unknown
  /** A read before anything was written failed (a staged approval stays pending). */
  readFailed?: true
  verdict?: RunApprovalVerdict
}

export type ApproveRunResult =
  | { ok: true; data: { run: Record<string, unknown> | null; warnings: string[]; verdict: RunApprovalVerdict } }
  | ApprovalRefusal

export interface ApproveRunAsCheckedArgs {
  companyId: string
  userId: string
  salaryRunId: string
  /** The status the check found the run in: draft or review. */
  fromStatus: string
  /** The run as the check read it (the review step's rule reads it again on a refusal). */
  run: ApprovalRun
  /** The roster rows as the check read them. */
  checked: readonly CheckedRosterRow[]
}

/**
 * The move to approved, for every door: held to the roster as the approval
 * checked it (approve_salary_run). The run moves only while it is still in
 * `fromStatus` and every roster row is the one checked, at the updated_at it
 * was read at, and calculated. A clear of the calculation that lands after
 * the check, a calculation saved since, or a review override changed since
 * moves updated_at (the sre_updated_at trigger), so the approval is refused
 * instead of approving rows it never checked.
 *
 * Refusals: SALARY_RUN_APPROVE_NOT_REVIEW { reason: 'race' } (the run left
 * `fromStatus`: another approval won, or it was sent back),
 * SALARY_RUN_NOT_FOUND, and SALARY_APPROVE_BLOCKED with the verdict on the
 * roster as it is now, led by the sentence that the run changed while it was
 * approved, so the person sees which employee to calculate again.
 *
 * A write that found the run before approval in an earlier request and lands
 * after the approval has committed is not held here: that is the writer's to
 * hold (accounted#5082).
 */
export async function approveRunAsChecked(
  supabase: SupabaseClient,
  args: ApproveRunAsCheckedArgs,
  columns = '*',
): Promise<{ ok: true; run: Record<string, unknown> } | ApprovalRefusal> {
  const { companyId, salaryRunId, fromStatus } = args
  const { data: approved, error } = await supabase
    .rpc('approve_salary_run', {
      p_company_id: companyId,
      p_salary_run_id: salaryRunId,
      p_from_status: fromStatus,
      p_roster: args.checked.map(({ id, updated_at }) => ({ id, updated_at })),
      p_approved_by: args.userId,
    })
    .maybeSingle()
  // A deadlock with a clear of the same rows (Postgres cancels one of the
  // two) moved nothing either: the same race, answered the same way below.
  if (error && (error as { code?: string }).code !== DEADLOCK_DETECTED) {
    return { ok: false, code: 'SALARY_RUN_APPROVE_FAILED', dbError: error }
  }
  if (approved) return { ok: true, run: pickColumns(approved as Record<string, unknown>, columns) }

  // Nothing moved. Say why: the run's status, a calculation's save that
  // holds the run (save_token, begin_salary_run_save), else its roster.
  const { data: current, error: currentError } = await supabase
    .from('salary_runs')
    .select('status, save_token')
    .eq('id', salaryRunId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (currentError) return { ok: false, code: 'SALARY_RUN_APPROVE_FAILED', dbError: currentError }
  if (!current) return { ok: false, code: 'SALARY_RUN_NOT_FOUND' }
  const { status: currentStatus, save_token: saveToken } = current as { status: string; save_token?: string | null }
  if (currentStatus !== fromStatus) {
    return { ok: false, code: 'SALARY_RUN_APPROVE_NOT_REVIEW', details: { reason: 'race' } }
  }
  const roster = await readApprovalRoster(supabase, companyId, salaryRunId)
  if (!roster.ok) return { ok: false, code: 'SALARY_RUN_APPROVE_FAILED', dbError: roster.dbError }
  const now = validateRunForApproval(roster.rows, args.run)
  return {
    ok: false,
    code: 'SALARY_APPROVE_BLOCKED',
    verdict: { ...now, blocking: [saveToken ? BEING_CALCULATED_SV : CHANGED_WHILE_APPROVED_SV, ...now.blocking] },
  }
}

export interface ApproveRunArgs {
  companyId: string
  userId: string
  salaryRunId: string
  log: Logger
}

/**
 * review → approved, for the dashboard route, the v1 verb and the MCP approve
 * tool. Refusal codes: SALARY_RUN_NOT_FOUND, SALARY_RUN_APPROVE_NOT_REVIEW,
 * SALARY_APPROVE_BLOCKED (a blocking problem) and
 * SALARY_APPROVE_BANK_DETAILS_MISSING (bank details, unless `force`); each
 * carries the verdict so the door can phrase it. `dryRun` validates and
 * answers without writing (run: null). `fromDraft` also takes a draft whose
 * calculation is current, as the book tool's walk does: the MCP calculate
 * tool leaves the run in draft, and the review step's own rule (a run never
 * calculated is refused) is then part of the verdict. The move is
 * approveRunAsChecked: held to the status and the roster as checked, so a
 * concurrent approval answers NOT_REVIEW instead of approving and emitting
 * twice, and a roster changed since the check is refused, never approved.
 */
export async function approveReviewedSalaryRun(
  supabase: SupabaseClient,
  args: ApproveRunArgs,
  options: { force?: boolean; dryRun?: boolean; columns?: string; fromDraft?: boolean } = {},
): Promise<ApproveRunResult> {
  const { companyId, userId, salaryRunId, log } = args

  const { data: run, error: runError } = await supabase
    .from('salary_runs')
    .select('id, status, calculation_params, payment_date, total_gross, total_tax, total_net, total_avgifter, total_vacation_accrual')
    .eq('id', salaryRunId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (runError) return { ok: false, code: 'SALARY_RUN_APPROVE_FAILED', dbError: runError, readFailed: true }
  if (!run) return { ok: false, code: 'SALARY_RUN_NOT_FOUND' }
  const runRow = run as ApprovalRun
  const status = runRow.status
  if (status !== 'review' && !(options.fromDraft && status === 'draft')) {
    return { ok: false, code: 'SALARY_RUN_APPROVE_NOT_REVIEW', details: { current_status: status } }
  }

  const roster = await readApprovalRoster(supabase, companyId, salaryRunId)
  if (!roster.ok) return { ok: false, code: 'SALARY_RUN_APPROVE_FAILED', dbError: roster.dbError, readFailed: true }

  const checked = roster.rows
  const verdict = validateRunForApproval(checked, runRow)
  try {
    verdict.blocking.push(...(await paidClaimSentences(supabase, companyId, checked)))
  } catch (err) {
    return { ok: false, code: 'SALARY_RUN_APPROVE_FAILED', dbError: err, readFailed: true }
  }
  if (verdict.blocking.length > 0) {
    return { ok: false, code: 'SALARY_APPROVE_BLOCKED', verdict }
  }
  if (verdict.bankDetails.length > 0 && !options.force) {
    return { ok: false, code: 'SALARY_APPROVE_BANK_DETAILS_MISSING', verdict }
  }
  // Forced past missing bank details: keep them on the answer, so the caller
  // can still remind the user to complete them before the payment file.
  const warnings = options.force ? [...verdict.bankDetails, ...verdict.warnings] : verdict.warnings

  if (options.dryRun) return { ok: true, data: { run: null, warnings, verdict } }

  const moved = await approveRunAsChecked(
    supabase,
    { companyId, userId, salaryRunId, fromStatus: status, run: runRow, checked },
    options.columns,
  )
  if (!moved.ok) return moved
  const approved = moved.run

  // Approval is the first status from which lönebesked can be sent, so the
  // payslip's "Ackumulerat" snapshot is brought up to date here: a run
  // calculated before an earlier month was authorized still carries a YTD
  // missing that month. Non-fatal, YTD is display only.
  const ytdRefresh = await refreshRunYtd(supabase, { companyId, salaryRunId })
  if (!ytdRefresh.ok) {
    log.warn('YTD refresh failed after approval', { salaryRunId, message: ytdRefresh.message })
  }
  // The payslip's semestersaldo, frozen with the run from here on. Non-fatal
  // for the same reason: display only.
  const vacationSnapshot = await snapshotRunVacationBalances(supabase, { companyId, salaryRunId })
  if (!vacationSnapshot.ok) {
    log.warn('vacation balance snapshot failed after approval', { salaryRunId, message: vacationSnapshot.message })
  }

  try {
    await eventBus.emit({
      type: 'salary_run.approved',
      payload: { salaryRunId, approvedBy: userId, userId, companyId },
    })
  } catch (err) {
    log.warn('salary_run.approved emit failed', { salaryRunId, message: err instanceof Error ? err.message : String(err) })
  }

  return { ok: true, data: { run: approved, warnings, verdict } }
}
