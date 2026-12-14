/**
 * Bringing a pay file into the company's registers: the preview the import
 * dialog shows, and the commit. Both read the file the same way and build the
 * same plan (plan.ts) from the company's employees, pay types, saved code
 * mappings and premium rules.
 *
 * The preview asks every register's own dry run, so a lock a salary run
 * holds on the file's dates is said before anything is written. The commit
 * then, in order:
 *
 *   1. asks the dry runs again (worked days, absence, the new pay types, and
 *      the pay inputs, those on a new pay type priced on it as it will be
 *      created); a refusal stops it before anything is written, the choices
 *      in step 2 included: a pay type is never deleted;
 *   2. keeps the person's choices: new pay types, the code mappings for the
 *      sender, the employee numbers the file taught;
 *   3. writes the pay inputs (the sender's whole truth for the file's dates:
 *      its other rows in the window go), the worked days and the absence.
 *
 * The three registers are written by their own services, one after the
 * other. A refusal in step 3 after an earlier write is answered as
 * PAY_IMPORT_PARTLY_WRITTEN, naming what was written: the file can be read
 * in again, since every write converges.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { roundOre } from '@/lib/money'
import type { OperationContext } from '@/lib/operations/types'
import { upsertAbsenceRange } from '../absence'
import type { PayTypeItemType } from '../pay-type-item-types'
import { createSalaryPayType, type SalaryPayTypePreview } from '../pay-types'
import {
  deletePayInputs,
  loadCompanyPayTypes,
  upsertPayInputs,
  PAY_INPUTS_MAX_ROWS,
  type PayInputPreview,
} from '../pay-inputs'
import { upsertWorkedDays, WORKED_DAYS_RANGE_MAX_DAYS } from '../worked-days'
import { codeKey } from './codes'
import {
  planPayImport,
  type CodeDecision,
  type CodeResolution,
  type EmployeeDecision,
  type PayImportPlan,
  type PlanEmployee,
} from './plan'
import { payFileSource, readPayFile } from './read-file'
import type { ParsedPayFile } from './types'

export interface PayImportDecisions {
  codes?: Record<string, CodeDecision>
  employees?: Record<string, EmployeeDecision>
}

type Failure = { ok: false; code: string; details?: Record<string, unknown> }

export interface PayImportPreview {
  file: { format: ParsedPayFile['format']; version: string | null; program: string | null; transactions: number }
  plan: PayImportPlan
  /** The registers' answer to the plan, when nothing blocks it: a lock a run holds, a price missing. */
  refusal: Failure | null
  /** What each employee's pay inputs come to, priced as the run will price them. */
  amounts: Record<string, number>
}

export interface PayImportResult {
  source: string
  window: { from: string; to: string } | null
  pay_inputs: number
  pay_inputs_deleted: number
  worked_days: number
  absence_days: number
  pay_types_created: number
}

type Context = Pick<OperationContext, 'supabase' | 'companyId' | 'log'>

/**
 * Most register calls one file may take: an absence range, a chunk of an
 * employee's worked days or a new pay type is one call, checked one after
 * the other, in the preview and again in the commit. A month for a large
 * staff takes a few dozen; a file that splits its absence into thousands of
 * separate days is refused, not walked.
 */
export const PAY_IMPORT_MAX_REGISTER_CALLS = 500

