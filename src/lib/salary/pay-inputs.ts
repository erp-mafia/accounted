/**
 * The pay-input register (löneunderlag från andra system): commands.
 *
 * A time, staffing or HR system sends what employees are owed as rows of
 * (employee, pay type code, date, quantity or amount): OB hours, overtime,
 * mertid, a bonus, traktamente. The rows wait in salary_pay_inputs (migration
 * 20261211130000) until the salary run whose avvikelseperiod holds their date
 * is calculated; run-calculation.ts then makes one payslip line of each
 * through the company's pay type (pay-types.ts), marked with
 * salary_line_items.source_pay_input_id, and derives it again on every
 * calculation. The pay type decides the line type, and with it tax,
 * avgifter, the AGI field and the vacation basis: a pay input changes no rule.
 *
 * The rules, in one place for every door (v1 now; MCP and the file import
 * use the same commands):
 *   - an employee is named by employee_id or by employee_number (the
 *     anställningsnummer a time system knows them by, employee-number.ts);
 *   - a pay type is named by its code, whatever its case. It must be active,
 *     and built on a line type a pay input may carry (PAY_INPUT_ITEM_TYPES):
 *     never one the calculation owns (absence, OB and overtime by rule,
 *     whose hours go to the absence and worked-hours registers), nor
 *     Grundlön, vacation or a förmån repayment, which have their own paths.
 *     Nor Timlön for an employee paid by the hour: the run prices their
 *     timlön from the worked hours and reads no Timlön row as pay
 *     (line-item-roles.ts), so the row would be printed and never paid. On a
 *     monthly-paid employee's payslip a Timlön row is mertid, pay on top;
 *   - a row is priced like a payslip line naming a pay type
 *     (payslip-lines.ts): its amount as sent, else quantity x its unit_price,
 *     else x the pay type's default price, a deduction stored negative; the
 *     result passes the one content rule every payslip row passes
 *     (text-rows.ts validatePayslipLineContent);
 *   - one row per (employee, date, pay type, source, external_ref): sending
 *     the same rows again converges on the same register. With `replace`,
 *     the request is the sender's whole truth for a date window: its other
 *     rows from the same source in that window are deleted;
 *   - the register locks of the other registers apply (register-locks.ts,
 *     kind 'pay_input'): a row a run in review, approved, paid or booked
 *     read is not rewritten, and a new row on a date a paid or declared run
 *     read is a late row, written only with carried_to_run_id naming the next
 *     draft run, which pays it. A write a draft run reads clears its
 *     calculation (invalidate-calculation.ts).
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import { applyListPage } from '@/lib/api/v1/pagination'
import { DimensionsBagSchema } from '@/lib/bookkeeping/dimension-resolver'
import { atMostTwoDecimals, roundOre } from '@/lib/money'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import type { SalaryLineItemType } from '@/types'
import { DERIVED_ABSENCE_TYPES, DERIVED_PREMIUM_TYPES } from './calculated-line-items'
import { PRE_APPROVAL_STATUSES } from './calculation-state'
import { employeeNumberKey } from './employee-number'
import { invalidateRegisterReaders, invalidateRunCalculationAgain } from './invalidate-calculation'
import { CarriedToRunIdSchema } from './late-days'
import { isBaseSalaryDisplayLine, isDeductionLineType } from './line-item-roles'
import { clearsOpenRuns, onlyOpenRuns, runNoLongerOpen, type InputReach } from './open-run'
import { PAY_TYPE_ITEM_TYPES } from './pay-type-item-types'
import { checkRegisterRangeDelete, loadRegisterRuns, planRegisterUpsert } from './register-locks'
import { namingReportClaim, type ReportClaim } from './report-claim'
import { validatePayslipLineContent } from './text-rows'
import { isoDateSchema } from '@/lib/invariants/zod'

export type PayInputResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: string; details?: Record<string, unknown> }

/** Most rows in one request: a month of daily rows for a team, with room. */
export const PAY_INPUTS_MAX_ROWS = 1000

/** The source a row carries when the sender names none. */
export const DEFAULT_PAY_INPUT_SOURCE = 'api'

/**
 * The request header an approval of an employee's pay-input report names its
 * claim in (./report-claim.ts). The trigger salary_pay_inputs_report_claim_held
 * lets the write through only while that claim is still the report's.
 */
export const PAY_INPUT_CLAIM_HEADER = 'x-accounted-pay-input-claim'

/**
 * Line types the calculation owns or prices by its own rules, which a pay
 * input may not carry:
 *   - the absence and premium types, derived wholesale on every calculation
 *     (calculated-line-items.ts): absence goes to the absence register,
 *     OB and overtime hours with times to the worked-hours register, and OB
 *     or overtime sent as hours on a pay type over 'overtime' or 'other';
 *   - monthly_salary: the base salary is the employee card's;
 *   - vacation and semesterersattning: vacation days are priced from the
 *     employee's rule (vacation-days-pay.ts), the ersättning derived;
 *   - net_deduction_benefit_payment: it names the förmån it pays for.
 */
const NOT_PAY_INPUT_TYPES: readonly string[] = [
  ...DERIVED_ABSENCE_TYPES,
  ...DERIVED_PREMIUM_TYPES,
  'monthly_salary',
  'vacation',
  'semesterersattning',
  'net_deduction_benefit_payment',
]

