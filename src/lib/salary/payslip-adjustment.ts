/**
 * The review step's manual adjustment of one employee's skatteavdrag and
 * arbetsgivaravgifter (Avancerat läge on the run page), with its reason. One
 * service for both doors: the dashboard's PATCH
 * /api/salary/runs/[id]/employees/[employeeId], and the agent's staged
 * gnubok_set_payslip_adjustment, whose dry run is the staging check and whose
 * approval commits through this same call.
 *
 * The rules are the schema's (SalaryEmployeeOverrideSchema in
 * lib/api/schemas.ts: a reason with every adjustment, skatteavdrag in whole
 * kronor, an avgiftsunderlag of 0 kr or none, and an avgift of 0 kr with an
 * underlag of 0 kr) and the run's: only a run in review, which nobody has
 * approved, and only a payslip the engine has a current calculation for.
 * After approval the verifikat and the AGI hold the adjusted figures, and a
 * change is a correction run.
 *
 * Only the fields sent are written, so adjusting the tax leaves an avgifter
 * adjustment in place; null clears one. Where the row is read (a dry run, and
 * a write that holds to what was previewed), the rules also see the row as it
 * would be after the write, so an avgift sent alone cannot land next to an
 * avgiftsunderlag of 0 kr already on the row. An avgift above 0 always reads
 * the row's category first: a payslip calculated as idrottsersättning declares
 * no avgiftsunderlag, so an avgift on it would be booked and block the AGI,
 * and on one calculated with F-skatt (isFSkattPayslip) neither the booking nor
 * the AGI would read it.
 *
 * An avgiftsunderlag of 0 kr takes the avgifter on the semesteravsättning with
 * it, and clearing it brings the calculated ones back (vacation-avgifter.ts).
 *
 * A staged adjustment holds to the payslip its preview showed (`expected`):
 * the calculated figures and the adjustment already on the row. When either
 * has changed by the approval (the run went back to draft and was calculated
 * again, or someone adjusted it in the app), the write is refused with
 * SALARY_RUN_ADJUSTMENT_STALE instead of laying the old figures over new pay.
 *
 * The stored run totals are re-derived
 * afterwards (refreshRunTotals). The adjustment is saved before that, so a
 * failed refresh is logged and answers run_totals null: every surface that
 * shows figures recomputes them from the rows anyway.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { z } from 'zod'
import { SalaryEmployeeOverrideSchema } from '@/lib/api/schemas'
import type { Logger } from '@/lib/logger'
import { roundOre } from '@/lib/money'
import { negativeNetSentence } from './approve-run'
import { rosterRowsWithoutCalculation } from './calculation-state'
import { adjustedToNoAvgiftUnderlag, isFSkattPayslip } from './declared-avgifter'
import { effectiveRow, type EffectiveFiguresInput } from './effective-figures'
import { runNoLongerOpen, whileRunOpen } from './open-run'
import { refreshRunTotals, type OverrideAffectedTotals } from './refresh-run-totals'
import type { RunEmployeeResult } from './run-employees'
import { SPORTS_COMPENSATION_AVGIFT_ERROR, SPORTS_COMPENSATION_CATEGORY } from './sports-compensation'
import { vacationAccrualAvgifter } from './vacation-avgifter'

/** An avgift typed in on a payslip whose avgift the booking and the AGI leave out. */
export const NO_AVGIFT_UNDERLAG_ERROR =
  'Lönebeskedet är beräknat utan underlag för arbetsgivaravgifter, så en justerad avgift varken bokförs eller deklareras. ' +
  'Lämna arbetsgivaravgiften tom. ' +
  'Har personen inte F-skatt, rätta det på den anställda och beräkna om.'

type OverrideBody = z.infer<typeof SalaryEmployeeOverrideSchema>

/** The adjustment as sent: an absent field is left as it is, null clears it. */
export type PayslipAdjustmentFields = Pick<
  OverrideBody,
  'tax_withheld_override' | 'avgifter_amount_override' | 'avgifter_basis_override' | 'reason'
>

/** The adjustment columns of the employee's row, with the calculated figures they replace. */
export interface PayslipAdjustmentRow {
  id: string
  tax_withheld: number
  tax_withheld_override: number | null
  avgifter_amount: number
  avgifter_amount_override: number | null
  avgifter_basis: number
  avgifter_basis_override: number | null
  override_reason: string | null
}

/** What the adjustment itself stores on the row. */
export type AdjustmentColumns = Omit<PayslipAdjustmentRow, 'id' | 'tax_withheld' | 'avgifter_amount' | 'avgifter_basis'>