async function loadPlanInput(
  supabase: SupabaseClient,
  companyId: string,
  file: ParsedPayFile,
  decisions: PayImportDecisions | undefined,
): Promise<{ ok: true; plan: PayImportPlan } | Failure> {
  const source = payFileSource(file)
  const [employees, payTypes, maps, rules] = await Promise.all([
    supabase
      .from('employees')
      .select('id, first_name, last_name, employee_number, salary_type, hours_per_week, workdays_per_week')
      .eq('company_id', companyId),
    loadCompanyPayTypes(supabase, companyId),
    supabase.from('salary_pay_code_maps').select('external_code, pay_type_id').eq('company_id', companyId).eq('source', source),
    supabase.from('shift_premium_rules').select('item_type').eq('company_id', companyId).eq('is_active', true),
  ])
  if (employees.error) return { ok: false, code: 'INTERNAL_ERROR', details: { message: employees.error.message } }
  if (!payTypes.ok) return { ok: false, code: 'INTERNAL_ERROR' }
  if (maps.error) return { ok: false, code: 'INTERNAL_ERROR', details: { message: maps.error.message } }
  if (rules.error) return { ok: false, code: 'INTERNAL_ERROR', details: { message: rules.error.message } }

  const ruleTypes = (rules.data ?? []).map((r) => String((r as { item_type: string }).item_type))
  const planEmployees: PlanEmployee[] = (employees.data ?? []).map((e) => {
    const row = e as {
      id: string
      first_name: string | null
      last_name: string | null
      employee_number: string | null
      salary_type: string
      hours_per_week: number | null
      workdays_per_week: number | null
    }
    return {
      id: row.id,
      name: [row.first_name, row.last_name].filter(Boolean).join(' '),
      employee_number: row.employee_number,
      salary_type: row.salary_type,
      hours_per_week: row.hours_per_week,
      workdays_per_week: row.workdays_per_week,
    }
  })
  const plan = planPayImport({
    file,
    source,
    employees: planEmployees,
    payTypes: payTypes.payTypes,
    savedMappings: new Map(
      (maps.data ?? []).map((m) => {
        const row = m as { external_code: string; pay_type_id: string | null }
        return [codeKey(row.external_code), row.pay_type_id]
      }),
    ),
    premiumRules: {
      ob: ruleTypes.some((t) => t.startsWith('ob_')),
      overtime: ruleTypes.some((t) => t.startsWith('overtime')),
    },
    decisions,
  })
  if (plan.pay_inputs.length > PAY_INPUTS_MAX_ROWS) {
    return { ok: false, code: 'PAY_IMPORT_TOO_MANY_ROWS', details: { rows: plan.pay_inputs.length, max_rows: PAY_INPUTS_MAX_ROWS } }
  }
  const registerCalls =
    plan.absence.length +
    plan.worked.reduce((n, e) => n + Math.ceil(e.days.length / WORKED_DAYS_RANGE_MAX_DAYS), 0) +
    plan.codes.filter((code) => code.resolution?.kind === 'create').length
  if (registerCalls > PAY_IMPORT_MAX_REGISTER_CALLS) {
    return {
      ok: false,
      code: 'PAY_IMPORT_TOO_MANY_ROWS',
      details: { register_calls: registerCalls, max_register_calls: PAY_IMPORT_MAX_REGISTER_CALLS },
    }
  }
  return { ok: true, plan }
}

function readFile(text: string): { ok: true; file: ParsedPayFile } | Failure {
  const read = readPayFile(text)
  if (!read.ok) return { ok: false, code: 'PAY_IMPORT_FILE_UNREADABLE', details: { reason: read.reason } }
  if (read.file.transactions.length === 0) {
    return { ok: false, code: 'PAY_IMPORT_FILE_UNREADABLE', details: { reason: 'no_rows', problems: read.file.problems.slice(0, 20) } }
  }
  return read
}

/** Worked days in chunks the register takes in one call. */
function chunks<T>(list: readonly T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size))
  return out
}

/** The pay type a code's choice creates: the commit's create and the dry run's ask the same. */
function newPayTypeInput(r: Extract<CodeResolution, { kind: 'create' }>) {
  return { code: r.code, name: r.name, item_type: r.item_type as PayTypeItemType, default_unit_price: r.default_unit_price ?? null }
}

/**
 * The plan's writes asked as dry runs. The new pay types are asked one after
 * the other, as the commit creates them, and the pay inputs on them are
 * priced on each as it will be stored.
 */