/** The line types a pay input may carry: a pay type built on one of these. */
export const PAY_INPUT_ITEM_TYPES: readonly SalaryLineItemType[] = PAY_TYPE_ITEM_TYPES.filter(
  (type) => !NOT_PAY_INPUT_TYPES.includes(type),
)

// ──────────────────────────────────────────────────────────────────
// Request contract (v1 now, MCP and the file import later).
// ──────────────────────────────────────────────────────────────────

export const PayInputSourceSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,39}$/, 'Lower-case letters, digits, dot, dash or underscore, at most 40 characters')
  .describe(
    'Who sends the rows, e.g. "planday" or "paxml": the rows of one source are kept apart from another\'s, and replace only touches its own. Default "api".',
  )

export const ApiPayInputRowSchema = z
  .object({
    employee_id: z.string().uuid().optional().describe('The employee, by id. Give this or employee_number.'),
    employee_number: z
      .string()
      .trim()
      .min(1)
      .max(30)
      .optional()
      .describe('The employee, by anställningsnummer, compared without regard to case. Give this or employee_id.'),
    pay_type_code: z
      .string()
      .trim()
      .min(1)
      .max(20)
      .describe('The company pay type (löneart) by code, whatever its case. Its line type decides tax, avgifter and AGI.'),
    date: isoDateSchema.describe('YYYY-MM-DD: the day the pay belongs to. The run whose avvikelseperiod holds it pays it.'),
    quantity: z
      .number()
      .finite()
      .refine((n) => n !== 0, 'quantity cannot be 0')
      .refine(atMostTwoDecimals, 'At most two decimals')
      .optional()
      .describe('Hours, days or pieces. Without amount the row is priced at quantity x unit_price, else x the pay type\'s default price.'),
    unit_price: z
      .number()
      .finite()
      .nonnegative()
      .refine(atMostTwoDecimals, 'At most two decimals')
      .optional()
      .describe('Price per unit in SEK. Default: the pay type\'s default price.'),
    amount: z
      .number()
      .finite()
      .refine(atMostTwoDecimals, 'At most two decimals')
      .optional()
      .describe('A fixed amount in SEK, used as sent; a deduction is negative.'),
    description: z.string().trim().min(1).max(200).optional().describe('Payslip text. Default: the pay type\'s name.'),
    dimensions: DimensionsBagSchema.optional().describe(
      'Cost centre or project as {sie_dim_no: code}, e.g. {"1": "100", "6": "P17"}, merged over the employee\'s default dimensions.',
    ),
    external_ref: z
      .string()
      .max(100)
      .optional()
      .describe('The sender\'s own id for the row. Only needed to send two rows of one day and pay type.'),
  })
  .refine((row) => (row.employee_id === undefined) !== (row.employee_number === undefined), {
    message: 'Give employee_id or employee_number, not both.',
    path: ['employee_id'],
  })
  .refine((row) => row.quantity !== undefined || row.amount !== undefined, {
    message: 'Give quantity, amount or both.',
    path: ['quantity'],
  })

export const PayInputWindowSchema = z
  .object({
    from: isoDateSchema.describe('YYYY-MM-DD. First day (inclusive).'),
    to: isoDateSchema.describe('YYYY-MM-DD. Last day (inclusive), not before from.'),
  })
  .refine((window) => window.from <= window.to, { message: 'from must be <= to', path: ['from'] })

export const ApiPayInputsUpsertSchema = z.object({
  source: PayInputSourceSchema.optional(),
  rows: z.array(ApiPayInputRowSchema).min(1).max(PAY_INPUTS_MAX_ROWS),
  replace: PayInputWindowSchema.optional().describe(
    'The date window the rows are the source\'s whole truth for: the source\'s other rows dated in it are deleted, for every employee. Every row must be dated in it.',
  ),
  carried_to_run_id: CarriedToRunIdSchema.optional(),
})

export type ApiPayInputRow = z.infer<typeof ApiPayInputRowSchema>
export type ApiPayInputsUpsert = z.infer<typeof ApiPayInputsUpsertSchema>

// ──────────────────────────────────────────────────────────────────
// Rows and resources.
// ──────────────────────────────────────────────────────────────────

export interface PayInputRow {
  id: string
  employee_id: string
  pay_type_id: string
  input_date: string
  quantity: number | string | null
  unit_price: number | string | null
  amount: number | string | null
  description: string | null
  dimensions: Record<string, string> | null
  source: string
  external_ref: string
  carried_to_run_id: string | null
  created_at: string
  updated_at: string
}

/** The pay type columns a pay input reads. */
export interface PayInputPayType {
  id: string
  code: string
  name: string
  item_type: string
  account_number: string | null
  default_unit_price: number | string | null
  is_active: boolean
}

