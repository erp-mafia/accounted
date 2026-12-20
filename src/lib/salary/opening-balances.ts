/**
 * Employee opening balances (payroll cutover) commands.
 *
 * Shared by the v1 REST routes, the internal UI route, and the MCP
 * staged-operation executor (set_employee_opening_balances). See migration
 * 20260713101000 for the data model rationale.
 *
 * Lifecycle: one row per (company, employee), full-replace upsert, editable
 * until the employee appears in a BOOKED salary run. The lock is derived
 * (checked here for a clean 409; the DB trigger is the all-paths backstop).
 * After the lock only the förskott pool and the förskottsskuld can change
 * (ADVANCE_FIELDS): no booked run was calculated from them. An employee
 * locked without a row gets an advance_only row holding just those two,
 * which every reader of the cutover figures skips (migration
 * 20261213190500).
 *
 * Bulk semantics are ATOMIC all-or-nothing: byrå onboarding wants "all
 * imported or fix the file"; partial success would force callers to diff.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { stockholmYearMonth } from '@/lib/dates/iso'
import { createLogger } from '@/lib/logger'
import { roundOre } from '@/lib/money'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { invalidateRunCalculation, invalidateRunCalculationAgain } from './invalidate-calculation'
import { clearsOpenRuns } from './open-run'
import { isAdvanceOnlyOpening } from './opening-row'
import { syncVacationLedgerForEmployees } from './vacation-ledger'

const log = createLogger('salary/opening-balances')

export type OpeningBalancesResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: string; details?: Record<string, unknown> }

export interface OpeningBalancesInput {
  employee_id: string
  cutover_date: string
  ytd_gross: number
  ytd_tax: number
  /** null = the previous system could not export historical net pay
   *  (payslip prints "Underlag saknas"); omitted on the wire = 0. */
  ytd_net: number | null
  vacation_paid_days_remaining: number
  vacation_days_taken_this_year: number
  vacation_saved_days_by_year: Record<string, number>
  opening_semester_liability: number
  opening_semester_liability_avgifter: number
  karens_periods_adjustment: number
  /** The day the vacation pools are struck per; null = day before cutover_date. */
  vacation_as_of_date?: string | null
  /** Obetalda (Fortnox/Azets): unpaid days left this vacation year. */
  vacation_unpaid_days_remaining?: number
  /** Förskott: förskottssemester days granted but not yet taken. */
  vacation_advance_days_remaining?: number
  /** Extra betalda: paid days above the statutory entitlement left this year. */
  vacation_extra_paid_days_remaining?: number
  /** Förskottsskuld SEK (Semesterlagen 29 a §); report only. */
  opening_advance_vacation_debt?: number
}

export interface OpeningBalancesRow extends OpeningBalancesInput {
  employee_opening_balances_id: string
  /** Added after the first booked run: holds only the förskott pool and the
   *  förskottsskuld; every other figure reads as no cutover. */
  advance_only: boolean
  locked: boolean
  locked_by_run_id: string | null
  created_at: string
  updated_at: string
}

/** The stored figures a row carries out of this module. Reads select every
 *  column, because advance_only may not exist yet (lib/salary/opening-row.ts),
 *  and toRow keeps these. */
const OUTPUT_FIELDS = [
  'employee_id',
  'cutover_date',
  'ytd_gross',
  'ytd_tax',
  'ytd_net',
  'vacation_paid_days_remaining',
  'vacation_days_taken_this_year',
  'vacation_saved_days_by_year',
  'opening_semester_liability',
  'opening_semester_liability_avgifter',
  'karens_periods_adjustment',
  'vacation_as_of_date',
  'vacation_unpaid_days_remaining',
  'vacation_advance_days_remaining',
  'vacation_extra_paid_days_remaining',
  'opening_advance_vacation_debt',
] as const

/** The two figures that stay editable after the first booked run. */
export const ADVANCE_FIELDS = ['vacation_advance_days_remaining', 'opening_advance_vacation_debt'] as const

/** Every other figure: the starting point booked runs were calculated from. */
const LOCKED_FIELDS = [
  'cutover_date',
  'ytd_gross',
  'ytd_tax',
  'ytd_net',
  'vacation_paid_days_remaining',
  'vacation_days_taken_this_year',
  'vacation_saved_days_by_year',
  'opening_semester_liability',
  'opening_semester_liability_avgifter',
  'karens_periods_adjustment',
  'vacation_as_of_date',
  'vacation_unpaid_days_remaining',
  'vacation_extra_paid_days_remaining',
] as const
type LockedField = (typeof LOCKED_FIELDS)[number]