async function dryRun(ctx: Context, plan: PayImportPlan): Promise<{ refusal: Failure | null; amounts: Record<string, number> }> {
  const { supabase, companyId } = ctx
  for (const employee of plan.worked) {
    for (const days of chunks(employee.days, WORKED_DAYS_RANGE_MAX_DAYS)) {
      const result = await upsertWorkedDays(supabase, { companyId, employeeId: employee.employee_id, days, dryRun: true })
      if (!result.ok) return { refusal: { ...result, details: { ...result.details, employee_id: employee.employee_id } }, amounts: {} }
    }
  }
  for (const group of plan.absence) {
    const result = await upsertAbsenceRange(supabase, {
      companyId,
      employeeId: group.employee_id,
      from: group.from,
      to: group.to,
      absenceType: group.absence_type,
      hoursPerDay: group.hours_per_day ?? undefined,
      includeWeekends: group.include_weekends,
      dryRun: true,
    })
    if (!result.ok) return { refusal: { ...result, details: { ...result.details, employee_id: group.employee_id } }, amounts: {} }
  }
  const newPayTypes: SalaryPayTypePreview[] = []
  for (const code of plan.codes) {
    const r = code.resolution
    if (r?.kind !== 'create') continue
    // An earlier choice in the file creates the code first: the commit's create of this one is refused.
    if (newPayTypes.some((payType) => codeKey(payType.code) === codeKey(r.code))) {
      return { refusal: { ok: false, code: 'PAY_TYPE_CODE_TAKEN', details: { code: r.code, pay_type_code: r.code } }, amounts: {} }
    }
    const checked = await createSalaryPayType(ctx, newPayTypeInput(r), { dryRun: true })
    if (!checked.ok) return { refusal: { ok: false, code: checked.code, details: { ...checked.details, pay_type_code: r.code } }, amounts: {} }
    if (checked.dryRun) newPayTypes.push(checked.preview.pay_type as SalaryPayTypePreview)
  }
  const amounts: Record<string, number> = {}
  if (plan.pay_inputs.length > 0 && plan.window) {
    const result = await upsertPayInputs(supabase, {
      companyId,
      request: { source: plan.source, rows: plan.pay_inputs, replace: plan.window },
      dryRun: true,
      newPayTypes,
    })
    if (!result.ok) return { refusal: result, amounts: {} }
    for (const row of result.data.rows as PayInputPreview[]) {
      amounts[row.employee_id] = roundOre((amounts[row.employee_id] ?? 0) + row.amount)
    }
  } else if (plan.window) {
    // No pay input: every row of the sender's in the window goes. Asked as the delete.
    const result = await deletePayInputs(supabase, {
      companyId,
      source: plan.source,
      from: plan.window.from,
      to: plan.window.to,
      dryRun: true,
    })
    if (!result.ok) return { refusal: result, amounts: {} }
  }
  return { refusal: null, amounts }
}

export async function previewPayImport(
  ctx: Context,
  args: { text: string; decisions?: PayImportDecisions },
): Promise<{ ok: true; data: PayImportPreview } | Failure> {
  const read = readFile(args.text)
  if (!read.ok) return read
  const loaded = await loadPlanInput(ctx.supabase, ctx.companyId, read.file, args.decisions)
  if (!loaded.ok) return loaded
  const { plan } = loaded
  const checked = plan.blocking.length === 0 ? await dryRun(ctx, plan) : { refusal: null, amounts: {} }
  return {
    ok: true,
    data: {
      file: {
        format: read.file.format,
        version: read.file.version,
        program: read.file.program,
        transactions: read.file.transactions.length,
      },
      plan,
      refusal: checked.refusal,
      amounts: checked.amounts,
    },
  }
}

