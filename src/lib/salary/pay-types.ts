/**
 * The company's own pay types (löneartsregister, migration 20261210222100).
 *
 * A pay type is a company-named preset over ONE payslip line type: its own
 * code (what a time or HR system sends), a name for the payslip, and
 * optionally an account and a default unit price. One implementation behind
 * the dashboard routes (/api/salary/pay-types), the v1 operations and the MCP
 * tools (lib/operations/salary-pay-types.ts), and the payslip line commands
 * (lib/salary/payslip-lines.ts), so every door applies the same rules:
 *
 *   - What a line does to the pay (tax, arbetsgivaravgifter, the AGI field,
 *     the vacation basis) follows its line type (line-item-roles.ts), never
 *     the pay type: a pay type has no flags of its own and changes no rule.
 *   - The code is unique in the company whatever its case (the DB's unique
 *     index on lower(code) is the arbiter) and never changes: it is the key
 *     another system sends. A new code is a new pay type.
 *   - The line type changes only while no payslip line names the pay type,
 *     so a line's type and its pay type never disagree.
 *   - The account, when set, is active in the company's chart and never one
 *     the run books itself (2710-2739, line-account-override.ts).
 *   - A pay type is switched off (is_active false), never deleted. A line
 *     names only an active pay type.
 *   - A payslip line made from a pay type copies its type, name, account and
 *     price when it is added: changing a pay type never changes an existing
 *     line or a posted verifikat.
 *   - A pay input is priced through its pay type at every calculation, so a
 *     change to the price, line type, name or account leaves every run before
 *     approval to be calculated again (updateSalaryPayType, the step every
 *     input write takes in invalidate-calculation.ts).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { z } from 'zod'
import type { CreateSalaryPayTypeSchema, UpdateSalaryPayTypeSchema } from '@/lib/api/schemas'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { roundOre } from '@/lib/money'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { invalidateRunCalculation, invalidateRunCalculationAgain } from '@/lib/salary/invalidate-calculation'
import { clearsOpenRuns } from '@/lib/salary/open-run'
import { escapeLikePattern } from '@/lib/supabase/like-pattern'
import { RUN_COMPUTED_TAX_ACCOUNT_MESSAGE, isRunComputedTaxAccount } from '@/lib/salary/line-account-override'
import { employeeReportableProblem } from '@/lib/salary/pay-type-item-types'
import type { SalaryLineItemType, SalaryPayType } from '@/types'

/** A stored pay type, as every door answers it (the shared type in @/types). */
export type SalaryPayTypeRow = SalaryPayType

/** A dry run's would-be row: nothing is stored yet, so there is no id. */
export type SalaryPayTypePreview = Omit<SalaryPayTypeRow, 'id' | 'created_at' | 'updated_at'> & { id: string | null }

export type CreateSalaryPayTypeInput = z.infer<typeof CreateSalaryPayTypeSchema>
export type UpdateSalaryPayTypeInput = z.infer<typeof UpdateSalaryPayTypeSchema>

type PayTypeContext = Pick<OperationContext, 'supabase' | 'companyId' | 'log'>
type Failure = Extract<OperationOutcome<never>, { ok: false }>

const COLUMNS =
  'id, company_id, code, name, item_type, account_number, default_unit_price, is_active, employee_reportable, created_at, updated_at'

export const PAY_TYPE_ACCOUNT_NOT_ACTIVE_MESSAGE =
  'Kontot finns inte som aktivt konto i kontoplanen. Aktivera det i kontoplanen först, eller lämna kontot tomt så bokförs raden på radtypens konto.'
const PAY_TYPE_ACCOUNT_NOT_ACTIVE_MESSAGE_EN =
  'The account is not an active account in the chart of accounts. Activate it in the chart first, or leave it empty so the line books on its line type\'s account.'
const RUN_COMPUTED_TAX_ACCOUNT_MESSAGE_EN =
  'Accounts 2710-2739 are booked by the salary run itself. Extra tax withholding is set on the employee (extra_tax_amount or extra_tax_percentage), so it reaches the AGI.'

function validationFailure(field: string, messageSv: string, messageEn: string): Failure {
  return { ok: false, code: 'VALIDATION_ERROR', details: { field, message: messageSv }, messageSv, messageEn }
}

/** Stored numeric columns come back as strings from some drivers: one shape for every door. */
function toRow(raw: Record<string, unknown>): SalaryPayTypeRow {
  const price = raw.default_unit_price
  return {
    ...(raw as unknown as SalaryPayTypeRow),
    default_unit_price: price === null || price === undefined ? null : Number(price),
  }
}

/**
 * Refuses a pay type opened to employees that they could not report on
 * (employeeReportableProblem), naming the field to correct.
 */
