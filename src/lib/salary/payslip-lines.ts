/**
 * Shared payslip line-item commands.
 *
 * Single source of truth for creating, updating, and deleting
 * salary_line_items rows, consumed by:
 *   - the internal dashboard routes (app/api/salary/runs/[id]/lines/**)
 *   - the v1 REST routes (app/api/v1/.../salary-runs/[id]/.../lines/**)
 *   - the MCP staged-operation executor (update_payslip_line)
 *
 * Rules enforced here so they cannot drift between surfaces:
 *   - Lines are only editable while the run is in `draft` (BFL 5 kap: once
 *     the run advances, its numbers feed a verifikation).
 *   - The target salary_run_employee must belong to the given run.
 *   - Money is rounded via roundOre() (never naive Math.round(x*100)/100).
 *   - account_number is an override only: null books on the default the
 *     booking resolves from the item type and the employee
 *     (account-mapping.ts lineItemAccount), and changing a line's item type
 *     clears a stored account unless the patch sets one.
 *   - A line the calculation owns is never added, edited or deleted by hand
 *     (SALARY_LINE_CALCULATED): the next calculation, which every run needs
 *     before booking, would silently undo it (#3185, calculated-line-items.ts).
 *     On a run whose pay lines are taken as given (external-pay-lines.ts) the
 *     calculation derives none of the calculated types and no base pay, so
 *     those types and the payslip's own Grundlön or Timlön are accepted.
 *   - A text row carries words and no money; every other row needs a non-zero
 *     amount of a sign its type can mean, except a vacation row carrying days
 *     (text-rows.ts). A text row is forced to amount 0 and no account, and a
 *     row is never turned into or out of a text row.
 *   - The flags are the type's (line-item-roles.ts payslipLineFlags): no input
 *     carries them, and they are written on every insert and retype.
 *   - Every write clears the run's calculation first
 *     (invalidate-calculation.ts): the figures must be recalculated.
 *   - The payslip's own Grundlön or Timlön is the calculation's (Step 1 prices
 *     it from the pay type): no row of that type is added or typed by hand.
 *     The other base type is pay on top, such as extra hours at timlön on a
 *     monthly payslip (line-item-roles.ts, crm#1331).
 *   - No row names an account in 2710-2739: the run books its tax and
 *     avgifter there itself, from the numbers the AGI declares
 *     (line-account-override.ts isRunComputedTaxAccount).
 *   - A line may name a company pay type (pay_type_id or pay_type_code,
 *     lib/salary/pay-types.ts): an active one of this company. It gives the
 *     line's item_type (a line that names a type as well must name the same)
 *     and its name, account and price wherever the line gives none; every
 *     rule above then applies to that type. A retype that names no pay type
 *     leaves the pay type behind.
 *   - A row marked settles_variable_vacation_pay (semesterlön for rörliga
 *     lönedelar paid with the salary under a central kollektivavtal,
 *     variable-vacation-pay.ts) is a positive semesterersättning row of an
 *     employee on sammalöneregeln, and the confirmation is recorded in
 *     audit_log before the row is written: when it cannot be recorded
 *     nothing is written and the add fails. The mark is set when the row is added, never by an edit,
 *     and an edit's answer carries it.
 *
 * Result-object convention mirrors lib/salary/run-calculation.ts:
 * `{ ok: true, data } | { ok: false, code, details? }` where `code` is a key
 * in lib/errors/structured-errors.ts.
 */

import { randomUUID } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { z } from 'zod'
import type { CreateSalaryLineItemSchema, UpdateSalaryLineItemSchema } from '@/lib/api/schemas'
import { validateOneOffTaxLine } from '@/lib/salary/one-off-tax'
import { applyPayTypeToLine, resolvePayTypeReference } from '@/lib/salary/pay-types'
import { validateVacationCategoryLine } from '@/lib/salary/vacation-category'
import { roundOre } from '@/lib/money'
import { coerceDimensionsBag, DimensionsBagSchema } from '@/lib/bookkeeping/dimension-resolver'
import { isCalculatedLine, isCalculatedLineType } from '@/lib/salary/calculated-line-items'
import { invalidateRunCalculation, invalidateRunCalculationAgain } from '@/lib/salary/invalidate-calculation'
import { isBaseSalaryDisplayLine, isBaseSalaryLineType, isDeductionLineType, payslipLineFlags, pricedPayType } from '@/lib/salary/line-item-roles'
import { RUN_COMPUTED_TAX_ACCOUNT_MESSAGE, isRunComputedTaxAccount } from '@/lib/salary/line-account-override'
import { recordVariableVacationPayKollektivavtal } from '@/lib/salary/sammaloneregeln-kollektivavtal-record'
import { runNoLongerOpen, whileRunOpen } from '@/lib/salary/open-run'
import { GIVEN_VACATION_DEDUCTION_MESSAGE, isExternalPayLinesRun } from '@/lib/salary/external-pay-lines'
import type { SalaryLineItemType } from '@/types'
import {
  TEXT_ROW_RETYPE_MESSAGE,
  isTextRow,
  normalizeTextRow,
  validatePayslipLineContent,
} from '@/lib/salary/text-rows'

export type PayslipLineResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: string; details?: Record<string, unknown> }