/** The figures an adjustment moves, as the booking, the AGI and the bank file use them. */
export interface PayslipAdjustedFigures {
  tax_withheld: number
  net_salary: number
  avgifter_amount: number
  employer_cost: number
}

/**
 * The payslip as the preview read it, which a staged adjustment holds to: the
 * calculated figures and the adjustment already on the row.
 */
export interface PayslipAdjustmentExpected {
  gross_salary: number
  /** Absent on an adjustment staged before the preview read it: not held to then. */
  vacation_accrual?: number
  tax_withheld: number
  net_salary: number
  avgifter_amount: number
  avgifter_basis: number
  tax_withheld_override: number | null
  avgifter_amount_override: number | null
  avgifter_basis_override: number | null
  override_reason: string | null
}

const EXPECTED_FIELDS = [
  'gross_salary',
  'vacation_accrual',
  'tax_withheld',
  'net_salary',
  'avgifter_amount',
  'avgifter_basis',
  'tax_withheld_override',
  'avgifter_amount_override',
  'avgifter_basis_override',
  'override_reason',
] as const satisfies readonly (keyof PayslipAdjustmentExpected)[]

export interface PayslipAdjustmentPreview {
  employee_name: string | null
  /** The payslip as read now: what a staged adjustment holds to at its approval. */
  as_read: PayslipAdjustmentExpected
  current: AdjustmentColumns
  adjusted: AdjustmentColumns
  before: PayslipAdjustedFigures
  after: PayslipAdjustedFigures
  /** Swedish sentences the approver should read, e.g. a net pay the adjustment turns negative. */
  warnings: string[]
}

export interface PayslipAdjustmentPreviewed {
  dryRun: true
  preview: PayslipAdjustmentPreview
}

export interface PayslipAdjustmentSaved {
  dryRun: false
  row: PayslipAdjustmentRow
  /** The re-derived run totals; null when the refresh did not write (logged). */
  run_totals: OverrideAffectedTotals | null
}

export type PayslipAdjustmentResult = PayslipAdjustmentPreviewed | PayslipAdjustmentSaved

interface PayslipAdjustmentArgs {
  companyId: string
  salaryRunId: string
  employeeId: string
  fields: PayslipAdjustmentFields
  /** Check and preview only: nothing is written. */
  dryRun?: boolean
  /** Refuse unless the payslip still reads as this (a staged adjustment's preview). */
  expected?: PayslipAdjustmentExpected
  log: Pick<Logger, 'warn' | 'error'>
}

const ROW_COLUMNS =
  'id, tax_withheld, tax_withheld_override, avgifter_amount, avgifter_amount_override, avgifter_basis, avgifter_basis_override, override_reason'

const PREVIEW_COLUMNS =
  `${ROW_COLUMNS}, avgifter_category, avgifter_rate, gross_salary, extra_tax_withheld, net_salary, vacation_accrual, vacation_accrual_avgifter, calculation_breakdown, ` +
  'employee:employees(first_name, last_name)'

type PreviewRow = PayslipAdjustmentRow &
  EffectiveFiguresInput & {
    avgifter_rate: number
    calculation_breakdown?: unknown
    employee?: { first_name?: string | null; last_name?: string | null } | null
  }

/** The columns the avgifter on the semesteravsättning are worked out from (vacationAccrualAvgifter). */
const ACCRUAL_AVGIFTER_INPUTS = [
  'vacation_accrual',
  'avgifter_rate',
  'avgifter_basis',
  'avgifter_category',
  'avgifter_basis_override',
] as const satisfies readonly (keyof PreviewRow)[]

/** The columns the adjustment writes, from the fields sent: only those present. */
function adjustmentPatch(fields: PayslipAdjustmentFields): Partial<AdjustmentColumns> {
  const patch: Partial<AdjustmentColumns> = {}
  if (fields.tax_withheld_override !== undefined) patch.tax_withheld_override = fields.tax_withheld_override
  if (fields.avgifter_amount_override !== undefined) patch.avgifter_amount_override = fields.avgifter_amount_override
  if (fields.avgifter_basis_override !== undefined) patch.avgifter_basis_override = fields.avgifter_basis_override
  if (fields.reason !== undefined) patch.override_reason = fields.reason
  return patch
}

function adjustmentColumns(row: PayslipAdjustmentRow): AdjustmentColumns {
  return {
    tax_withheld_override: row.tax_withheld_override ?? null,
    avgifter_amount_override: row.avgifter_amount_override ?? null,
    avgifter_basis_override: row.avgifter_basis_override ?? null,
    override_reason: row.override_reason ?? null,
  }
}