export async function commitPayImport(
  ctx: Context,
  args: { text: string; decisions?: PayImportDecisions },
): Promise<{ ok: true; data: PayImportResult } | Failure> {
  const { supabase, companyId } = ctx
  const read = readFile(args.text)
  if (!read.ok) return read
  const loaded = await loadPlanInput(supabase, companyId, read.file, args.decisions)
  if (!loaded.ok) return loaded
  const { plan } = loaded
  if (plan.blocking.length > 0) {
    return { ok: false, code: 'PAY_IMPORT_NEEDS_CHOICES', details: { blocking: plan.blocking } }
  }

  // 1. Every register's own checks, before anything is written.
  const checked = await dryRun(ctx, plan)
  if (checked.refusal) return checked.refusal

  // 2. The person's choices.
  let created = 0
  const createdIds = new Map<string, string>()
  for (const code of plan.codes) {
    const r = code.resolution
    if (r?.kind !== 'create') continue
    const outcome = await createSalaryPayType(ctx, newPayTypeInput(r))
    if (!outcome.ok) return { ok: false, code: outcome.code, details: { ...outcome.details, pay_type_code: r.code } }
    if (outcome.dryRun) continue
    createdIds.set(code.key, outcome.data.pay_type.id)
    created += 1
  }
  const mapped = await saveMappings(supabase, companyId, plan, createdIds)
  if (mapped) return mapped
  for (const person of plan.people) {
    if (!person.save_number || !person.employee_id) continue
    const { error } = await supabase
      .from('employees')
      .update({ employee_number: person.number })
      .eq('id', person.employee_id)
      .eq('company_id', companyId)
      .is('employee_number', null)
    // Another employee holding the number is not the import's to settle: the rows are matched by the choice already.
    if (error && error.code !== '23505') return { ok: false, code: 'INTERNAL_ERROR', details: { message: error.message } }
  }

  // 3. The registers.
  const result: PayImportResult = {
    source: plan.source,
    window: plan.window,
    pay_inputs: 0,
    pay_inputs_deleted: 0,
    worked_days: 0,
    absence_days: 0,
    pay_types_created: created,
  }
  const partly = (failure: Failure): Failure => {
    const wrote = result.pay_inputs + result.pay_inputs_deleted + result.worked_days + result.absence_days > 0
    // A database failure's own text stays in the log, never in the answer.
    const causeDetails = failure.code === 'INTERNAL_ERROR' ? {} : failure.details
    return wrote ? { ok: false, code: 'PAY_IMPORT_PARTLY_WRITTEN', details: { written: result, cause: failure.code, ...causeDetails } } : failure
  }

  if (plan.window) {
    if (plan.pay_inputs.length > 0) {
      const written = await upsertPayInputs(supabase, {
        companyId,
        request: { source: plan.source, rows: plan.pay_inputs, replace: plan.window },
      })
      if (!written.ok) return partly(written)
      result.pay_inputs = written.data.count
      result.pay_inputs_deleted = written.data.deleted_count
    } else {
      // Nothing of the sender's is left in the window: its earlier rows there go.
      const removed = await deletePayInputs(supabase, { companyId, source: plan.source, from: plan.window.from, to: plan.window.to })
      if (!removed.ok) return partly(removed)
      result.pay_inputs_deleted = removed.data.deleted_count
    }
  }
  for (const employee of plan.worked) {
    for (const days of chunks(employee.days, WORKED_DAYS_RANGE_MAX_DAYS)) {
      const written = await upsertWorkedDays(supabase, { companyId, employeeId: employee.employee_id, days })
      if (!written.ok) return partly({ ...written, details: { ...written.details, employee_id: employee.employee_id } })
      result.worked_days += written.data.count
    }
  }
  for (const group of plan.absence) {
    const written = await upsertAbsenceRange(supabase, {
      companyId,
      employeeId: group.employee_id,
      from: group.from,
      to: group.to,
      absenceType: group.absence_type,
      hoursPerDay: group.hours_per_day ?? undefined,
      includeWeekends: group.include_weekends,
    })
    if (!written.ok) return partly({ ...written, details: { ...written.details, employee_id: group.employee_id } })
    result.absence_days += written.data.count
  }
  return { ok: true, data: result }
}

/**
 * The person's choices for the sender's codes, kept for its next file: one
 * row per code, updated in place when the code was mapped before. A code
 * that matched a pay type of its own code, or a saved mapping, needs no row.
 */
async function saveMappings(
  supabase: SupabaseClient,
  companyId: string,
  plan: PayImportPlan,
  createdIds: ReadonlyMap<string, string>,
): Promise<Failure | null> {
  const choices = plan.codes.flatMap((code) => {
    const r = code.resolution
    if (r?.kind === 'decided') return [{ code: code.code, pay_type_id: r.pay_type_id as string | null }]
    if (r?.kind === 'create') return [{ code: code.code, pay_type_id: createdIds.get(code.key) ?? null }]
    if (r?.kind === 'skip' && r.by === 'decision') return [{ code: code.code, pay_type_id: null }]
    return []
  })
  if (choices.length === 0) return null
  const { data, error } = await supabase
    .from('salary_pay_code_maps')
    .select('id, external_code')
    .eq('company_id', companyId)
    .eq('source', plan.source)
  if (error) return { ok: false, code: 'INTERNAL_ERROR', details: { message: error.message } }
  const existing = new Map(
    (data ?? []).map((row) => [codeKey((row as { external_code: string }).external_code), (row as { id: string }).id]),
  )
  for (const choice of choices) {
    const id = existing.get(codeKey(choice.code))
    const write = id
      ? supabase.from('salary_pay_code_maps').update({ pay_type_id: choice.pay_type_id }).eq('id', id).eq('company_id', companyId)
      : supabase.from('salary_pay_code_maps').insert({
          company_id: companyId,
          source: plan.source,
          external_code: choice.code,
          pay_type_id: choice.pay_type_id,
        })
    const { error: writeError } = await write
    if (writeError) return { ok: false, code: 'INTERNAL_ERROR', details: { message: writeError.message } }
  }
  return null
}