export interface SalaryLineItemRow {
  id: string
  salary_run_employee_id: string
  company_id: string
  item_type: string
  description: string
  quantity: number | null
  unit_price: number | null
  amount: number
  is_taxable: boolean
  is_avgift_basis: boolean
  is_vacation_basis: boolean
  is_gross_deduction: boolean
  is_net_deduction: boolean
  account_number: string | null
  sort_order: number
  /** Engångsskatt percentage (lib/salary/one-off-tax.ts); null = taxed by the table. */
  one_off_tax_percent?: number | null
  /** Vacation pool a 'vacation' line draws from (lib/salary/vacation-category.ts); null = paid. */
  vacation_category?: string | null
  /** Origin year of the sparade dagar a 'saved' line consumes; null = oldest first. */
  vacation_saved_year?: string | null
  /** Present (true) on a row added as semesterlön for rörliga lönedelar paid with the salary. */
  settles_variable_vacation_pay?: true
  /** The company pay type the row was made from (lib/salary/pay-types.ts); present only when one was named. */
  pay_type_id?: string | null
  /** The line's own dimensions (salary-entries.ts merges them over the employee's); present only when it has some. */
  dimensions?: Record<string, string>
  created_at: string
  updated_at: string
}

export type CreatePayslipLineInput = Omit<
  z.infer<typeof CreateSalaryLineItemSchema>,
  'salary_run_employee_id'
>
export type UpdatePayslipLineInput = z.infer<typeof UpdateSalaryLineItemSchema>

/** A new line once its pay type, if any, is applied: a type and a description, and the pay type it names. */
type ResolvedCreateInput = Omit<CreatePayslipLineInput, 'item_type' | 'description' | 'pay_type_code'> & {
  item_type: NonNullable<CreatePayslipLineInput['item_type']>
  description: string
  pay_type_id?: string
}

/** A patch once its pay type, if any, is applied. */
type ResolvedUpdatePatch = Omit<UpdatePayslipLineInput, 'pay_type_code'> & { pay_type_id?: string }

/**
 * The line a create names: its pay type applied (pay-types.ts), or, naming
 * none, its own item_type and description, both then required.
 */
async function resolveCreateInput(
  supabase: SupabaseClient,
  companyId: string,
  input: CreatePayslipLineInput,
): Promise<PayslipLineResult<ResolvedCreateInput>> {
  const payType = await resolvePayTypeReference(supabase, companyId, input)
  if (!payType.ok) return payType
  const { pay_type_code: _code, pay_type_id: _id, ...fields } = input
  if (payType.data) {
    const applied = applyPayTypeToLine(fields, payType.data)
    if (!applied.ok) return applied
    // A line that names a pay type and sends a quantity but no amount (a
    // time system's "OB1, 12 h") is priced at quantity x à-pris, the pay
    // type's price unless the line gives its own, as the add-line dialog
    // prices it (manual-payslip-lines.ts): a deduction is stored negative.
    const line = applied.data
    if (line.amount === undefined && typeof line.quantity === 'number' && typeof line.unit_price === 'number') {
      const product = line.quantity * line.unit_price
      line.amount = isDeductionLineType(line.item_type) ? -roundOre(Math.abs(product)) : roundOre(product)
    }
    return { ok: true, data: line }
  }
  if (fields.item_type === undefined) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      details: { field: 'item_type', message: 'Ange radens typ (item_type) eller en löneart (pay_type_code).' },
    }
  }
  if (fields.description === undefined) {
    return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'description', message: 'Ange en text för raden (description).' } }
  }
  return { ok: true, data: { ...fields, item_type: fields.item_type, description: fields.description } }
}

/** The patch with its pay type applied, if it names one (pay-types.ts). */
async function resolveUpdatePatch(
  supabase: SupabaseClient,
  companyId: string,
  patch: UpdatePayslipLineInput,
): Promise<PayslipLineResult<ResolvedUpdatePatch>> {
  const payType = await resolvePayTypeReference(supabase, companyId, patch)
  if (!payType.ok) return payType
  const { pay_type_code: _code, pay_type_id: _id, ...fields } = patch
  if (!payType.data) return { ok: true, data: fields }
  const applied = applyPayTypeToLine(fields, payType.data)
  if (!applied.ok) return applied
  return { ok: true, data: applied.data }
}

/** Address the target row either by the join-row id (internal UI) or by the
 * employee id (v1/MCP callers, who know employee_id but not the sre id). */
export type PayslipLineTarget = { salaryRunEmployeeId: string } | { employeeId: string }

const LINE_COLUMNS =
  'id, salary_run_employee_id, company_id, item_type, description, quantity, unit_price, amount, ' +
  'is_taxable, is_avgift_basis, is_vacation_basis, is_gross_deduction, is_net_deduction, ' +
  'account_number, sort_order, one_off_tax_percent, vacation_category, vacation_saved_year, ' +
  'created_at, updated_at'

/**
 * Verify the run exists in this company and is still a draft.
 * Exported so surfaces that only need the gate (dry-run previews) can reuse it.
 * Read with every column, so it needs no column that may not exist yet
 * (external_pay_lines is absent until migration 20261210220000 is applied:
 * a run whose pay lines are not given).
 */
export async function assertRunDraft(
  supabase: SupabaseClient,
  companyId: string,
  salaryRunId: string,
): Promise<PayslipLineResult<{ id: string; status: string; external_pay_lines?: boolean }>> {
  const { data, error } = await supabase
    .from('salary_runs')
    .select('*')
    .eq('id', salaryRunId)
    .eq('company_id', companyId)
    .maybeSingle()

  if (error) {
    return { ok: false, code: 'INTERNAL_ERROR', details: { message: error.message } }
  }
  const run = data as { id: string; status: string; external_pay_lines?: boolean } | null
  if (!run) {
    return { ok: false, code: 'SALARY_RUN_NOT_FOUND' }
  }
  if (run.status !== 'draft') {
    return { ok: false, code: 'SALARY_RUN_LINE_NOT_DRAFT', details: { current_status: run.status } }
  }
  return {
    ok: true,
    data: { id: run.id, status: run.status, external_pay_lines: isExternalPayLinesRun(run) },
  }
}