function reportableFailure(row: {
  employee_reportable: boolean
  item_type: string
  default_unit_price: number | null
}): Failure | null {
  if (!row.employee_reportable) return null
  const problem = employeeReportableProblem(row)
  if (problem === 'item_type') {
    return validationFailure(
      'employee_reportable',
      'Anställda kan bara rapportera lönearter byggda på radtypen Övrigt, som restid och mattillägg. Milersättning förs i körjournalen.',
      'Employees can only report pay types built on the line type Other, such as travel time and meal allowance. Mileage goes in the mileage log.',
    )
  }
  if (problem === 'default_unit_price') {
    return validationFailure(
      'default_unit_price',
      'Ange ett à-pris över noll: den anställda rapporterar ett antal, och lönekörningen räknar det gånger à-priset.',
      'Enter a unit price above zero: the employee reports a quantity, and the salary run multiplies it by the unit price.',
    )
  }
  return null
}

/** The price as stored: whole öre, or none. */
function normalizePrice(price: number | null | undefined): number | null {
  return price === null || price === undefined ? null : roundOre(price)
}

/**
 * An account a pay type may book on: none, or an active account in the
 * company's chart that the run does not book itself. Throws on a database
 * error, which the doors answer as a 500.
 */
async function accountFailure(ctx: PayTypeContext, accountNumber: string | null | undefined): Promise<Failure | null> {
  if (accountNumber === null || accountNumber === undefined) return null
  if (isRunComputedTaxAccount(accountNumber)) {
    return validationFailure('account_number', RUN_COMPUTED_TAX_ACCOUNT_MESSAGE, RUN_COMPUTED_TAX_ACCOUNT_MESSAGE_EN)
  }
  const { data, error } = await ctx.supabase
    .from('chart_of_accounts')
    .select('is_active')
    .eq('company_id', ctx.companyId)
    .eq('account_number', accountNumber)
    .maybeSingle()
  if (error) throw error
  if (!data || (data as { is_active: boolean }).is_active !== true) {
    return validationFailure('account_number', PAY_TYPE_ACCOUNT_NOT_ACTIVE_MESSAGE, PAY_TYPE_ACCOUNT_NOT_ACTIVE_MESSAGE_EN)
  }
  return null
}

/** The company's pay type with this code, whatever its case; null when there is none. */
async function findByCode(
  supabase: SupabaseClient,
  companyId: string,
  code: string,
): Promise<{ row: SalaryPayTypeRow | null; error: unknown }> {
  const { data, error } = await supabase
    .from('salary_pay_types')
    .select(COLUMNS)
    .eq('company_id', companyId)
    .ilike('code', escapeLikePattern(code))
    .maybeSingle()
  if (error) return { row: null, error }
  return { row: data ? toRow(data as Record<string, unknown>) : null, error: null }
}

async function findById(
  supabase: SupabaseClient,
  companyId: string,
  id: string,
): Promise<{ row: SalaryPayTypeRow | null; error: unknown }> {
  const { data, error } = await supabase
    .from('salary_pay_types')
    .select(COLUMNS)
    .eq('company_id', companyId)
    .eq('id', id)
    .maybeSingle()
  if (error) return { row: null, error }
  return { row: data ? toRow(data as Record<string, unknown>) : null, error: null }
}

/** The company's pay types by code. Active ones only unless includeInactive. */
export async function listSalaryPayTypes(
  ctx: PayTypeContext,
  options: { includeInactive?: boolean } = {},
): Promise<OperationOutcome<{ pay_types: SalaryPayTypeRow[] }>> {
  try {
    const rows = await fetchAllRows<Record<string, unknown>>(({ from, to }) => {
      let query = ctx.supabase
        .from('salary_pay_types')
        .select(COLUMNS)
        .eq('company_id', ctx.companyId)
      if (!options.includeInactive) query = query.eq('is_active', true)
      return query.order('code', { ascending: true }).order('id', { ascending: true }).range(from, to)
    })
    return { ok: true, data: { pay_types: rows.map(toRow) } }
  } catch (error) {
    ctx.log.error('salary_pay_types list failed', error)
    return { ok: false, code: 'INTERNAL_ERROR', error }
  }
}