/** A numeric column as PostgREST answers it, a number or a string, as a number; null when none. */
export function numberOrNull(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

/** A stored row as the API doors answer it. */
export function toPayInputResource(row: PayInputRow, payTypeCodes: ReadonlyMap<string, string>) {
  return {
    salary_pay_input_id: row.id,
    employee_id: row.employee_id,
    pay_type_id: row.pay_type_id,
    pay_type_code: payTypeCodes.get(row.pay_type_id) ?? null,
    date: row.input_date,
    quantity: numberOrNull(row.quantity),
    unit_price: numberOrNull(row.unit_price),
    amount: numberOrNull(row.amount),
    description: row.description,
    dimensions: row.dimensions ?? {},
    source: row.source,
    external_ref: row.external_ref === '' ? null : row.external_ref,
    carried_to_run_id: row.carried_to_run_id ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  }
}

/** A stored row as the API doors answer it (toPayInputResource). */
export const PayInputResourceSchema = z.object({
  salary_pay_input_id: z.string().uuid(),
  employee_id: z.string().uuid(),
  pay_type_id: z.string().uuid(),
  pay_type_code: z.string().nullable(),
  date: z.string(),
  quantity: z.number().nullable(),
  unit_price: z.number().nullable().describe('The price sent; null: the pay type\'s default price applies when the run is calculated.'),
  amount: z.number().nullable(),
  description: z.string().nullable(),
  dimensions: z.record(z.string(), z.string()),
  source: z.string(),
  external_ref: z.string().nullable(),
  carried_to_run_id: z.string().uuid().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
})

/** A would-be row as a dry run echoes it (PayInputPreview). */
export const PayInputPreviewSchema = z.object({
  employee_id: z.string().uuid(),
  pay_type_code: z.string(),
  date: z.string(),
  quantity: z.number().nullable(),
  unit_price: z.number().nullable(),
  amount: z.number().describe('What the payslip line will pay, priced now.'),
  description: z.string(),
  dimensions: z.record(z.string(), z.string()),
  source: z.string(),
  external_ref: z.string().nullable(),
  carried_to_run_id: z.string().uuid().nullable(),
})

// ──────────────────────────────────────────────────────────────────
// Pricing: the one rule, for the writer and the calculation.
// ──────────────────────────────────────────────────────────────────

export type PayInputPriceRefusal = 'pay_type_not_allowed' | 'price_missing' | 'amount_sign'

export const OWN_HOURLY_SALARY_INPUT_MESSAGE =
  'Lönearten är byggd på Timlön, och för en timavlönad räknar lönekörningen fram timlönen från de arbetade timmarna. ' +
  'Skicka timmarna som arbetade timmar i stället. Ersättning med ett annat timpris skickas på en löneart byggd på Övrigt.'

/**
 * What a payslip line made from the input pays: its amount as sent, else
 * quantity x (its unit_price, else the pay type's default price), a
 * deduction stored negative, as payslip-lines.ts prices a line naming a pay
 * type. Refused when the pay type's line type is not one a pay input may
 * carry, or is the employee's own base pay (Timlön for an hourly employee,
 * which Step 1 prices from the worked hours and never reads from a row),
 * when there is no price to multiply by, and when the amount has a sign the
 * line type cannot mean. Pure.
 */
export function pricePayInput(
  input: { quantity: number | null; unit_price: number | null; amount: number | null },
  payType: Pick<PayInputPayType, 'item_type' | 'default_unit_price'>,
  /** The employee's pay type (employees.salary_type): it decides whether a Timlön row is pay on top or the base. */
  salaryType: string,
):
  | { ok: true; itemType: SalaryLineItemType; quantity: number | null; unitPrice: number | null; amount: number }
  | { ok: false; reason: PayInputPriceRefusal; message: string } {
  const itemType = payType.item_type as SalaryLineItemType
  if (!PAY_INPUT_ITEM_TYPES.includes(itemType)) {
    return {
      ok: false,
      reason: 'pay_type_not_allowed',
      message: `Lönearten är byggd på radtypen ${itemType}, som lönekörningen räknar fram själv eller har en egen väg in. Använd en löneart på en annan radtyp.`,
    }
  }
  // monthly_salary is refused above, so this is Timlön on an hourly payslip,
  // which the calculation drops as the display of Step 1 (calculation-engine.ts).
  if (isBaseSalaryDisplayLine(itemType, [salaryType])) {
    return { ok: false, reason: 'pay_type_not_allowed', message: OWN_HOURLY_SALARY_INPUT_MESSAGE }
  }
  const unitPrice = input.unit_price ?? numberOrNull(payType.default_unit_price)
  let amount: number
  if (input.amount !== null) {
    amount = roundOre(input.amount)
  } else if (input.quantity !== null && unitPrice !== null) {
    const product = input.quantity * unitPrice
    amount = isDeductionLineType(itemType) ? -roundOre(Math.abs(product)) : roundOre(product)
  } else {
    return {
      ok: false,
      reason: 'price_missing',
      message: 'Raden har varken belopp eller à-pris, och lönearten har inget standardpris. Skicka amount eller unit_price.',
    }
  }
  const issue = validatePayslipLineContent({ item_type: itemType, amount, quantity: input.quantity, unit_price: unitPrice })
  if (issue) return { ok: false, reason: 'amount_sign', message: issue.message }
  return { ok: true, itemType, quantity: input.quantity, unitPrice, amount }
}

// ──────────────────────────────────────────────────────────────────
// Lookups.
// ──────────────────────────────────────────────────────────────────

/** Every pay type of the company (a short list: codes, not lines). */
export async function loadCompanyPayTypes(
  supabase: SupabaseClient,
  companyId: string,
): Promise<{ ok: true; payTypes: PayInputPayType[] } | { ok: false; error: unknown }> {
  try {
    const payTypes = await fetchAllRows<PayInputPayType>(({ from, to }) =>
      supabase
        .from('salary_pay_types')
        .select('id, code, name, item_type, account_number, default_unit_price, is_active')
        .eq('company_id', companyId)
        .order('id', { ascending: true })
        .range(from, to),
    )
    return { ok: true, payTypes }
  } catch (error) {
    return { ok: false, error }
  }
}

/** The employee columns a pay input reads: who, by which number, and the pay type that prices it. */
interface PayInputEmployee {
  id: string
  employee_number: string | null
  salary_type: string
}

/** Every employee of the company, inactive ones included: their id, number and pay type. */
async function loadCompanyEmployees(
  supabase: SupabaseClient,
  companyId: string,
): Promise<{ ok: true; employees: PayInputEmployee[] } | { ok: false; error: unknown }> {
  try {
    const employees = await fetchAllRows<PayInputEmployee>(({ from, to }) =>
      supabase
        .from('employees')
        .select('id, employee_number, salary_type')
        .eq('company_id', companyId)
        .order('id', { ascending: true })
        .range(from, to),
    )
    return { ok: true, employees }
  } catch (error) {
    return { ok: false, error }
  }
}

function internal(error: unknown): { ok: false; code: string; details: Record<string, unknown> } {
  const message = error instanceof Error ? error.message : ((error as { message?: string } | null)?.message ?? String(error))
  return { ok: false, code: 'INTERNAL_ERROR', details: { message } }
}

// ──────────────────────────────────────────────────────────────────
// Writing.
// ──────────────────────────────────────────────────────────────────

/** One refused row of a request, by its index. */
export interface PayInputRowProblem {
  index: number
  field: string
  reason:
    | 'employee_not_found'
    | 'pay_type_unknown'
    | 'pay_type_inactive'
    | PayInputPriceRefusal
    | 'duplicate_row'
    | 'outside_replace_window'
  message: string
}

/** A row once its employee, pay type and price are resolved. */
interface ResolvedRow {
  index: number
  employeeId: string
  payType: PayInputPayType
  date: string
  quantity: number | null
  unitPrice: number | null
  amount: number
  /** What is stored: the sent price, null when the pay type's default applies. */
  storedUnitPrice: number | null
  storedAmount: number | null
  description: string | null
  dimensions: Record<string, string>
  externalRef: string
}

/** The would-be row a dry run echoes. */
export interface PayInputPreview {
  employee_id: string
  pay_type_code: string
  date: string
  quantity: number | null
  unit_price: number | null
  amount: number
  description: string
  dimensions: Record<string, string>
  source: string
  external_ref: string | null
  carried_to_run_id: string | null
}

function naturalKey(row: { employeeId: string; date: string; payTypeId: string; externalRef: string }): string {
  return [row.employeeId, row.date, row.payTypeId, row.externalRef].join('|')
}

/**
 * Resolve every row against the company's employees and pay types and price
 * it, collecting every problem at once: an import shows all its bad rows, not
 * the first.
 */
function resolveRows(
  rows: readonly ApiPayInputRow[],
  employees: readonly PayInputEmployee[],
  payTypes: readonly PayInputPayType[],
  replace: { from: string; to: string } | undefined,
): { resolved: ResolvedRow[]; problems: PayInputRowProblem[] } {
  const employeeIds = new Set(employees.map((e) => e.id))
  const salaryTypeOf = new Map(employees.map((e) => [e.id, e.salary_type]))
  const byNumber = new Map<string, string>()
  for (const e of employees) if (e.employee_number) byNumber.set(employeeNumberKey(e.employee_number), e.id)
  const byCode = new Map(payTypes.map((p) => [p.code.toLowerCase(), p]))

  const resolved: ResolvedRow[] = []
  const problems: PayInputRowProblem[] = []
  const seen = new Set<string>()
  rows.forEach((row, index) => {
    const employeeId = row.employee_id
      ? employeeIds.has(row.employee_id)
        ? row.employee_id
        : null
      : (byNumber.get(employeeNumberKey(row.employee_number as string)) ?? null)
    if (!employeeId) {
      problems.push({
        index,
        field: row.employee_id ? 'employee_id' : 'employee_number',
        reason: 'employee_not_found',
        message: row.employee_id
          ? 'Ingen anställd i bolaget har det id:t.'
          : `Ingen anställd i bolaget har anställningsnummer ${row.employee_number}.`,
      })
    }
    const payType = byCode.get(row.pay_type_code.trim().toLowerCase())
    if (!payType) {
      problems.push({
        index,
        field: 'pay_type_code',
        reason: 'pay_type_unknown',
        message: `Bolaget har ingen löneart med koden ${row.pay_type_code}. Lägg upp den under Löneinställningar, Lönearter.`,
      })
    } else if (!payType.is_active) {
      problems.push({
        index,
        field: 'pay_type_code',
        reason: 'pay_type_inactive',
        message: `Lönearten ${payType.code} är avstängd.`,
      })
    }
    if (replace && (row.date < replace.from || row.date > replace.to)) {
      problems.push({
        index,
        field: 'date',
        reason: 'outside_replace_window',
        message: `Raden är daterad ${row.date}, utanför fönstret ${replace.from} till ${replace.to} som ersätts.`,
      })
    }
    if (!employeeId || !payType || !payType.is_active) return

    const price = pricePayInput(
      { quantity: row.quantity ?? null, unit_price: row.unit_price ?? null, amount: row.amount ?? null },
      payType,
      salaryTypeOf.get(employeeId) as string,
    )
    if (!price.ok) {
      problems.push({
        index,
        field: price.reason === 'pay_type_not_allowed' ? 'pay_type_code' : 'amount',
        reason: price.reason,
        message: price.message,
      })
      return
    }
    const externalRef = row.external_ref ?? ''
    const key = naturalKey({ employeeId, date: row.date, payTypeId: payType.id, externalRef })
    if (seen.has(key)) {
      problems.push({
        index,
        field: 'external_ref',
        reason: 'duplicate_row',
        message:
          'Samma anställd, dag och löneart finns redan i anropet. Lägg ihop raderna, eller skilj dem åt med external_ref.',
      })
      return
    }
    seen.add(key)
    resolved.push({
      index,
      employeeId,
      payType,
      date: row.date,
      quantity: price.quantity,
      unitPrice: price.unitPrice,
      amount: price.amount,
      storedUnitPrice: row.unit_price ?? null,
      storedAmount: row.amount === undefined ? null : roundOre(row.amount),
      description: row.description ?? null,
      dimensions: row.dimensions ?? {},
      externalRef,
    })
  })
  return { resolved, problems }
}

/** The source's rows in a window: the ones a replace may delete. */
async function loadWindowRows(
  supabase: SupabaseClient,
  companyId: string,
  args: { source: string; from: string; to: string; employeeId?: string },
): Promise<{ ok: true; rows: Array<{ id: string; employee_id: string; input_date: string; pay_type_id: string; external_ref: string }> } | { ok: false; error: unknown }> {
  try {
    const rows = await fetchAllRows<{ id: string; employee_id: string; input_date: string; pay_type_id: string; external_ref: string }>(
      ({ from, to }) => {
        let query = supabase
          .from('salary_pay_inputs')
          .select('id, employee_id, input_date, pay_type_id, external_ref')
          .eq('company_id', companyId)
          .eq('source', args.source)
          .gte('input_date', args.from)
          .lte('input_date', args.to)
        if (args.employeeId) query = query.eq('employee_id', args.employeeId)
        return query.order('id', { ascending: true }).range(from, to)
      },
    )
    return { ok: true, rows }
  } catch (error) {
    return { ok: false, error }
  }
}

/** A line made from a pay input, with the status of the run it is on. */
interface DerivedLine {
  source_pay_input_id: string
  salary_run_employee: { salary_run: { status: string } | null } | null
}

/**
 * Refuses removing an input a payslip line on a run past review names: that
 * line is what the run approved, paid or booked, and keeps its input (the
 * NO ACTION key from salary_line_items.source_pay_input_id), since the line
 * delete leaves it (onlyOpenRuns). The register locks refuse most such
 * removals already; this one is a corrected run's, whose correction reads the
 * row in its place while its own line still says what was paid. Judged
 * before any write, read in id slices (read-in-slices.ts), so a dry run
 * answers what the write would, and a replace writes none of its rows.
 */
async function inUseRefusal(
  supabase: SupabaseClient,
  companyId: string,
  ids: readonly string[],
): Promise<{ ok: false; code: string; details: Record<string, unknown> } | null> {
  const read = await readInSlices<DerivedLine>(ids, async (slice) => ({
    data: await fetchAllRows<DerivedLine>(
      ({ from, to }) =>
        supabase
          .from('salary_line_items')
          .select('source_pay_input_id, salary_run_employee:salary_run_employees(salary_run:salary_runs(status))')
          .eq('company_id', companyId)
          .in('source_pay_input_id', slice)
          .order('id', { ascending: true })
          .range(from, to) as unknown as PromiseLike<{ data: DerivedLine[] | null; error: { message: string } | null }>,
    ),
    error: null,
  }))
  if (read.error) return internal(read.error)
  const open: readonly string[] = PRE_APPROVAL_STATUSES
  const inUse = new Set(
    read.data
      .filter((line) => !open.includes(line.salary_run_employee?.salary_run?.status ?? ''))
      .map((line) => line.source_pay_input_id),
  )
  return inUse.size > 0 ? { ok: false, code: 'PAY_INPUT_IN_USE', details: { salary_pay_input_ids: Array.from(inUse) } } : null
}

/** The runs a statement over several employees may leave: those no one's rows reach. Null: no employee yet. */
function sparedByBoth(soFar: string[] | null, spared: string[]): string[] {
  return soFar === null ? spared : soFar.filter((id) => spared.includes(id))
}

/**
 * Remove rows the register no longer holds: first the lines draft runs
 * derived from them (the next calculation would drop them anyway, and the
 * NO ACTION key keeps an input a line still names), then the rows. A line
 * on a run past draft keeps its input: the database refuses (23503,
 * PAY_INPUT_IN_USE), which the checks before this (register-locks.ts,
 * inUseRefusal) rule out unless the run moved on in between. A draft named
 * in `reach` that is past draft stops it too: runMovedOn, with the rows
 * earlier statements had removed.
 */
async function deleteRows(
  supabase: SupabaseClient,
  companyId: string,
  ids: readonly string[],
  reach: InputReach,
): Promise<{ ok: true; deleted: number } | { ok: false; code: string; details: Record<string, unknown>; runMovedOn?: { deleted: number } }> {
  if (ids.length === 0) return { ok: true, deleted: 0 }
  let deleted = 0
  // A bounded IN list per statement.
  for (let offset = 0; offset < ids.length; offset += 200) {
    const chunk = ids.slice(offset, offset + 200)
    // A line on a run past review since the lock check stays (onlyOpenRuns),
    // and the key then refuses its input as above.
    const { error: lineError } = await onlyOpenRuns(
      supabase.from('salary_line_items').delete().eq('company_id', companyId).in('source_pay_input_id', chunk),
    )
    if (lineError) return internal(lineError)
    const { data, error } = await clearsOpenRuns(
      supabase
        .from('salary_pay_inputs')
        .delete()
        .eq('company_id', companyId)
        .in('id', chunk)
        .select('id'),
      reach,
    )
    if (error) {
      if (runNoLongerOpen(error)) return { ...internal(error), runMovedOn: { deleted } }
      // A run that went past draft between the lock check and this delete.
      if ((error as { code?: string }).code === '23503') {
        return { ok: false, code: 'PAY_INPUT_IN_USE', details: { salary_pay_input_ids: chunk } }
      }
      return internal(error)
    }
    deleted += (data ?? []).length
  }
  return { ok: true, deleted }
}

/**
 * Store the rows of one request: resolve and price every row, judge the
 * register locks per employee and key, then one upsert on the natural key
 * and, with replace, one delete of the source's other rows in the window.
 * A retry converges on the same register.
 */
export async function upsertPayInputs(
  supabase: SupabaseClient,
  args: {
    companyId: string
    request: ApiPayInputsUpsert
    /** Validate only: the would-be rows and how many a replace deletes, nothing written. */
    dryRun?: boolean
    /**
     * Dry run only: pay types the caller creates before it sends the write
     * (the pay-file import's new pay types), as they will be stored. Rows
     * naming them are priced and judged against the register locks as the
     * write will judge them.
     */
    newPayTypes?: ReadonlyArray<Omit<PayInputPayType, 'id'>>
    /**
     * Asked right before the write is sent (and before the calculations are
     * cleared): false stops it with PAY_INPUTS_WRITE_TOO_LATE. An approval's
     * window (./report-claim.ts approvalWriteWindow).
     */
    stillOnTime?: () => boolean
    /** The approval claim the write names (PAY_INPUT_CLAIM_HEADER); refused as PAY_INPUTS_CLAIM_LOST once it is gone. */
    reportClaim?: ReportClaim
    /** Set by the function itself (open-run.ts runNoLongerOpen): a draft that reads the days moved on, and the lock is asked once more. */
    askedAgain?: boolean
  },
): Promise<
  PayInputResult<{
    count: number
    deleted_count: number
    rows: Array<ReturnType<typeof toPayInputResource>> | PayInputPreview[]
  }>
> {
  const { companyId, request } = args
  const source = request.source ?? DEFAULT_PAY_INPUT_SOURCE
  if (request.rows.length > PAY_INPUTS_MAX_ROWS) {
    return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'rows', max_rows: PAY_INPUTS_MAX_ROWS } }
  }

  const [employeesLoad, payTypesLoad] = await Promise.all([
    loadCompanyEmployees(supabase, companyId),
    loadCompanyPayTypes(supabase, companyId),
  ])
  if (!employeesLoad.ok) return internal(employeesLoad.error)
  if (!payTypesLoad.ok) return internal(payTypesLoad.error)

  // A pay type still to be created has no stored row: an id no row carries
  // stands in for the one the database will give it.
  const payTypes =
    args.dryRun && args.newPayTypes
      ? [...payTypesLoad.payTypes, ...args.newPayTypes.map((payType) => ({ ...payType, id: crypto.randomUUID() }))]
      : payTypesLoad.payTypes
  const { resolved, problems } = resolveRows(request.rows, employeesLoad.employees, payTypes, request.replace)
  if (problems.length > 0) {
    return { ok: false, code: 'PAY_INPUT_ROWS_REFUSED', details: { rows: problems } }
  }

  // With replace: the source's rows in the window that this request does not send.
  let staleRows: Array<{ id: string; employee_id: string; input_date: string }> = []
  if (request.replace) {
    const window = await loadWindowRows(supabase, companyId, { source, ...request.replace })
    if (!window.ok) return internal(window.error)
    const sent = new Set(
      resolved.map((row) =>
        naturalKey({ employeeId: row.employeeId, date: row.date, payTypeId: row.payType.id, externalRef: row.externalRef }),
      ),
    )
    staleRows = window.rows.filter(
      (row) =>
        !sent.has(
          naturalKey({ employeeId: row.employee_id, date: row.input_date, payTypeId: row.pay_type_id, externalRef: row.external_ref }),
        ),
    )
  }

  // The locks, judged before the dry-run branch: a preview must report them.
  const snapshot = await loadRegisterRuns(supabase, companyId)
  if (!snapshot.ok) return snapshot
  const carriedTo = new Map<string, string | null>()
  const readerRunIds = new Map<string, Set<string>>()
  const drafts = new Set<string>()
  const groups = new Map<string, ResolvedRow[]>()
  for (const row of resolved) {
    const groupKey = [row.employeeId, row.payType.id, row.externalRef].join('|')
    const group = groups.get(groupKey) ?? []
    group.push(row)
    groups.set(groupKey, group)
  }
  for (const group of groups.values()) {
    const { employeeId, payType, externalRef } = group[0]
    const planned = await planRegisterUpsert(supabase, companyId, {
      kind: 'pay_input',
      employeeId,
      dates: group.map((row) => row.date),
      payInputKey: { payTypeId: payType.id, source, externalRef },
      carriedToRunId: request.carried_to_run_id,
      companyRuns: snapshot.snapshot,
    })
    if (!planned.ok) return { ...planned, details: { ...planned.details, employee_id: employeeId } }
    for (const row of group) {
      carriedTo.set(
        naturalKey({ employeeId, date: row.date, payTypeId: payType.id, externalRef }),
        planned.plan.carriedTo.get(row.date) ?? null,
      )
    }
    const readers = readerRunIds.get(employeeId) ?? new Set<string>()
    for (const id of planned.plan.carriedReaderRunIds) readers.add(id)
    for (const id of planned.plan.draftReaderRunIds) drafts.add(id)
    readerRunIds.set(employeeId, readers)
  }
  // The delete answers to the runs that read what it removes, not to those of the new rows.
  const staleDrafts = new Set<string>()
  const staleByEmployee = new Map<string, Array<{ id: string; input_date: string }>>()
  for (const row of staleRows) {
    const list = staleByEmployee.get(row.employee_id) ?? []
    list.push(row)
    staleByEmployee.set(row.employee_id, list)
  }
  for (const [employeeId, rows] of staleByEmployee) {
    const dates = rows.map((row) => row.input_date).sort()
    const checked = await checkRegisterRangeDelete(supabase, companyId, {
      kind: 'pay_input',
      employeeId,
      from: dates[0],
      to: dates[dates.length - 1],
      payInputSource: source,
    })
    if (!checked.ok) return { ...checked, details: { ...checked.details, employee_id: employeeId } }
    const readers = readerRunIds.get(employeeId) ?? new Set<string>()
    for (const id of checked.carriedReaderRunIds) readers.add(id)
    for (const id of checked.draftReaderRunIds) staleDrafts.add(id)
    readerRunIds.set(employeeId, readers)
  }
  const staleInUse = await inUseRefusal(
    supabase,
    companyId,
    staleRows.map((row) => row.id),
  )
  if (staleInUse) return staleInUse

  const carryOf = (row: ResolvedRow) =>
    carriedTo.get(naturalKey({ employeeId: row.employeeId, date: row.date, payTypeId: row.payType.id, externalRef: row.externalRef })) ??
    null

  if (args.dryRun) {
    return {
      ok: true,
      data: {
        count: resolved.length,
        deleted_count: staleRows.length,
        rows: resolved.map((row) => ({
          employee_id: row.employeeId,
          pay_type_code: row.payType.code,
          date: row.date,
          quantity: row.quantity,
          unit_price: row.unitPrice,
          amount: row.amount,
          description: row.description ?? row.payType.name,
          dimensions: row.dimensions,
          source,
          external_ref: row.externalRef === '' ? null : row.externalRef,
          carried_to_run_id: carryOf(row),
        })),
      },
    }
  }

  const tooLate = { ok: false as const, code: 'PAY_INPUTS_WRITE_TOO_LATE' }
  if (args.stillOnTime && !args.stillOnTime()) return tooLate

  // Clear the calculation of every draft run the write reaches, then write.
  const spans = new Map<string, { from: string; to: string }>()
  const widen = (employeeId: string, date: string) => {
    const span = spans.get(employeeId)
    if (!span) spans.set(employeeId, { from: date, to: date })
    else spans.set(employeeId, { from: date < span.from ? date : span.from, to: date > span.to ? date : span.to })
  }
  for (const row of resolved) widen(row.employeeId, row.date)
  for (const row of staleRows) widen(row.employee_id, row.input_date)
  // One statement writes every employee's rows: it leaves the runs none of them reaches.
  let spared: string[] | null = null
  for (const [employeeId, span] of spans) {
    const cleared = await invalidateRegisterReaders(supabase, companyId, {
      employeeId,
      payInputs: span,
      salaryRunIds: Array.from(readerRunIds.get(employeeId) ?? []),
    })
    if (!cleared.ok) return cleared
    spared = sparedByBoth(spared, cleared.spared)
  }
  const reach: InputReach = { spared: spared ?? [], drafts: Array.from(new Set([...drafts, ...staleDrafts])) }

  if (args.stillOnTime && !args.stillOnTime()) return tooLate
  const write = clearsOpenRuns(
    supabase
      .from('salary_pay_inputs')
      .upsert(
        resolved.map((row) => ({
          company_id: companyId,
          employee_id: row.employeeId,
          pay_type_id: row.payType.id,
          input_date: row.date,
          quantity: row.quantity,
          unit_price: row.storedUnitPrice,
          amount: row.storedAmount,
          description: row.description,
          dimensions: row.dimensions,
          source,
          external_ref: row.externalRef,
          carried_to_run_id: carryOf(row),
        })),
        { onConflict: 'employee_id,input_date,pay_type_id,source,external_ref' },
      )
      .select(
        'id, employee_id, pay_type_id, input_date, quantity, unit_price, amount, description, dimensions, source, external_ref, carried_to_run_id, created_at, updated_at',
      ),
    reach,
  )
  const { data, error } = await namingReportClaim(write, PAY_INPUT_CLAIM_HEADER, args.reportClaim)
  if (error) {
    if (runNoLongerOpen(error) && !args.askedAgain) return upsertPayInputs(supabase, { ...args, askedAgain: true })
    // salary_pay_inputs_report_claim_held: the approval's claim is no longer the report's.
    if ((error as { message?: string }).message?.includes('EMPLOYEE_PAY_INPUT_REPORT_CLAIM_LOST')) {
      return { ok: false, code: 'PAY_INPUTS_CLAIM_LOST' }
    }
    return internal(error)
  }

  const removed = await deleteRows(
    supabase,
    companyId,
    staleRows.map((row) => row.id),
    { ...reach, drafts: Array.from(staleDrafts) },
  )
  // The rows are written whatever the delete answered.
  for (const [employeeId, span] of spans) {
    await invalidateRunCalculationAgain(
      supabase,
      companyId,
      { employeeId, payInputs: span },
      { employeeId, salaryRunIds: Array.from(readerRunIds.get(employeeId) ?? []) },
    )
  }
  if (!removed.ok) {
    if (removed.runMovedOn && !args.askedAgain) {
      const again = await upsertPayInputs(supabase, { ...args, askedAgain: true })
      if (again.ok) again.data.deleted_count += removed.runMovedOn.deleted
      return again
    }
    return { ok: false, code: removed.code, details: removed.details }
  }

  const codes = new Map(payTypesLoad.payTypes.map((p) => [p.id, p.code]))
  const stored = (data ?? []) as unknown as PayInputRow[]
  return {
    ok: true,
    data: { count: stored.length, deleted_count: removed.deleted, rows: stored.map((row) => toPayInputResource(row, codes)) },
  }
}