/** Resolve the salary_run_employees row for a target within a run. */
export async function resolveRunEmployee(
  supabase: SupabaseClient,
  companyId: string,
  salaryRunId: string,
  target: PayslipLineTarget,
): Promise<PayslipLineResult<{ id: string; employee_id: string }>> {
  let query = supabase
    .from('salary_run_employees')
    .select('id, employee_id')
    .eq('salary_run_id', salaryRunId)
    .eq('company_id', companyId)

  if ('salaryRunEmployeeId' in target) {
    query = query.eq('id', target.salaryRunEmployeeId)
  } else {
    query = query.eq('employee_id', target.employeeId)
  }

  const { data: sre, error } = await query.maybeSingle()
  if (error) {
    return { ok: false, code: 'INTERNAL_ERROR', details: { message: error.message } }
  }
  if (!sre) {
    return { ok: false, code: 'SALARY_RUN_EMPLOYEE_NOT_FOUND' }
  }
  return { ok: true, data: sre as { id: string; employee_id: string } }
}

/** The columns that say whether the calculation owns a line (not part of the row callers see). */
const PROVENANCE_COLUMNS = 'calculation_source, source_benefit_id, source_recurring_line_id, source_pay_input_id'

/**
 * Load a line and verify it belongs to the given run (via its sre), and say
 * whether the calculation owns it.
 */
async function loadLineInRun(
  supabase: SupabaseClient,
  companyId: string,
  salaryRunId: string,
  lineId: string,
  externalPayLines: boolean,
): Promise<PayslipLineResult<{ line: SalaryLineItemRow; calculated: boolean }>> {
  const { data, error } = await supabase
    .from('salary_line_items')
    .select(`${LINE_COLUMNS}, ${PROVENANCE_COLUMNS}, salary_run_employee:salary_run_employees(salary_run_id)`)
    .eq('id', lineId)
    .eq('company_id', companyId)
    .maybeSingle()

  if (error) {
    return { ok: false, code: 'INTERNAL_ERROR', details: { message: error.message } }
  }
  const row = data as
    | (SalaryLineItemRow & {
        salary_run_employee?: { salary_run_id: string } | null
        calculation_source?: string | null
        source_benefit_id?: string | null
        source_recurring_line_id?: string | null
        source_pay_input_id?: string | null
      })
    | null
  if (!row || row.salary_run_employee?.salary_run_id !== salaryRunId) {
    return { ok: false, code: 'SALARY_LINE_NOT_FOUND' }
  }
  const {
    salary_run_employee: _sre,
    calculation_source,
    source_benefit_id,
    source_recurring_line_id,
    source_pay_input_id,
    ...line
  } = row
  const calculated = isCalculatedLine(
    {
      item_type: line.item_type,
      calculation_source,
      source_benefit_id,
      source_recurring_line_id,
      source_pay_input_id,
    },
    { externalPayLines },
  )
  return { ok: true, data: { line: line as SalaryLineItemRow, calculated } }
}

/**
 * A negative vacation row on a run whose pay lines are given. The type is
 * outside the semesterunderlag, so a semesterlöneavdrag or obetald semester
 * sent this way would leave the procentregeln accrual as if the days were
 * paid: a semesterlöneavdrag is sent as a negative monthly_salary row and
 * a monthly employee's obetald semester as a negative unpaid_leave row
 * (external-pay-lines.ts).
 * Judged on the row
 * as it will be stored.
 */
function givenVacationDeductionRefusal(
  external: boolean,
  row: { item_type?: unknown; amount?: unknown },
): PayslipLineResult<never> | null {
  if (!external || row.item_type !== 'vacation') return null
  if (typeof row.amount !== 'number' || !(roundOre(row.amount) < 0)) return null
  return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'amount', message: GIVEN_VACATION_DEDUCTION_MESSAGE } }
}

/** The refusal for a line the calculation owns. */
function calculatedLineRefusal(details: Record<string, unknown>): PayslipLineResult<never> {
  return { ok: false, code: 'SALARY_LINE_CALCULATED', details }
}

/** The refusal for an account the run books itself (2710-2739), judged on the account the row would store. */
function taxAccountRefusal(accountNumber: unknown): PayslipLineResult<never> | null {
  if (typeof accountNumber !== 'string' || !isRunComputedTaxAccount(accountNumber)) return null
  return {
    ok: false,
    code: 'VALIDATION_ERROR',
    details: { field: 'account_number', message: RUN_COMPUTED_TAX_ACCOUNT_MESSAGE },
  }
}

export const OWN_MONTHLY_SALARY_LINE_MESSAGE =
  'Grundlönen för en månadsavlönad räknas fram av lönekörningen från månadslönen och visas på raden Grundlön. ' +
  'Ändra lönen för den här lönekörningen i stället. Extra timmar läggs som Timlön, ett annat tillägg som Övrigt.'
export const OWN_HOURLY_SALARY_LINE_MESSAGE =
  'Timlönen för en timavlönad räknas fram av lönekörningen från de arbetade timmarna och visas på raden Timlön. ' +
  'Ändra timmarna i stället. Extra ersättning med ett annat timpris läggs som Övrigt.'