function asRead(row: PreviewRow): PayslipAdjustmentExpected {
  return {
    gross_salary: Number(row.gross_salary) || 0,
    vacation_accrual: Number(row.vacation_accrual) || 0,
    tax_withheld: Number(row.tax_withheld) || 0,
    net_salary: Number(row.net_salary) || 0,
    avgifter_amount: Number(row.avgifter_amount) || 0,
    avgifter_basis: Number(row.avgifter_basis) || 0,
    ...adjustmentColumns(row),
  }
}

function sameValue(a: number | string | null, b: number | string | null): boolean {
  if (a === null || b === null) return a === b
  if (typeof a === 'string' || typeof b === 'string') return a === b
  return roundOre(Number(a)) === roundOre(Number(b))
}

/** The fields of the payslip that no longer read as expected. */
function changedSince(expected: PayslipAdjustmentExpected, now: PayslipAdjustmentExpected): string[] {
  return EXPECTED_FIELDS.filter(
    (field) => expected[field] !== undefined && !sameValue(expected[field] ?? null, now[field] ?? null),
  )
}

/** The schema's rules over the adjustment as the row would hold it after the write. */
function checkAdjusted(columns: AdjustmentColumns): Extract<RunEmployeeResult<never>, { ok: false }> | null {
  const checked = SalaryEmployeeOverrideSchema.safeParse({
    tax_withheld_override: columns.tax_withheld_override,
    avgifter_amount_override: columns.avgifter_amount_override,
    avgifter_basis_override: columns.avgifter_basis_override,
    reason: columns.override_reason,
  })
  if (checked.success) return null
  const issue = checked.error.issues[0]
  return { ok: false, code: 'VALIDATION_ERROR', details: { field: issue.path.join('.') || null, message: issue.message } }
}

function adjustedFigures(row: EffectiveFiguresInput): PayslipAdjustedFigures {
  const effective = effectiveRow(row)
  return {
    tax_withheld: effective.tax_withheld,
    net_salary: effective.net_salary,
    avgifter_amount: effective.avgifter_amount,
    employer_cost: effective.employer_cost,
  }
}