/** What an employee with no cutover row holds in the locked figures. */
const NO_CUTOVER: Record<Exclude<LockedField, 'cutover_date'>, unknown> = {
  ytd_gross: 0,
  ytd_tax: 0,
  ytd_net: 0,
  vacation_paid_days_remaining: 0,
  vacation_days_taken_this_year: 0,
  vacation_saved_days_by_year: {},
  opening_semester_liability: 0,
  opening_semester_liability_avgifter: 0,
  karens_periods_adjustment: 0,
  vacation_as_of_date: null,
  vacation_unpaid_days_remaining: 0,
  vacation_extra_paid_days_remaining: 0,
}

function nonZeroDays(days: unknown): Array<[string, number]> {
  return Object.entries((days ?? {}) as Record<string, unknown>)
    .map(([year, value]): [string, number] => [year, Number(value) || 0])
    .filter(([, value]) => value !== 0)
    .sort(([a], [b]) => a.localeCompare(b))
}

/** Whether two values of a locked figure mean the same: a stored numeric, a
 *  sent number, 0 entries in the sparade dagar and an unknown net of 0 are
 *  told apart only where the row would read differently. */
function sameLockedValue(field: LockedField, a: unknown, b: unknown): boolean {
  switch (field) {
    case 'cutover_date':
    case 'vacation_as_of_date':
      return (a ?? null) === (b ?? null)
    case 'ytd_net':
      if (a === null || a === undefined || b === null || b === undefined) {
        return (a ?? null) === (b ?? null)
      }
      return roundOre(Number(a)) === roundOre(Number(b))
    case 'vacation_saved_days_by_year':
      return JSON.stringify(nonZeroDays(a)) === JSON.stringify(nonZeroDays(b))
    default:
      return roundOre(Number(a ?? 0)) === roundOre(Number(b ?? 0))
  }
}

/** The locked figures in which `item` differs from `base`. */
function changedLockedFields(
  item: OpeningBalancesInput,
  base: Record<string, unknown>,
  options: { ignoreCutoverDate?: boolean; netUnknownIsEmpty?: boolean } = {},
): LockedField[] {
  return LOCKED_FIELDS.filter((field) => {
    if (field === 'cutover_date' && options.ignoreCutoverDate) return false
    const sent = (item as unknown as Record<string, unknown>)[field]
    if (field === 'ytd_net' && options.netUnknownIsEmpty && sent === null) return false
    return !sameLockedValue(field, sent, base[field])
  })
}

const AS_NO_CUTOVER = { ignoreCutoverDate: true, netUnknownIsEmpty: true }

/**
 * Whether the row written for `item` holds the förskott alone. An advance_only
 * row stays one while nothing but the förskott is sent; a locked employee
 * without a row can only get one.
 */
function becomesAdvanceOnly(
  item: OpeningBalancesInput,
  stored: Record<string, unknown> | undefined,
  locked: boolean,
): boolean {
  if (locked) return stored ? isAdvanceOnlyOpening(stored) : true
  return isAdvanceOnlyOpening(stored) && changedLockedFields(item, NO_CUTOVER, AS_NO_CUTOVER).length === 0
}

/** cutover_date lies in the current or the previous calendar year (Stockholm). */
function cutoverYearInRange(cutoverDate: string): boolean {
  const year = Number(cutoverDate.slice(0, 4))
  const currentYear = stockholmYearMonth().year
  return year >= currentYear - 1 && year <= currentYear
}

/** Booked-run lock lookup for a set of employees. Returns a map of
 * employee_id -> blocking booked run id (absent = unlocked). */