/** details.reason of the refusal below, for a caller that acts on it. */
export const OWN_BASE_SALARY_ROW_KEPT = 'own_base_salary_row_kept'

/** Why the payslip's own Grundlön or Timlön row stays (ownBaseSalaryRowKept), in Swedish and English. */
export const OWN_MONTHLY_SALARY_ROW_KEPT_MESSAGE = {
  sv:
    'Raden Grundlön visar grundlönen som lönekörningen räknar fram från månadslönen, och den kan inte tas bort eller byta typ. ' +
    'Grundlönen ändras med lönen för den här lönekörningen, till 0 kr för en månad utan grundlön, och raden försvinner när lönebeskedet byter till timlön.',
  en:
    'The Grundlön row shows the base salary the run prices from the monthly salary, and it cannot be deleted or change type. ' +
    "The base salary changes with this run's salary, to 0 for a month without one, and the row goes when the payslip moves to hourly pay.",
}
export const OWN_HOURLY_SALARY_ROW_KEPT_MESSAGE = {
  sv:
    'Raden Timlön visar timlönen som lönekörningen räknar fram från de arbetade timmarna, och den kan inte tas bort eller byta typ. ' +
    'Timlönen ändras med timmarna, och raden försvinner när lönebeskedet byter till månadslön.',
  en:
    'The Timlön row shows the hourly pay the run prices from the hours worked, and it cannot be deleted or change type. ' +
    'The hourly pay changes with the hours, and the row goes when the payslip moves to monthly pay.',
}

/**
 * Refuses deleting or retyping the payslip's own Grundlön or Timlön row, the
 * base type of the run row's pay type (salary_run_employees.salary_type). The
 * row shows Step 1 and pays nothing itself, so taking it away changes no pay;
 * and a change of pay type tells a row typed as pay on top under the old pay
 * type from the display it writes by this row being there
 * (base-salary-line.ts rowsTheSwapTakesOver). Gone by hand, such a row would
 * become the new display at the switch and never be paid. So the line
 * commands leave the row to the change of pay type. The caller leaves out a
 * run whose pay lines are given: there the row is a sent line.
 */
async function ownBaseSalaryRowKept(
  supabase: SupabaseClient,
  companyId: string,
  line: { salary_run_employee_id: string; item_type: unknown },
): Promise<PayslipLineResult<never> | null> {
  if (!isBaseSalaryLineType(line.item_type)) return null
  const { data, error } = await supabase
    .from('salary_run_employees')
    .select('salary_type')
    .eq('id', line.salary_run_employee_id)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) {
    return { ok: false, code: 'INTERNAL_ERROR', details: { message: error.message } }
  }
  const salaryType = (data as { salary_type?: string | null } | null)?.salary_type
  if (!salaryType || !isBaseSalaryDisplayLine(line.item_type, [salaryType])) return null
  const message = line.item_type === 'monthly_salary' ? OWN_MONTHLY_SALARY_ROW_KEPT_MESSAGE : OWN_HOURLY_SALARY_ROW_KEPT_MESSAGE
  return {
    ok: false,
    code: 'VALIDATION_ERROR',
    details: { reason: OWN_BASE_SALARY_ROW_KEPT, field: 'item_type', message: message.sv, message_en: message.en },
  }
}

/**
 * Refuses a Grundlön/Timlön row of the payslip's own pay type: Step 1 prices
 * that pay from the monthly salary or the worked hours and never reads the
 * row, so a second one would be printed and paid nothing (crm#1331). Judged
 * against the run's snapshot and the pay type the next calculation prices
 * (pricedPayType): on an ordinary run the employee's current one, which the
 * next calculation makes the payslip's; on a correction the payslip's own.
 * The other base type is accepted: it is pay on top.
 */
async function ownBaseSalaryLineRefusal(
  supabase: SupabaseClient,
  companyId: string,
  salaryRunEmployeeId: string,
  itemType: unknown,
): Promise<PayslipLineResult<never> | null> {
  if (!isBaseSalaryLineType(itemType)) return null
  const { data, error } = await supabase
    .from('salary_run_employees')
    .select('salary_type, employee:employees(salary_type), salary_run:salary_runs(corrects_run_id)')
    .eq('id', salaryRunEmployeeId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) {
    return { ok: false, code: 'INTERNAL_ERROR', details: { message: error.message } }
  }
  const row = data as {
    salary_type?: string | null
    employee?: { salary_type?: string | null } | null
    salary_run?: { corrects_run_id?: string | null } | null
  } | null
  const priced = pricedPayType(row?.salary_run ?? {}, row?.salary_type, row?.employee?.salary_type)
  if (!isBaseSalaryDisplayLine(itemType, [row?.salary_type, priced])) return null
  return {
    ok: false,
    code: 'VALIDATION_ERROR',
    details: {
      field: 'item_type',
      message: itemType === 'monthly_salary' ? OWN_MONTHLY_SALARY_LINE_MESSAGE : OWN_HOURLY_SALARY_LINE_MESSAGE,
    },
  }
}

export const VARIABLE_VACATION_PAY_WITH_SALARY_TYPE_MESSAGE =
  'Bara en rad av typen Semesterersättning kan vara semesterlön på rörliga lönedelar som betalas ut med lönen.'
export const VARIABLE_VACATION_PAY_WITH_SALARY_AMOUNT_MESSAGE =
  'Semesterlön på rörliga lönedelar som betalas ut med lönen anges som ett belopp över 0 kr.'