/** Create a pay type. The dry run answers the row it would insert (id null). */
export async function createSalaryPayType(
  ctx: PayTypeContext,
  input: CreateSalaryPayTypeInput,
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<{ pay_type: SalaryPayTypeRow }>> {
  const code = input.code.trim()
  const accountNumber = input.account_number ?? null
  const refusal = await accountFailure(ctx, accountNumber)
  if (refusal) return refusal

  const taken = await findByCode(ctx.supabase, ctx.companyId, code)
  if (taken.error) return { ok: false, code: 'INTERNAL_ERROR', error: taken.error }
  if (taken.row) {
    return { ok: false, code: 'PAY_TYPE_CODE_TAKEN', details: { code, pay_type_id: taken.row.id } }
  }

  const name = input.name.trim()
  const item_type = input.item_type as SalaryLineItemType
  const default_unit_price = normalizePrice(input.default_unit_price)
  const is_active = input.is_active ?? true
  const employee_reportable = input.employee_reportable ?? false
  const notReportable = reportableFailure({ employee_reportable, item_type, default_unit_price })
  if (notReportable) return notReportable
  if (options.dryRun) {
    const preview: SalaryPayTypePreview = {
      id: null,
      company_id: ctx.companyId,
      code,
      name,
      item_type,
      account_number: accountNumber,
      default_unit_price,
      is_active,
      employee_reportable,
    }
    return { ok: true, dryRun: true, preview: { pay_type: preview } }
  }

  // An object literal, so the schema guard checks the columns it writes.
  const { data, error } = await ctx.supabase
    .from('salary_pay_types')
    .insert({
      company_id: ctx.companyId,
      code,
      name,
      item_type,
      account_number: accountNumber,
      default_unit_price,
      is_active,
      employee_reportable,
    })
    .select(COLUMNS)
    .single()
  if (error) {
    // A concurrent create of the same code: the unique index decided.
    if ((error as { code?: string }).code === '23505') {
      return { ok: false, code: 'PAY_TYPE_CODE_TAKEN', details: { code } }
    }
    ctx.log.error('salary_pay_types insert failed', error)
    return { ok: false, code: 'INTERNAL_ERROR', error }
  }
  return { ok: true, created: true, data: { pay_type: toRow(data as Record<string, unknown>) } }
}

/** Whether any payslip line names the pay type. */
async function payTypeInUse(ctx: PayTypeContext, payTypeId: string): Promise<{ used: boolean; error: unknown }> {
  const { data, error } = await ctx.supabase
    .from('salary_line_items')
    .select('id')
    .eq('company_id', ctx.companyId)
    .eq('pay_type_id', payTypeId)
    .limit(1)
  if (error) return { used: false, error }
  return { used: (data ?? []).length > 0, error: null }
}

/**
 * Change a pay type's name, account, default price, active switch, or its
 * line type while no line uses it. The code never changes. The dry run
 * answers the merged row.
 */
/** The pay type fields a payslip line priced from a pay input takes (run-calculation.ts, 8d4). */
const FIGURE_FIELDS = ['name', 'item_type', 'account_number', 'default_unit_price'] as const

export async function updateSalaryPayType(
  ctx: PayTypeContext,
  payTypeId: string,
  patch: UpdateSalaryPayTypeInput,
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<{ pay_type: SalaryPayTypeRow }>> {
  const existing = await findById(ctx.supabase, ctx.companyId, payTypeId)
  if (existing.error) return { ok: false, code: 'INTERNAL_ERROR', error: existing.error }
  if (!existing.row) return { ok: false, code: 'PAY_TYPE_NOT_FOUND', details: { pay_type_id: payTypeId } }

  const updates: Partial<SalaryPayTypeRow> = {}
  if (patch.name !== undefined) updates.name = patch.name.trim()
  if (patch.is_active !== undefined) updates.is_active = patch.is_active
  if (patch.employee_reportable !== undefined) updates.employee_reportable = patch.employee_reportable
  if (patch.default_unit_price !== undefined) updates.default_unit_price = normalizePrice(patch.default_unit_price)
  if (patch.account_number !== undefined) {
    const refusal = await accountFailure(ctx, patch.account_number)
    if (refusal) return refusal
    updates.account_number = patch.account_number
  }
  if (patch.item_type !== undefined && patch.item_type !== existing.row.item_type) {
    const usage = await payTypeInUse(ctx, payTypeId)
    if (usage.error) return { ok: false, code: 'INTERNAL_ERROR', error: usage.error }
    if (usage.used) {
      return { ok: false, code: 'PAY_TYPE_IN_USE', details: { pay_type_id: payTypeId, item_type: existing.row.item_type } }
    }
    updates.item_type = patch.item_type as SalaryLineItemType
  }
  const notReportable = reportableFailure({ ...existing.row, ...updates })
  if (notReportable) return notReportable

  if (options.dryRun) {
    return { ok: true, dryRun: true, preview: { pay_type: { ...existing.row, ...updates } } }
  }
  if (Object.keys(updates).length === 0) {
    return { ok: true, data: { pay_type: existing.row } }
  }

  // The calculation prices a pay input through its pay type and copies the
  // line type, the name and the account into the payslip line
  // (run-calculation.ts, 8d4), so a run calculated before such a change would
  // read as current with the old figures. Every run before approval is
  // cleared, before the write and again after it, as for a shift premium
  // rule. Switching a pay type off changes no figure: the calculation still
  // prices the inputs that name it, and only a new input is refused.
  // Compared with the stored row: a form sends every field, and a save that
  // changes nothing must not send every run back for a new calculation.
  const stored = existing.row
  const changesFigures = FIGURE_FIELDS.some((field) => field in updates && updates[field] !== stored[field])
  if (changesFigures) {
    const invalidated = await invalidateRunCalculation(ctx.supabase, ctx.companyId, { everyRun: true })
    if (invalidated) return invalidated
  }

  const write = ctx.supabase
    .from('salary_pay_types')
    .update(updates)
    .eq('id', payTypeId)
    .eq('company_id', ctx.companyId)
    .select(COLUMNS)
    .maybeSingle()
  const { data, error } = await (changesFigures ? clearsOpenRuns(write) : write)
  if (error) {
    ctx.log.error('salary_pay_types update failed', error)
    return { ok: false, code: 'INTERNAL_ERROR', error }
  }
  if (!data) return { ok: false, code: 'PAY_TYPE_NOT_FOUND', details: { pay_type_id: payTypeId } }
  if (changesFigures) await invalidateRunCalculationAgain(ctx.supabase, ctx.companyId, { everyRun: true })
  return { ok: true, data: { pay_type: toRow(data as Record<string, unknown>) } }
}

// ---------------------------------------------------------------------------
// Payslip lines that name a pay type
// ---------------------------------------------------------------------------

/** How a payslip line names a pay type: by id (the app) or by code (another system). */
export interface PayTypeReference {
  pay_type_id?: string
  pay_type_code?: string
}

/** The fields of a line a pay type gives or defaults. */
export interface PayTypeLineFields {
  item_type?: string
  description?: string
  account_number?: string | null
  unit_price?: number
}

export type PayTypeLineResult<T> = { ok: true; data: T } | { ok: false; code: string; details?: Record<string, unknown> }

/**
 * The active pay type a payslip line names, or null when it names none.
 * Unknown answers PAY_TYPE_UNKNOWN, switched off PAY_TYPE_INACTIVE, both
 * 400: the line's input is wrong, not a missing resource of the request.
 */
export async function resolvePayTypeReference(
  supabase: SupabaseClient,
  companyId: string,
  ref: PayTypeReference,
): Promise<PayTypeLineResult<SalaryPayTypeRow | null>> {
  const byId = ref.pay_type_id
  const byCode = ref.pay_type_code?.trim()
  if (!byId && !byCode) return { ok: true, data: null }
  if (byId && byCode) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      details: { field: 'pay_type_code', message: 'Ange antingen pay_type_id eller pay_type_code, inte båda.' },
    }
  }
  const found = byId ? await findById(supabase, companyId, byId) : await findByCode(supabase, companyId, byCode as string)
  if (found.error) {
    return { ok: false, code: 'INTERNAL_ERROR', details: { message: (found.error as { message?: string }).message } }
  }
  if (!found.row) {
    return { ok: false, code: 'PAY_TYPE_UNKNOWN', details: byId ? { pay_type_id: byId } : { pay_type_code: byCode } }
  }
  if (!found.row.is_active) {
    return { ok: false, code: 'PAY_TYPE_INACTIVE', details: { pay_type_id: found.row.id, pay_type_code: found.row.code } }
  }
  return { ok: true, data: found.row }
}

/**
 * The line as the pay type completes it: the pay type's line type (a line
 * that also names a type must name the same one), and its name, account and
 * price wherever the line gives none. A line's own description, account and
 * price always win. Pure.
 */
export function applyPayTypeToLine<T extends PayTypeLineFields>(
  line: T,
  payType: SalaryPayTypeRow,
): PayTypeLineResult<T & { item_type: SalaryLineItemType; description: string; pay_type_id: string }> {
  if (line.item_type !== undefined && line.item_type !== payType.item_type) {
    return {
      ok: false,
      code: 'PAY_TYPE_ITEM_TYPE_MISMATCH',
      details: { pay_type_code: payType.code, pay_type_item_type: payType.item_type, item_type: line.item_type },
    }
  }
  const completed = {
    ...line,
    item_type: payType.item_type,
    description: line.description ?? payType.name,
    ...(line.account_number === undefined && payType.account_number !== null
      ? { account_number: payType.account_number }
      : {}),
    ...(line.unit_price === undefined && payType.default_unit_price !== null
      ? { unit_price: payType.default_unit_price }
      : {}),
    pay_type_id: payType.id,
  }
  return {
    ok: true,
    data: completed as T & { item_type: SalaryLineItemType; description: string; pay_type_id: string },
  }
}