export function setPayslipAdjustment(
  supabase: SupabaseClient,
  args: PayslipAdjustmentArgs & { dryRun?: false },
): Promise<RunEmployeeResult<PayslipAdjustmentSaved>>
export function setPayslipAdjustment(
  supabase: SupabaseClient,
  args: PayslipAdjustmentArgs,
): Promise<RunEmployeeResult<PayslipAdjustmentResult>>
export async function setPayslipAdjustment(
  supabase: SupabaseClient,
  args: PayslipAdjustmentArgs,
): Promise<RunEmployeeResult<PayslipAdjustmentResult>> {
  const checked = SalaryEmployeeOverrideSchema.safeParse(args.fields)
  if (!checked.success) {
    const issue = checked.error.issues[0]
    return { ok: false, code: 'VALIDATION_ERROR', details: { field: issue.path.join('.') || null, message: issue.message } }
  }
  const patch = adjustmentPatch(args.fields)
  if (Object.keys(patch).length === 0) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      details: { field: null, message: 'Ange skatteavdrag, arbetsgivaravgifter, avgiftsunderlag eller anledning att justera.' },
    }
  }

  const { data: run, error: runError } = await supabase
    .from('salary_runs')
    .select('id, status')
    .eq('id', args.salaryRunId)
    .eq('company_id', args.companyId)
    .maybeSingle()
  if (runError) return { ok: false, code: 'INTERNAL_ERROR', details: { message: runError.message } }
  if (!run) return { ok: false, code: 'SALARY_RUN_NOT_FOUND' }
  const status = (run as { status: string }).status
  if (status !== 'review') {
    return { ok: false, code: 'SALARY_RUN_ADJUSTMENT_NOT_REVIEW', details: { current_status: status } }
  }

  const { data: current, error: readError } = await supabase
    .from('salary_run_employees')
    .select(PREVIEW_COLUMNS)
    .eq('salary_run_id', args.salaryRunId)
    .eq('employee_id', args.employeeId)
    .eq('company_id', args.companyId)
    .maybeSingle()
  if (readError) return { ok: false, code: 'INTERNAL_ERROR', details: { message: readError.message } }
  if (!current) return { ok: false, code: 'SALARY_RUN_EMPLOYEE_NOT_FOUND' }
  const row = current as unknown as PreviewRow
  // A payslip whose calculation was cleared (an input changed, or its approval
  // was recalled) still carries the old figures. An adjustment decided from
  // them would stay through the next calculation.
  if (rosterRowsWithoutCalculation([row]).length > 0) return { ok: false, code: 'SALARY_RUN_NOT_CALCULATED' }
  if (args.expected) {
    const changed = changedSince(args.expected, asRead(row))
    if (changed.length > 0) return { ok: false, code: 'SALARY_RUN_ADJUSTMENT_STALE', details: { changed } }
  }
  const adjusted = adjustmentColumns({ ...row, ...patch })
  const invalid = checkAdjusted(adjusted)
  if (invalid) return invalid
  if (row.avgifter_category === SPORTS_COMPENSATION_CATEGORY && (adjusted.avgifter_amount_override ?? 0) > 0) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      details: { field: 'avgifter_amount_override', message: SPORTS_COMPENSATION_AVGIFT_ERROR },
    }
  }
  // Only a new avgift: one left on the row from before a calculation with
  // F-skatt is ignored everywhere, and the app sends it back with every
  // field, so it does not stop a tax adjustment.
  const sentAvgift = patch.avgifter_amount_override ?? 0
  if (isFSkattPayslip(row) && sentAvgift > 0 && !sameValue(sentAvgift, row.avgifter_amount_override ?? null)) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      details: { field: 'avgifter_amount_override', message: NO_AVGIFT_UNDERLAG_ERROR },
    }
  }

  // Every save writes the avgifter on the semesteravsättning with it: none on
  // an avgiftsunderlag of 0 kr, else the calculated ones.
  const columns = { ...patch, vacation_accrual_avgifter: vacationAccrualAvgifter({ ...row, ...patch }) }
  // Staged before the preview showed them move, or before a calculation took
  // them off: the employer cost approved is another.
  if (
    !args.dryRun &&
    args.expected &&
    args.expected.vacation_accrual === undefined &&
    (adjustedToNoAvgiftUnderlag(row) || !sameValue(columns.vacation_accrual_avgifter, row.vacation_accrual_avgifter))
  ) {
    return { ok: false, code: 'SALARY_RUN_ADJUSTMENT_STALE', details: { changed: ['vacation_accrual_avgifter'] } }
  }

  if (args.dryRun) {
    const adjustedRow: PreviewRow = { ...row, ...columns }
    const after = adjustedFigures(adjustedRow)
    const name = [row.employee?.first_name, row.employee?.last_name].filter(Boolean).join(' ') || null
    // The approval rules stop a negative net pay (validateRunForApproval):
    // say so now, in their words, instead of at the approval of the run.
    const warnings =
      after.net_salary < 0
        ? [negativeNetSentence({ employee_id: args.employeeId, name: name ?? args.employeeId, net_salary: after.net_salary })]
        : []
    return {
      ok: true,
      data: {
        dryRun: true,
        preview: {
          employee_name: name,
          as_read: asRead(row),
          current: adjustmentColumns(row),
          adjusted: adjustmentColumns(adjustedRow),
          before: adjustedFigures(row),
          after,
          warnings,
        },
      },
    }
  }

  // Held to the figures that amount was worked out from: a calculation or
  // another adjustment saved since the read leaves no row to write.
  let write = whileRunOpen(
    supabase
      .from('salary_run_employees')
      .update(columns)
      .eq('salary_run_id', args.salaryRunId)
      .eq('employee_id', args.employeeId)
      .eq('company_id', args.companyId),
  )
  for (const column of ACCRUAL_AVGIFTER_INPUTS) {
    const value = row[column] ?? null
    write = value === null ? write.is(column, null) : write.eq(column, value)
  }
  const { data, error } = await write.select(ROW_COLUMNS).maybeSingle()
  if (error) {
    const status = runNoLongerOpen(error)
    if (status) return { ok: false, code: 'SALARY_RUN_ADJUSTMENT_NOT_REVIEW', details: { current_status: status } }
    return { ok: false, code: 'INTERNAL_ERROR', details: { message: error.message, code: error.code } }
  }
  if (!data) return { ok: false, code: 'SALARY_RUN_ADJUSTMENT_STALE', details: { changed: [] } }

  let runTotals: OverrideAffectedTotals | null = null
  try {
    runTotals = await refreshRunTotals(supabase, args.companyId, args.salaryRunId)
    if (!runTotals) {
      args.log.warn('run totals not refreshed: run left review before the write', { salaryRunId: args.salaryRunId })
    }
  } catch (err) {
    args.log.error('run totals refresh failed after an adjustment was saved', err, { salaryRunId: args.salaryRunId })
  }

  return { ok: true, data: { dryRun: false, row: data as unknown as PayslipAdjustmentRow, run_totals: runTotals } }
}