export const VARIABLE_VACATION_PAY_WITH_SALARY_RULE_MESSAGE =
  'Semesterlön på rörliga lönedelar betalas ut med lönen bara för en anställd med sammalöneregeln. ' +
  'Med procentregeln ingår de rörliga lönedelarna redan i semesterlönen.'
export const VARIABLE_VACATION_PAY_WITH_SALARY_RECORD_MESSAGE =
  'Bekräftelsen om kollektivavtal kunde inte sparas, så raden lades inte till. Försök igen.'
export const VARIABLE_VACATION_PAY_WITH_SALARY_RETYPE_MESSAGE =
  'Raden är semesterlön på rörliga lönedelar som betalas ut med lönen enligt kollektivavtal och kan inte byta typ. ' +
  'Ta bort raden och lägg till en ny i stället.'

/**
 * Refuses settles_variable_vacation_pay where it cannot mean what it says:
 * on another type than semesterersättning, on an amount that is not above
 * zero, or for an employee who is not on sammalöneregeln (under procentregeln
 * the variable pay is already in the 12 % base, and under the
 * semesterersättning rule it is paid with every run anyway).
 */
async function variableVacationPayWithSalaryRefusal(
  supabase: SupabaseClient,
  companyId: string,
  salaryRunEmployeeId: string,
  input: CreatePayslipLineInput,
): Promise<PayslipLineResult<never> | null> {
  const refuse = (field: string, message: string): PayslipLineResult<never> => ({
    ok: false,
    code: 'VALIDATION_ERROR',
    details: { field, message },
  })
  if (input.item_type !== 'semesterersattning') {
    return refuse('settles_variable_vacation_pay', VARIABLE_VACATION_PAY_WITH_SALARY_TYPE_MESSAGE)
  }
  if (typeof input.amount !== 'number' || !(roundOre(input.amount) > 0)) {
    return refuse('amount', VARIABLE_VACATION_PAY_WITH_SALARY_AMOUNT_MESSAGE)
  }
  const { data, error } = await supabase
    .from('salary_run_employees')
    .select('employee:employees(vacation_rule)')
    .eq('id', salaryRunEmployeeId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) {
    return { ok: false, code: 'INTERNAL_ERROR', details: { message: error.message } }
  }
  const rule = (data as { employee?: { vacation_rule?: string | null } | null } | null)?.employee?.vacation_rule
  if (rule !== 'sammaloneregeln') {
    return refuse('settles_variable_vacation_pay', VARIABLE_VACATION_PAY_WITH_SALARY_RULE_MESSAGE)
  }
  return null
}