export async function getLockingRuns(
  supabase: SupabaseClient,
  companyId: string,
  employeeIds: string[],
): Promise<OpeningBalancesResult<Map<string, string>>> {
  if (employeeIds.length === 0) return { ok: true, data: new Map() }
  type LockRow = { employee_id: string; salary_run: { id: string; status: string } | null }
  // Paged on id: past 1,000 booked payslips an employee whose rows came
  // later read as unlocked.
  let data: LockRow[]
  try {
    data = await fetchAllRows<LockRow>(({ from, to }) =>
      supabase
        .from('salary_run_employees')
        .select('employee_id, salary_run:salary_runs!inner(id, status)')
        .eq('company_id', companyId)
        .eq('salary_run.status', 'booked')
        .in('employee_id', employeeIds)
        .order('id', { ascending: true })
        .range(from, to) as unknown as PromiseLike<{ data: LockRow[] | null; error: { message: string } | null }>,
    )
  } catch (error) {
    return { ok: false, code: 'INTERNAL_ERROR', details: { message: error instanceof Error ? error.message : String(error) } }
  }
  const locks = new Map<string, string>()
  for (const row of data) {
    if (row.salary_run && !locks.has(row.employee_id)) {
      locks.set(row.employee_id, row.salary_run.id)
    }
  }
  return { ok: true, data: locks }
}

function toRow(
  raw: Record<string, unknown>,
  locks: Map<string, string>,
): OpeningBalancesRow {
  const employeeId = raw.employee_id as string
  const figures = Object.fromEntries(
    OUTPUT_FIELDS.filter((field) => field in raw).map((field) => [field, raw[field]]),
  )
  return {
    ...(figures as unknown as OpeningBalancesInput),
    employee_opening_balances_id: raw.id as string,
    advance_only: isAdvanceOnlyOpening(raw),
    locked: locks.has(employeeId),
    locked_by_run_id: locks.get(employeeId) ?? null,
    created_at: raw.created_at as string,
    updated_at: raw.updated_at as string,
  }
}

export async function getOpeningBalances(
  supabase: SupabaseClient,
  args: { companyId: string; employeeId: string },
): Promise<OpeningBalancesResult<OpeningBalancesRow | null>> {
  const { data: employee, error: empErr } = await supabase
    .from('employees')
    .select('id')
    .eq('id', args.employeeId)
    .eq('company_id', args.companyId)
    .maybeSingle()
  if (empErr) {
    return { ok: false, code: 'INTERNAL_ERROR', details: { message: empErr.message } }
  }
  if (!employee) {
    return { ok: false, code: 'EMPLOYEE_NOT_FOUND' }
  }

  const { data, error } = await supabase
    .from('employee_opening_balances')
    .select('*')
    .eq('company_id', args.companyId)
    .eq('employee_id', args.employeeId)
    .maybeSingle()
  if (error) {
    return { ok: false, code: 'INTERNAL_ERROR', details: { message: error.message } }
  }
  if (!data) {
    return { ok: true, data: null }
  }

  const locks = await getLockingRuns(supabase, args.companyId, [args.employeeId])
  if (!locks.ok) return locks
  return { ok: true, data: toRow(data as unknown as Record<string, unknown>, locks.data) }
}

export interface BulkItemError {
  index: number
  employee_id: string
  code: string
  message: string
}

/**
 * Atomic bulk upsert. Validates EVERY item against live state first
 * (employee exists + active, employment_start <= cutover_date, and for an
 * employee with a booked run: nothing but ADVANCE_FIELDS differs from the
 * stored row, or from no cutover at all when there is none); any failure
 * returns the full per-item error list with ZERO writes.
 */
export async function setOpeningBalancesBulk(
  supabase: SupabaseClient,
  args: {
    companyId: string
    userId: string
    items: OpeningBalancesInput[]
    /** Validate everything, return the would-be rows, write nothing. */
    dryRun?: boolean
  },
): Promise<
  OpeningBalancesResult<{ count: number; rows: OpeningBalancesRow[] }> & {
    itemErrors?: BulkItemError[]
  }
