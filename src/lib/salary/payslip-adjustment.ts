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
 * underlag of 0 kr) and the run's: only a run in review, which the engine has
 * calculated and nobody has approved. After approval the verifikat and the
 * AGI hold the adjusted figures, and a change is a correction run.
 *
 * Only the fields sent are written, so adjusting the tax leaves an avgifter
 * adjustment in place; null clears one. The stored run totals are re-derived
 * afterwards (refreshRunTotals). The adjustment is saved before that, so a
 * failed refresh is logged and answers run_totals null: every surface that
 * shows figures recomputes them from the rows anyway.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { z } from 'zod'
import { SalaryEmployeeOverrideSchema } from '@/lib/api/schemas'
import type { Logger } from '@/lib/logger'
import { negativeNetSentence } from './approve-run'
import { effectiveRow, type EffectiveFiguresInput } from './effective-figures'
import { refreshRunTotals, type OverrideAffectedTotals } from './refresh-run-totals'
import type { RunEmployeeResult } from './run-employees'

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

export interface PayslipAdjustmentPreview {
  employee_name: string | null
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
  log: Pick<Logger, 'warn' | 'error'>
}

const ROW_COLUMNS =
  'id, tax_withheld, tax_withheld_override, avgifter_amount, avgifter_amount_override, avgifter_basis, avgifter_basis_override, override_reason'

const PREVIEW_COLUMNS =
  `${ROW_COLUMNS}, gross_salary, extra_tax_withheld, net_salary, vacation_accrual, vacation_accrual_avgifter, ` +
  'employee:employees(first_name, last_name, f_skatt_status)'

type PreviewRow = PayslipAdjustmentRow &
  EffectiveFiguresInput & { employee?: { first_name?: string | null; last_name?: string | null; f_skatt_status?: string | null } | null }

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

  if (args.dryRun) {
    const { data: current, error } = await supabase
      .from('salary_run_employees')
      .select(PREVIEW_COLUMNS)
      .eq('salary_run_id', args.salaryRunId)
      .eq('employee_id', args.employeeId)
      .eq('company_id', args.companyId)
      .maybeSingle()
    if (error) return { ok: false, code: 'INTERNAL_ERROR', details: { message: error.message } }
    if (!current) return { ok: false, code: 'SALARY_RUN_EMPLOYEE_NOT_FOUND' }
    const row = current as unknown as PreviewRow
    const adjustedRow: PreviewRow = { ...row, ...patch }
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
          current: adjustmentColumns(row),
          adjusted: adjustmentColumns(adjustedRow),
          before: adjustedFigures(row),
          after,
          warnings,
        },
      },
    }
  }

  const { data, error } = await supabase
    .from('salary_run_employees')
    .update(patch)
    .eq('salary_run_id', args.salaryRunId)
    .eq('employee_id', args.employeeId)
    .eq('company_id', args.companyId)
    .select(ROW_COLUMNS)
    .maybeSingle()
  if (error) return { ok: false, code: 'INTERNAL_ERROR', details: { message: error.message, code: error.code } }
  if (!data) return { ok: false, code: 'SALARY_RUN_EMPLOYEE_NOT_FOUND' }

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