export async function createPayslipLine(
  supabase: SupabaseClient,
  args: {
    companyId: string
    salaryRunId: string
    target: PayslipLineTarget
    input: CreatePayslipLineInput
    /** Validate + resolve only; return the would-be row (id null) without writing. */
    dryRun?: boolean
  },
): Promise<PayslipLineResult<SalaryLineItemRow | (Omit<SalaryLineItemRow, 'id' | 'created_at' | 'updated_at'> & { id: null })>> {
  const resolved = await resolveCreateInput(supabase, args.companyId, args.input)
  if (!resolved.ok) return resolved
  const input = resolved.data

  const gate = await assertRunDraft(supabase, args.companyId, args.salaryRunId)
  if (!gate.ok) return gate
  const external = isExternalPayLinesRun(gate.data)

  if (!external && isCalculatedLineType(input.item_type)) {
    return calculatedLineRefusal({ item_type: input.item_type })
  }

  const sre = await resolveRunEmployee(supabase, args.companyId, args.salaryRunId, args.target)
  if (!sre.ok) return sre

  if (!external) {
    const ownBase = await ownBaseSalaryLineRefusal(supabase, args.companyId, sre.data.id, input.item_type)
    if (ownBase) return ownBase
  }

  const text = isTextRow(input)
  const flags = payslipLineFlags(input.item_type as SalaryLineItemType)
  // Words and no money on a text row; a non-zero amount on any other row
  // (the dialog's rule, now every door's: a 0 kr row printed "0,00").
  // Judged on the amount as stored: 0,004 kr rounds to a 0 kr row.
  const contentIssue = validatePayslipLineContent({
    ...input,
    amount: typeof input.amount === 'number' ? roundOre(input.amount) : input.amount,
  })
  if (contentIssue) {
    return { ok: false, code: 'VALIDATION_ERROR', details: { field: contentIssue.field, message: contentIssue.message } }
  }
  const vacationDeduction = givenVacationDeductionRefusal(external, input)
  if (vacationDeduction) return vacationDeduction
  // Engångsskatt only on a positive taxable addition of an eligible type;
  // the same rule the DB CHECK enforces, answered here as a 400 with a
  // Swedish reason instead of a 23514.
  const oneOffError = validateOneOffTaxLine({ ...input, ...flags, amount: input.amount ?? 0 })
  if (oneOffError) {
    return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'one_off_tax_percent', message: oneOffError } }
  }
  // A vacation category only on a vacation line, a saved year only with
  // category 'saved' (the same rule the two DB CHECKs enforce as 23514).
  const categoryError = validateVacationCategoryLine(input)
  if (categoryError) {
    return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'vacation_category', message: categoryError } }
  }
  // A text row has no account to choose. Any other row's account is an
  // override only; without one the booking resolves the default.
  const accountNumber = text ? null : input.account_number || null
  const taxAccount = taxAccountRefusal(accountNumber)
  if (taxAccount) return taxAccount
  // Semesterlön for rörliga lönedelar paid with the salary: the caller's
  // word that a central kollektivavtal allows it, judged here and recorded
  // before the row is written, under the id the row then gets. Written only
  // when true, so no other row names the column (absent until migration
  // 20261125180000 is applied).
  const settles = input.settles_variable_vacation_pay === true
  if (settles) {
    const refusal = await variableVacationPayWithSalaryRefusal(supabase, args.companyId, sre.data.id, input)
    if (refusal) return refusal
  }
  const markedId = settles ? randomUUID() : null

  const ownDimensions = lineDimensionsInput(text, input.dimensions)
  if (!ownDimensions.ok) return ownDimensions

  const row = {
    ...(markedId ? { id: markedId } : {}),
    salary_run_employee_id: sre.data.id,
    company_id: args.companyId,
    item_type: input.item_type,
    description: text ? normalizeTextRow(input.description) : input.description,
    quantity: input.quantity ?? null,
    unit_price: input.unit_price ?? null,
    // validatePayslipLineContent guaranteed a finite amount on a money row;
    // a vacation row that carries only its days is stored at 0 kr.
    amount: text ? 0 : roundOre(input.amount ?? 0),
    ...flags,
    account_number: accountNumber,
    sort_order: input.sort_order,
    one_off_tax_percent: input.one_off_tax_percent ?? null,
    vacation_category: input.vacation_category ?? null,
    vacation_saved_year: input.vacation_saved_year ?? null,
    ...(settles ? { settles_variable_vacation_pay: true as const } : {}),
    // Written only when named, so a line without one names no column that
    // is absent until migration 20261210222100 is applied.
    ...(input.pay_type_id ? { pay_type_id: input.pay_type_id } : {}),
    // Likewise only when the line has dimensions of its own (migration
    // 20261210222400); without, the line books on the employee's bag.
    ...(ownDimensions.data ? { dimensions: ownDimensions.data } : {}),
  }

  if (args.dryRun) {
    return { ok: true, data: { ...row, id: null } }
  }

  const invalidated = await invalidateRunCalculation(supabase, args.companyId, { salaryRunEmployeeId: sre.data.id })
  if (invalidated) return invalidated

  // The mark rests on the confirmation, so the confirmation is recorded first:
  // no marked row ever stands without it. A row that then fails to insert
  // leaves a confirmation the user did give, for a row that was never stored.
  if (markedId) {
    const recorded = await recordVariableVacationPayKollektivavtal({
      companyId: args.companyId,
      employeeId: sre.data.employee_id,
      salaryRunId: args.salaryRunId,
      salaryLineItemId: markedId,
    })
    if (!recorded) {
      return { ok: false, code: 'INTERNAL_ERROR', details: { message: VARIABLE_VACATION_PAY_WITH_SALARY_RECORD_MESSAGE } }
    }
  }

  const { data: created, error } = await whileRunOpen(supabase.from('salary_line_items').insert(row))
    .select(LINE_COLUMNS)
    .single()

  if (error) {
    const status = runNoLongerOpen(error)
    if (status) return { ok: false, code: 'SALARY_RUN_LINE_NOT_DRAFT', details: { current_status: status } }
    return { ok: false, code: 'INTERNAL_ERROR', details: { message: error.message } }
  }
  await invalidateRunCalculationAgain(supabase, args.companyId, { salaryRunEmployeeId: sre.data.id })
  const line = created as unknown as SalaryLineItemRow
  const withPayType = input.pay_type_id ? { ...line, pay_type_id: input.pay_type_id } : line
  const withDimensions = ownDimensions.data ? { ...withPayType, dimensions: ownDimensions.data } : withPayType
  return { ok: true, data: markedId ? { ...withDimensions, settles_variable_vacation_pay: true } : withDimensions }
}

/**
 * A line's own dimensions as given (salary_line_items.dimensions), normalized:
 * undefined when none or empty, so the line books on the employee's bag. A
 * text row is words only and carries none.
 */
function lineDimensionsInput(
  text: boolean,
  raw: Record<string, string> | undefined,
): PayslipLineResult<Record<string, string> | undefined> {
  // Every door but the staged MCP edit parses the bag with the schema first;
  // a malformed one is refused here too, never read as "no dimensions".
  if (raw !== undefined && !DimensionsBagSchema.safeParse(raw).success) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      details: {
        field: 'dimensions',
        message: 'Dimensioner anges som {SIE-dimensionsnummer: kod}, till exempel {"6": "P001"} för ett projekt.',
      },
    }
  }
  const bag = coerceDimensionsBag(raw)
  if (bag && text) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      details: { field: 'dimensions', message: 'En textrad är bara ord och har inga dimensioner.' },
    }
  }
  return { ok: true, data: bag }
}

/**
 * Whether a stored row carries settles_variable_vacation_pay. Read with every
 * column, so it needs no column that may not exist yet (absent until
 * migration 20261125180000 is applied: unmarked).
 */
async function storedVariableVacationPayMark(
  supabase: SupabaseClient,
  companyId: string,
  lineId: string,
): Promise<PayslipLineResult<boolean>> {
  const { data, error } = await supabase
    .from('salary_line_items')
    .select('*')
    .eq('id', lineId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) {
    return { ok: false, code: 'INTERNAL_ERROR', details: { message: error.message } }
  }
  return { ok: true, data: (data as { settles_variable_vacation_pay?: boolean } | null)?.settles_variable_vacation_pay === true }
}