> {
  if (args.items.length === 0) {
    return { ok: true, data: { count: 0, rows: [] } }
  }

  const employeeIds = args.items.map((i) => i.employee_id)
  const duplicateIds = employeeIds.filter((id, idx) => employeeIds.indexOf(id) !== idx)
  if (duplicateIds.length > 0) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      details: { message: 'Duplicate employee_id in items', duplicates: duplicateIds },
    }
  }

  const { data: employees, error: empErr } = await supabase
    .from('employees')
    .select('id, employment_start, is_active')
    .eq('company_id', args.companyId)
    .in('id', employeeIds)
  if (empErr) {
    return { ok: false, code: 'INTERNAL_ERROR', details: { message: empErr.message } }
  }
  const employeeById = new Map(
    ((employees ?? []) as Array<{ id: string; employment_start: string; is_active: boolean }>).map(
      (e) => [e.id, e],
    ),
  )

  const locks = await getLockingRuns(supabase, args.companyId, employeeIds)
  if (!locks.ok) return locks

  // The stored rows: what a locked employee's item must leave as it is, and
  // created_by, an audit column that survives a re-upsert.
  const { data: existingRows, error: existingErr } = await supabase
    .from('employee_opening_balances')
    .select('*')
    .eq('company_id', args.companyId)
    .in('employee_id', employeeIds)
  if (existingErr) {
    return { ok: false, code: 'INTERNAL_ERROR', details: { message: existingErr.message } }
  }
  const storedByEmployee = new Map<string, Record<string, unknown>>(
    ((existingRows ?? []) as unknown as Array<Record<string, unknown> & { employee_id: string }>).map(
      (r) => [r.employee_id, r],
    ),
  )
  const itemErrors: BulkItemError[] = []
  args.items.forEach((item, index) => {
    const employee = employeeById.get(item.employee_id)
    if (!employee) {
      itemErrors.push({
        index,
        employee_id: item.employee_id,
        code: 'EMPLOYEE_NOT_FOUND',
        message: 'Employee not found in this company.',
      })
      return
    }
    if (!employee.is_active) {
      itemErrors.push({
        index,
        employee_id: item.employee_id,
        code: 'EMPLOYEE_NOT_FOUND',
        message: 'Employee is inactive; opening balances are for active employees.',
      })
      return
    }
    const lockedBy = locks.data.get(item.employee_id)
    const stored = storedByEmployee.get(item.employee_id)
    // A locked employee's stored row keeps its cutover_date (the compare below
    // holds the item to it), so these rules judge only a date that is written.
    if (!(lockedBy && stored)) {
      // A förskott-only row's date only picks its vacation year: the hire
      // month counts, so a mid-month hire can get one in that month.
      const earliest = becomesAdvanceOnly(item, stored, !!lockedBy)
        ? `${employee.employment_start.slice(0, 7)}-01`
        : employee.employment_start
      if (earliest > item.cutover_date) {
        itemErrors.push({
          index,
          employee_id: item.employee_id,
          code: 'VALIDATION_ERROR',
          message: `cutover_date must be on or after ${earliest} (employment_start ${employee.employment_start}).`,
        })
        return
      }
      if (!cutoverYearInRange(item.cutover_date)) {
        itemErrors.push({
          index,
          employee_id: item.employee_id,
          code: 'VALIDATION_ERROR',
          message: 'cutover_date must lie in the current or the previous year.',
        })
        return
      }
    }
    if (lockedBy) {
      const changed = stored
        ? changedLockedFields(item, stored, { netUnknownIsEmpty: isAdvanceOnlyOpening(stored) })
        : changedLockedFields(item, NO_CUTOVER, AS_NO_CUTOVER)
      if (changed.length > 0) {
        // The stored row keeps its date; name it, so a caller that cannot
        // read the row (an MCP agent) can send it back.
        const sentFields = changed.map((field) =>
          field === 'cutover_date' && stored ? `cutover_date (stored ${String(stored.cutover_date)})` : field,
        )
        itemErrors.push({
          index,
          employee_id: item.employee_id,
          code: 'OPENING_BALANCES_LOCKED',
          message:
            `Locked by booked salary run ${lockedBy}: only ${ADVANCE_FIELDS.join(' and ')} ` +
            `can ${stored ? 'change' : 'be set'} (also sent: ${sentFields.join(', ')}).`,
        })
      }
    }
  })

  if (itemErrors.length > 0) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      details: { item_errors: itemErrors },
      itemErrors,
    }
  }

  const rows = args.items.map((item) => {
    const stored = storedByEmployee.get(item.employee_id)
    const locked = locks.data.has(item.employee_id)
    const advanceOnly = becomesAdvanceOnly(item, stored, locked)
    let figures: Record<string, unknown>
    if (stored && locked) {
      // Exactly as stored, an advance_only row too (its ytd_net may be NULL):
      // the lock trigger compares the row as stored.
      figures = Object.fromEntries(LOCKED_FIELDS.map((field) => [field, stored[field]]))
    } else if (advanceOnly) {
      figures = { cutover_date: item.cutover_date, ...NO_CUTOVER }
    } else {
      figures = {
        cutover_date: item.cutover_date,
        ytd_gross: roundOre(item.ytd_gross),
        ytd_tax: roundOre(item.ytd_tax),
        // Explicit null = unknown historical net (kept as NULL, never 0).
        ytd_net: item.ytd_net === null ? null : roundOre(item.ytd_net),
        vacation_paid_days_remaining: item.vacation_paid_days_remaining,
        vacation_days_taken_this_year: item.vacation_days_taken_this_year,
        vacation_saved_days_by_year: item.vacation_saved_days_by_year,
        opening_semester_liability: roundOre(item.opening_semester_liability),
        opening_semester_liability_avgifter: roundOre(item.opening_semester_liability_avgifter),
        karens_periods_adjustment: item.karens_periods_adjustment,
        // Full replace: an omitted pool resets to 0 and an omitted as-of date to
        // NULL (= the day before cutover_date), the documented semantics.
        vacation_as_of_date: item.vacation_as_of_date ?? null,
        vacation_unpaid_days_remaining: item.vacation_unpaid_days_remaining ?? 0,
        vacation_extra_paid_days_remaining: item.vacation_extra_paid_days_remaining ?? 0,
      }
    }
    return {
      company_id: args.companyId,
      employee_id: item.employee_id,
      ...figures,
      vacation_advance_days_remaining: item.vacation_advance_days_remaining ?? 0,
      opening_advance_vacation_debt: roundOre(item.opening_advance_vacation_debt ?? 0),
      advance_only: advanceOnly,
      updated_by: args.userId,
    }
  })

  if (args.dryRun) {
    return {
      ok: true,
      data: {
        count: rows.length,
        rows: rows.map((r) =>
          toRow(
            {
              id: null as unknown as string,
              ...r,
              created_at: null as unknown as string,
              updated_at: null as unknown as string,
            },
            locks.data,
          ),
        ),
      },
    }
  }

  // The karens adjustment and the YTD carry-in are inputs of a draft run.
  const invalidated = await invalidateRunCalculation(supabase, args.companyId, { employeeId: employeeIds })
  if (invalidated) return invalidated

  // advance_only is sent only when a row is or was one: the column may not
  // exist yet (lib/salary/opening-row.ts), and every row of one upsert must
  // carry the same keys or the ones without it get NULL.
  const sendAdvanceOnly = rows.some(
    (r) => r.advance_only || isAdvanceOnlyOpening(storedByEmployee.get(r.employee_id)),
  )

  // Single multi-row upsert on the natural key: atomic by construction.
  const { data: upserted, error } = await clearsOpenRuns(
    supabase
      .from('employee_opening_balances')
      .upsert(
        rows.map(({ advance_only: advanceOnly, ...r }) => ({
          ...r,
          ...(sendAdvanceOnly ? { advance_only: advanceOnly } : {}),
          // created_by survives a re-upsert as stored, NULL too (the lock
          // trigger compares it); only a new row gets the caller.
          created_by: storedByEmployee.has(r.employee_id)
            ? (storedByEmployee.get(r.employee_id)?.created_by as string | null)
            : args.userId,
        })),
        { onConflict: 'company_id,employee_id' },
      )
      .select('*'),
  )

  if (error) {
    // The DB lock trigger is the all-paths backstop for the race where a run
    // books between our pre-flight and the write.
    if (error.code === '23514' || error.message?.includes('låsta')) {
      return { ok: false, code: 'OPENING_BALANCES_LOCKED', details: { message: error.message } }
    }
    return { ok: false, code: 'INTERNAL_ERROR', details: { message: error.message } }
  }
  await invalidateRunCalculationAgain(supabase, args.companyId, { employeeId: employeeIds })

  // A locked employee already has open ledger rows from the booked runs;
  // recompute them so the changed förskott pool shows before the next
  // booking. Non-fatal, as after a booking: the next sync repairs it.
  const lockedIds = employeeIds.filter((id) => locks.data.has(id))
  if (lockedIds.length > 0) {
    const ledgerSync = await syncVacationLedgerForEmployees(supabase, args.companyId, lockedIds)
    if (!ledgerSync.ok) {
      log.warn('vacation ledger sync failed after an opening-balances change', { message: ledgerSync.message })
    }
  }

  const resultRows = ((upserted ?? []) as unknown as Array<Record<string, unknown>>).map((r) =>
    toRow(r, locks.data),
  )
  return { ok: true, data: { count: resultRows.length, rows: resultRows } }
}