/**
 * Delete the source's rows in a window, for one employee or all. Refused,
 * dry run included, when a run in review, approved, paid or booked reads any
 * of them.
 */
export async function deletePayInputs(
  supabase: SupabaseClient,
  args: {
    companyId: string
    source: string
    from: string
    to: string
    employeeId?: string
    dryRun?: boolean
    /** Set by the function itself (open-run.ts runNoLongerOpen): a draft that reads the days moved on, and the lock is asked once more. */
    askedAgain?: boolean
  },
): Promise<PayInputResult<{ deleted_count: number }>> {
  const window = await loadWindowRows(supabase, args.companyId, args)
  if (!window.ok) return internal(window.error)
  const byEmployee = new Map<string, string[]>()
  for (const row of window.rows) {
    const dates = byEmployee.get(row.employee_id) ?? []
    dates.push(row.input_date)
    byEmployee.set(row.employee_id, dates)
  }
  const readers = new Map<string, string[]>()
  const drafts = new Set<string>()
  for (const [employeeId, dates] of byEmployee) {
    dates.sort()
    const checked = await checkRegisterRangeDelete(supabase, args.companyId, {
      kind: 'pay_input',
      employeeId,
      from: dates[0],
      to: dates[dates.length - 1],
      payInputSource: args.source,
    })
    if (!checked.ok) return { ...checked, details: { ...checked.details, employee_id: employeeId } }
    readers.set(employeeId, checked.carriedReaderRunIds)
    for (const id of checked.draftReaderRunIds) drafts.add(id)
  }
  const inUse = await inUseRefusal(
    supabase,
    args.companyId,
    window.rows.map((row) => row.id),
  )
  if (inUse) return inUse
  if (args.dryRun) return { ok: true, data: { deleted_count: window.rows.length } }

  let spared: string[] | null = null
  for (const [employeeId, dates] of byEmployee) {
    const cleared = await invalidateRegisterReaders(supabase, args.companyId, {
      employeeId,
      payInputs: { from: dates[0], to: dates[dates.length - 1] },
      salaryRunIds: readers.get(employeeId) ?? [],
    })
    if (!cleared.ok) return cleared
    spared = sparedByBoth(spared, cleared.spared)
  }
  const removed = await deleteRows(
    supabase,
    args.companyId,
    window.rows.map((row) => row.id),
    { spared: spared ?? [], drafts: Array.from(drafts) },
  )
  // A delete that failed part-way can have removed rows.
  for (const [employeeId, dates] of byEmployee) {
    await invalidateRunCalculationAgain(
      supabase,
      args.companyId,
      { employeeId, payInputs: { from: dates[0], to: dates[dates.length - 1] } },
      { employeeId, salaryRunIds: readers.get(employeeId) ?? [] },
    )
  }
  if (!removed.ok) {
    if (removed.runMovedOn && !args.askedAgain) {
      const again = await deletePayInputs(supabase, { ...args, askedAgain: true })
      if (again.ok) again.data.deleted_count += removed.runMovedOn.deleted
      return again
    }
    return { ok: false, code: removed.code, details: removed.details }
  }
  return { ok: true, data: { deleted_count: removed.deleted } }
}