/**
 * The pay type a stored line names, or null. Read with every column, like
 * storedVariableVacationPayMark, so it needs no column that may not exist yet.
 */
async function storedPayTypeId(
  supabase: SupabaseClient,
  companyId: string,
  lineId: string,
): Promise<PayslipLineResult<string | null>> {
  const { data, error } = await supabase
    .from('salary_line_items')
    .select('*')
    .eq('id', lineId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) {
    return { ok: false, code: 'INTERNAL_ERROR', details: { message: error.message } }
  }
  return { ok: true, data: (data as { pay_type_id?: string | null } | null)?.pay_type_id ?? null }
}

export async function updatePayslipLine(
  supabase: SupabaseClient,
  args: {
    companyId: string
    salaryRunId: string
    lineId: string
    patch: UpdatePayslipLineInput
    /** Validate + resolve only; return the merged row without writing. */
    dryRun?: boolean
  },
): Promise<PayslipLineResult<SalaryLineItemRow>> {
  // A patch that names a pay type retypes the line to it (pay-types.ts).
  const resolvedPatch = await resolveUpdatePatch(supabase, args.companyId, args.patch)
  if (!resolvedPatch.ok) return resolvedPatch
  const patch = resolvedPatch.data

  const gate = await assertRunDraft(supabase, args.companyId, args.salaryRunId)
  if (!gate.ok) return gate
  const external = isExternalPayLinesRun(gate.data)

  if (!external && patch.item_type !== undefined && isCalculatedLineType(patch.item_type)) {
    return calculatedLineRefusal({ salary_line_item_id: args.lineId, item_type: patch.item_type })
  }

  const loaded = await loadLineInRun(supabase, args.companyId, args.salaryRunId, args.lineId, external)
  if (!loaded.ok) return loaded
  if (loaded.data.calculated) {
    return calculatedLineRefusal({ salary_line_item_id: args.lineId, item_type: loaded.data.line.item_type })
  }
  const existing = { data: loaded.data.line }
  // The row that shows Step 1 never changes type, and no row is retyped into
  // the payslip's own Grundlön/Timlön (an edit of a row that keeps its type is
  // not judged here).
  if (!external && patch.item_type !== undefined && patch.item_type !== existing.data.item_type) {
    const ownRow = await ownBaseSalaryRowKept(supabase, args.companyId, existing.data)
    if (ownRow) return ownRow
    const ownBase = await ownBaseSalaryLineRefusal(
      supabase,
      args.companyId,
      existing.data.salary_run_employee_id,
      patch.item_type,
    )
    if (ownBase) return ownBase
  }
  // A row paid as semesterlön for rörliga lönedelar stays semesterersättning
  // (the DB CHECK of migration 20261125180000), and the answer to an edit of
  // it says it is still marked.
  let marked = false
  if (existing.data.item_type === 'semesterersattning') {
    const mark = await storedVariableVacationPayMark(supabase, args.companyId, args.lineId)
    if (!mark.ok) return mark
    marked = mark.data
    if (marked && patch.item_type !== undefined && patch.item_type !== existing.data.item_type) {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        details: { field: 'item_type', message: VARIABLE_VACATION_PAY_WITH_SALARY_RETYPE_MESSAGE },
      }
    }
  }
  const withMark = (line: SalaryLineItemRow): SalaryLineItemRow =>
    marked ? { ...line, settles_variable_vacation_pay: true } : line
  const text = isTextRow(existing.data)
  if (patch.item_type !== undefined && isTextRow(patch) !== text) {
    return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'item_type', message: TEXT_ROW_RETYPE_MESSAGE } }
  }

  // The flags are the type's whatever the patch holds; a retype brings its own.
  const updates: Record<string, unknown> = {
    ...patch,
    ...payslipLineFlags((patch.item_type ?? existing.data.item_type) as SalaryLineItemType),
  }
  // A stored account belonged to the old item type (a bonus turned into a
  // union deduction must not stay on 7210): a type change drops it so the
  // line books on its new type's default, unless the patch names one.
  if (
    updates.item_type !== undefined &&
    updates.item_type !== loaded.data.line.item_type &&
    !('account_number' in updates)
  ) {
    updates.account_number = null
  }
  // A line retyped by hand is no longer its pay type's: the type and the pay
  // type it names never disagree. Cleared only on a line that names one, read
  // with every column, so a retype names no column that is absent until
  // migration 20261210222100 is applied.
  if (
    updates.item_type !== undefined &&
    updates.item_type !== loaded.data.line.item_type &&
    patch.pay_type_id === undefined
  ) {
    const stored = await storedPayTypeId(supabase, args.companyId, args.lineId)
    if (!stored.ok) return stored
    if (stored.data) updates.pay_type_id = null
  }
  // Dimensions only when the patch names them (the column is absent until
  // migration 20261210222400): normalized, and {} returns the line to the
  // employee's bag.
  if ('dimensions' in updates) {
    const ownDimensions = lineDimensionsInput(text, patch.dimensions)
    if (!ownDimensions.ok) return ownDimensions
    updates.dimensions = ownDimensions.data ?? {}
  }
  if (typeof updates.amount === 'number') {
    updates.amount = roundOre(updates.amount)
  }
  if (text) {
    // A text row stays words only whatever the patch says about its account;
    // an amount in the patch must be 0 (checked below).
    updates.account_number = null
    if (typeof updates.description === 'string') updates.description = normalizeTextRow(updates.description)
  }
  // Moving the category off 'saved' (null returns the line to paid days)
  // retires the origin year with it unless the caller sets the year itself.
  if (
    'vacation_category' in updates &&
    updates.vacation_category !== 'saved' &&
    !('vacation_saved_year' in updates)
  ) {
    updates.vacation_saved_year = null
  }
  // Validate the row as it will read after the patch: a sparse update that
  // changes the type or the sign can invalidate a percentage set earlier.
  const merged = { ...existing.data, ...updates } as SalaryLineItemRow
  // The content rule on the merged row, but only when the patch touches what
  // decides it, so an unrelated edit of a 0 kr row stored before the rule
  // existed still goes through. A text row is always checked.
  const touchesContent = text || ['amount', 'quantity', 'item_type'].some((key) => key in updates)
  const contentIssue = touchesContent ? validatePayslipLineContent(merged) : null
  if (contentIssue) {
    return { ok: false, code: 'VALIDATION_ERROR', details: { field: contentIssue.field, message: contentIssue.message } }
  }
  // Only when the patch touches the type or the amount, like the content rule.
  const vacationDeduction =
    'amount' in updates || 'item_type' in updates ? givenVacationDeductionRefusal(external, merged) : null
  if (vacationDeduction) return vacationDeduction
  const oneOffError = validateOneOffTaxLine(merged)
  if (oneOffError) {
    return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'one_off_tax_percent', message: oneOffError } }
  }
  const categoryError = validateVacationCategoryLine(merged)
  if (categoryError) {
    return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'vacation_category', message: categoryError } }
  }
  // Only an account the patch names (a text row's is already forced null),
  // so an unrelated edit of a row stored before the refusal still goes
  // through.
  const taxAccount = taxAccountRefusal(updates.account_number)
  if (taxAccount) return taxAccount

  if (args.dryRun) {
    return { ok: true, data: withMark({ ...existing.data, ...updates } as SalaryLineItemRow) }
  }

  const invalidated = await invalidateRunCalculation(supabase, args.companyId, {
    salaryRunEmployeeId: existing.data.salary_run_employee_id,
  })
  if (invalidated) return invalidated

  const { data: updated, error } = await whileRunOpen(
    supabase.from('salary_line_items').update(updates).eq('id', args.lineId).eq('company_id', args.companyId),
  )
    .select(LINE_COLUMNS)
    .maybeSingle()

  if (error) {
    const status = runNoLongerOpen(error)
    if (status) return { ok: false, code: 'SALARY_RUN_LINE_NOT_DRAFT', details: { current_status: status } }
    return { ok: false, code: 'INTERNAL_ERROR', details: { message: error.message } }
  }
  if (!updated) {
    return { ok: false, code: 'SALARY_LINE_NOT_FOUND' }
  }
  await invalidateRunCalculationAgain(supabase, args.companyId, {
    salaryRunEmployeeId: existing.data.salary_run_employee_id,
  })
  const line = updated as unknown as SalaryLineItemRow
  // The pay type and the dimensions are not among the columns read back
  // (absent until their migrations): the answer carries what the patch wrote.
  const withPayType = 'pay_type_id' in updates ? { ...line, pay_type_id: updates.pay_type_id as string | null } : line
  const written = updates.dimensions as Record<string, string> | undefined
  const withDimensions = written && Object.keys(written).length > 0 ? { ...withPayType, dimensions: written } : withPayType
  return { ok: true, data: withMark(withDimensions) }
}

export async function deletePayslipLine(
  supabase: SupabaseClient,
  args: {
    companyId: string
    salaryRunId: string
    lineId: string
    /** Validate + resolve only; do not delete. */
    dryRun?: boolean
  },
): Promise<PayslipLineResult<{ deleted: true; salary_line_item_id: string }>> {
  const gate = await assertRunDraft(supabase, args.companyId, args.salaryRunId)
  if (!gate.ok) return gate

  const existing = await loadLineInRun(
    supabase,
    args.companyId,
    args.salaryRunId,
    args.lineId,
    isExternalPayLinesRun(gate.data),
  )
  if (!existing.ok) return existing
  if (existing.data.calculated) {
    return calculatedLineRefusal({ salary_line_item_id: args.lineId, item_type: existing.data.line.item_type })
  }
  if (!isExternalPayLinesRun(gate.data)) {
    const ownRow = await ownBaseSalaryRowKept(supabase, args.companyId, existing.data.line)
    if (ownRow) return ownRow
  }

  if (args.dryRun) {
    return { ok: true, data: { deleted: true, salary_line_item_id: args.lineId } }
  }

  const invalidated = await invalidateRunCalculation(supabase, args.companyId, {
    salaryRunEmployeeId: existing.data.line.salary_run_employee_id,
  })
  if (invalidated) return invalidated

  const { error } = await whileRunOpen(
    supabase.from('salary_line_items').delete().eq('id', args.lineId).eq('company_id', args.companyId),
  )

  if (error) {
    const status = runNoLongerOpen(error)
    if (status) return { ok: false, code: 'SALARY_RUN_LINE_NOT_DRAFT', details: { current_status: status } }
    return { ok: false, code: 'INTERNAL_ERROR', details: { message: error.message } }
  }
  await invalidateRunCalculationAgain(supabase, args.companyId, {
    salaryRunEmployeeId: existing.data.line.salary_run_employee_id,
  })
  return { ok: true, data: { deleted: true, salary_line_item_id: args.lineId } }
}