/**
 * One keyset page of the company's pay inputs: every employee's unless one is
 * named. Answers up to limit + 1 rows; the extra one says there is a next page.
 */
export async function listCompanyPayInputs(
  supabase: SupabaseClient,
  args: {
    companyId: string
    employeeId?: string
    source?: string
    from?: string
    to?: string
    page: { limit: number; cursor: string | null; updatedSince: string | null }
  },
): Promise<{ ok: true; data: PayInputRow[]; payTypeCodes: Map<string, string> } | { ok: false; cause: unknown }> {
  let query = supabase
    .from('salary_pay_inputs')
    .select(
      'id, employee_id, pay_type_id, input_date, quantity, unit_price, amount, description, dimensions, source, external_ref, carried_to_run_id, created_at, updated_at',
    )
    .eq('company_id', args.companyId)
    .limit(args.page.limit + 1)
  if (args.employeeId) query = query.eq('employee_id', args.employeeId)
  if (args.source) query = query.eq('source', args.source)
  if (args.from) query = query.gte('input_date', args.from)
  if (args.to) query = query.lte('input_date', args.to)

  const { data, error } = await applyListPage(query, { ...args.page, createdAscending: true })
  if (error) return { ok: false, cause: error }
  const payTypes = await loadCompanyPayTypes(supabase, args.companyId)
  if (!payTypes.ok) return { ok: false, cause: payTypes.error }
  return {
    ok: true,
    data: (data ?? []) as unknown as PayInputRow[],
    payTypeCodes: new Map(payTypes.payTypes.map((p) => [p.id, p.code])),
  }
}
