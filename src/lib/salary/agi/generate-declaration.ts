/**
 * Shared AGI XML generation + persistence orchestration.
 *
 * Both the internal dashboard route (`GET /api/salary/runs/{id}/agi/xml`)
 * and the v1 public route (`POST /api/v1/companies/{companyId}/salary-runs/{id}/generate-agi`)
 * call this helper. It loads the salary run + employees + per-day absence
 * records, builds the Skatteverket AGI XML, writes the agi_declarations
 * row (correction-aware: a correction run taking over the period's row
 * resets its filing state), updates `salary_runs.agi_generated_at` and emits
 * `agi.generated`. What it may write is decided once, by decideAgiWrite, on
 * checked reads: a filed declaration is never rewritten (the stored XML comes
 * back), and every write compares and sets on the row it read.
 *
 * Returns a discriminated result so callers can wrap it in their own
 * response envelope (internal uses raw `Response`; v1 uses the JSON `ok`
 * envelope with `xml` embedded as a string field).
 *
 * Per agi-filing.md:
 *   - FK570 (specifikationsnummer) MUST stay consistent per employee
 *   - Corrections resubmit with same FK570: a different number = a new record
 *   - A filed IU the correction no longer repeats (the person is gone from
 *     the run, or has nothing left to report) goes out as a borttagsuppgift,
 *     FK205 (Teknisk beskrivning 1.1.18.2, 9.2)
 *   - XML is räkenskapsinformation; stored for 7-year retention per BFL 7 kap
 *   - Filing deadline: the 12th of the following month (17th in Jan/Aug for
 *     companies ≤ 40 MSEK turnover)
 */

import { dbError } from '@/lib/errors/db-error'
import type { SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import {
  generateAGIXml,
  buildIndividuppgifterSnapshot,
  filedIndividuppgifter,
  franvarouppgiftCount,
  planIndividuppgifter,
  AGIIncompleteDataError,
  AGIPayloadTooLargeError,
  findMissingCompanyData,
} from './xml-generator'
import type { AGIEmployeeData, AGICompanyData, AGITotals, AGIUnderlag } from './xml-generator'
import { agiReportingPeriod, formatAgiPeriodDashed, type AgiReportingPeriod } from './reporting-period'
import { hasAmountsWithoutEmployees, runCalculationState, type RunCalculationSource } from '../calculation-state'
import { runDeviationWindow, type RunDeviationSource } from '../deviation-period'
import { FRANVARO_ABSENCE_TYPES, lateDayReaderRunIds, registerRowReadByRun } from '../late-days'
import { VAXA_STOD_AGI_FIELDS_RETIRED_FROM } from '../vaxa-stod'
import {
  resolveTaxableBenefits,
  staleBenefitTotalRefusal,
  type BenefitItemType,
  type TaxableBenefits,
} from '../benefit-payments'
import { eventBus } from '@/lib/events'
import { roundOre, truncateToWholeKronor } from '@/lib/money'
import { avgifterToPayForRun } from '../avgifter-to-pay'
import { adjustedToNoAvgiftUnderlag, isFSkattPayslip } from '../declared-avgifter'
import { isNoUnderlagCategory, noUnderlagAvgiftError } from '../no-underlag-category'
import { monthCalculationParams } from '../rd-deduction'
import { agiFiledForRun } from '../agi-submission-state'
import type { Logger } from '@/lib/logger'
import { stockholmYearMonth, todayIsoStockholm } from '@/lib/dates/iso'
import { capitalWithholdingForPeriod, type CapitalWithholding } from '@/lib/owner-debt/withholding'
import { ownerInterestForAgiPeriod } from '@/lib/owner-debt/agi-step'
import { agiPeriodFiled } from '@/lib/deadlines/agi-period-filed'
import { effectiveOrgNumber } from '@/lib/company/org-number'
import { parseEntityType } from '@/lib/company/entity-type'
import {
  AGI_ELIGIBLE_RUN_STATUSES,
  agiPeriodConflictDetails,
  readOtherRunsPaidInPeriod,
} from '@/lib/deadlines/agi-period-runs'
import { AGI_RECEIPT_STATUSES } from '@/lib/deadlines/agi-filed'
import { addMonthsIso, previousMonthEndIso } from '@/lib/dates/iso'
import { isSalaryExtraRunsEnabled } from '@/lib/env/salary-extra-runs-switch'
import { runPeriodLabelSv, sameDeclaredRates } from '../extra-runs'
import { regionalSupportEnabled } from '../regional-support'
import { agiWorkplaceFields, companyWorkplaceOf, type WorkplaceAddress } from './workplace'

// Strict runtime validation of the joined salary_run_employees row. Without
// this, columns added by recent migrations (removed_from_agi,
// benefits_adjusted, housing_benefit_type) reaching the mapper as
// null/undefined would silently fall back to Boolean(undefined) = false and
// mis-emit regulatory flags.
// Zod produces an explicit error instead.
const EmployeeJoinSchema = z
  .object({
    personnummer: z.string().min(1, 'employee.personnummer saknas'),
    specification_number: z.number().int().min(1, 'employee.specification_number måste vara ≥ 1'),
    monthly_salary: z.number().nullable().optional(),
    housing_benefit_type: z.enum(['smahus', 'ej_smahus']).nullable().optional(),
    // Where the employee works (lib/salary/agi/workplace.ts); absent before
    // the columns' migration.
    workplace_street: z.string().nullable().optional(),
    workplace_city: z.string().nullable().optional(),
    workplace_several: z.boolean().nullable().optional(),
    arbetsstallenummer: z.number().nullable().optional(),
  })
  .passthrough()

const LineItemSchema = z
  .object({
    item_type: z.string(),
    amount: z.number().nullable().optional(),
    quantity: z.number().nullable().optional(),
    benefit_type: z.string().nullable().optional(),
  })
  .passthrough()

const SalaryRunEmployeeRowSchema = z
  .object({
    employee_id: z.string().uuid(),
    // Per-run snapshot of the monthly salary (authoritative for this run; the
    // engine reads it, not the employee master). Used for the FK499
    // sjuklönekostnad daily-rate below.
    monthly_salary: z.number().nullable().optional(),
    gross_salary: z.number(),
    // The taxable förmånsvärde the calculation stored. Optional for parsing
    // only: the roster query selects every column, so real rows carry it.
    benefit_values: z.number().nullable().optional(),
    tax_withheld: z.number(),
    tax_withheld_override: z.number().nullable().optional(),
    avgifter_basis: z.number(),
    avgifter_basis_override: z.number().nullable().optional(),
    avgifter_amount: z.number(),
    avgifter_amount_override: z.number().nullable().optional(),
    avgifter_rate: z.number(),
    avgifter_category: z.string().nullable(),
    removed_from_agi: z.boolean().nullable().optional(),
    benefits_adjusted: z.boolean().nullable().optional(),
    sick_days: z.number().nullable().optional(),
    vab_days: z.number().nullable().optional(),
    parental_days: z.number().nullable().optional(),
    employee: EmployeeJoinSchema.nullable(),
    line_items: z.array(LineItemSchema).nullable().optional(),
  })
  .passthrough()

type SalaryRunEmployeeRow = z.infer<typeof SalaryRunEmployeeRowSchema>

export interface GenerateAgiDeclarationArgs {
  supabase: SupabaseClient
  companyId: string
  userId: string
  /** Falls back into AGI contactEmail when company_settings + profile both have none. */
  userEmail: string | null
  salaryRunId: string
  log: Logger
  requestId: string
  /**
   * Submit-time regeneration (refreshAgiUnderlag in the Skatteverket
   * extension). When the run's stored declaration already says exactly what
   * this generation says (same XML apart from its Skapad timestamp, same
   * stored totals), nothing is written and the stored XML comes back with
   * `unchanged: true`: a submit that changes nothing must not restamp
   * agi_generated_at, which would mark an open signing draft as stale, or
   * emit agi.generated again.
   */
  writeOnlyIfChanged?: boolean
}

export type GenerateAgiDeclarationResult =
  | {
      ok: true
      xml: string
      agiDeclarationId: string
      periodYear: number
      periodMonth: number
      employeeCount: number
      isCorrection: boolean
      totals: AGITotals
      orgNumber: string
      /**
       * Nothing was written and `xml` is the stored declaration: it is filed
       * (never rewritten), or writeOnlyIfChanged found it already matching.
       */
      unchanged?: boolean
      /** With `unchanged`: the stored declaration is filed, so nothing may replace it. */
      filed?: boolean
    }
  | {
      ok: false
      code: string
      details?: unknown
      status?: number
    }

/** Placeholder for a row whose benefit fields are never emitted (a tombstoned IU). */
const NO_BENEFITS: TaxableBenefits = {
  grossByType: {},
  taxableByType: {},
  grossTotal: 0,
  paid: 0,
  reduction: 0,
  reducedTypes: [],
  taxableTotal: 0,
}

function sumLineItemAmounts(
  lineItems: Array<Record<string, unknown>>,
  types: string[],
): number {
  return lineItems
    .filter((li) => types.includes(li.item_type as string))
    .reduce((sum, li) => sum + ((li.amount as number) || 0), 0)
}

/**
 * A reviewer's avgiftsunderlag override of 0 kr (avancerat läge) on a
 * payslip that is not an F-skatt payee's: the pay is no underlag for
 * socialavgifter, so the IU declares it in the ej-underlag fields (FK131
 * cash, FK132-FK134 benefits). The common case is ersättning to a person
 * that stays under 1 000 kr in the year (SAL 2 kap. 14 §; Teknisk
 * beskrivning 1.1.18.2 avsnitt 5.4), crm#1372: the override used to reach
 * the booking only, while the IU still declared the pay in FK011/FK012 and
 * Skatteverket charged avgifter on it. A partial override (above 0) has no
 * field it could be declared in: the save refuses it, and a row stored
 * before that is refused here (hasPartialAvgiftUnderlag, #91).
 *
 * The same for a payslip calculated as idrottsersättning or for somebody with
 * another country's social insurance (lib/salary/no-underlag-category.ts): the
 * category is frozen on the row, so the month is declared as it was
 * calculated, whatever the employee card says today.
 */
function declaresNoAvgiftUnderlag(sre: SalaryRunEmployeeRow): boolean {
  if (isFSkattPayslip(sre)) return false
  return adjustedToNoAvgiftUnderlag(sre) || isNoUnderlagCategory(sre.avgifter_category)
}

/**
 * An avgiftsunderlag override above 0 on a payslip that is not an F-skatt
 * payee's (#91). The IU can only leave pay out of the underlag through a
 * field that says why (FK131 for pay that is no underlag for socialavgifter,
 * FK019 for utgifter i arbetet by beslut or schablon; Bilaga Fältlista
 * 1.1.18.1), and a bare number says neither, so the IU would declare the
 * full pay in FK011 while the booking and FK487 carry the reduced one.
 * F-skatt rows ignore every avgifter override (buildRunDeclarationRows).
 */
function hasPartialAvgiftUnderlag(sre: SalaryRunEmployeeRow): boolean {
  return (
    !isFSkattPayslip(sre) &&
    sre.avgifter_basis_override != null &&
    sre.avgifter_basis_override !== 0
  )
}

/**
 * The XML without its Avsandare/Skapad stamp, the one element two generations
 * from the same data always disagree on.
 */
function agiXmlWithoutCreatedStamp(xml: string): string {
  return xml.replace(/<gem:Skapad>[^<]*<\/gem:Skapad>/, '')
}

/** The period's stored declaration: what the write decision and the writeOnlyIfChanged comparison read. */
interface StoredAgiDeclaration {
  id: string
  salary_run_id: string | null
  /** The runs a month's summed declaration covers; null: salary_run_id alone. */
  salary_run_ids?: string[] | null
  status: string
  submitted_at: string | null
  xml_content?: string | null
  /** The IU snapshot (buildIndividuppgifterSnapshot): which of its IUs repeat one on file. */
  individuppgifter?: unknown
  total_gross?: number | string | null
  total_tax?: number | string | null
  total_avgifter_basis?: number | string | null
  total_avgifter?: number | string | null
  employee_count?: number | null
}

/** True when the stored row holds exactly what this generation would write. */
function storedDeclarationMatches(
  stored: StoredAgiDeclaration,
  fresh: { xml: string; totals: AGITotals; employeeCount: number; totalGross: unknown },
): boolean {
  return (
    typeof stored.xml_content === 'string' &&
    agiXmlWithoutCreatedStamp(stored.xml_content) === agiXmlWithoutCreatedStamp(fresh.xml) &&
    Number(stored.total_tax) === fresh.totals.totalTax &&
    Number(stored.total_avgifter) === fresh.totals.totalAvgifterAmount &&
    Number(stored.total_avgifter_basis) === fresh.totals.totalAvgifterBasis &&
    Number(stored.employee_count) === fresh.employeeCount &&
    Number(stored.total_gross) === Number(fresh.totalGross)
  )
}

/** What a generation may do with its period's one agi_declarations row. */
export type AgiWriteDecision = 'insert' | 'update_own' | 'take_over' | 'conflict' | 'filed'

/** The run fields the write decision reads (salary_runs row). */
export interface AgiWriteRun {
  id: string
  corrects_run_id?: string | null
  agi_generated_at?: string | null
  agi_submitted_at?: string | null
}

/**
 * The one decision on what a generation may write over its period's
 * declaration (#58). It used to be spread over unchecked reads and callers:
 * the filed rule lived only in the Skatteverket submit path, so the
 * dashboard download, v1 and MCP rewrote a filed XML, and a failed read
 * looked like "no row" or "no live run".
 *
 * - no row: insert one.
 * - the run's own row: `filed` when it carries the run's kvittens
 *   (agiFiledForRun), answered with the stored XML and never rewritten;
 *   otherwise `update_own`.
 * - the row of the run this one corrects, of a corrected run, or of no run:
 *   `take_over` (the row starts unfiled under this run).
 * - any other run's row, including one whose run cannot be found: `conflict`.
 *   Two live runs paid out in one month would have to be merged into one
 *   declaration, which the generator cannot do; overwriting would file the
 *   wrong amounts. Reachable since the period follows payment_date (#2191):
 *   an August run paid 25 Sept and a September run paid 30 Sept both land
 *   in 202609. The month's first generation has no row to conflict with;
 *   the generator refuses that one on readOtherRunsPaidInPeriod (crm#1768).
 *
 * `holder` is the run holding the row when that is neither this run nor the
 * one it corrects (null when not found); only then is it read.
 */
export function decideAgiWrite(
  row: Pick<StoredAgiDeclaration, 'salary_run_id' | 'status' | 'submitted_at'> | null,
  run: AgiWriteRun,
  holder: { status: string } | null,
): AgiWriteDecision {
  if (!row) return 'insert'
  if (row.salary_run_id === run.id) return agiFiledForRun(run, row) ? 'filed' : 'update_own'
  if (
    row.salary_run_id === null ||
    (run.corrects_run_id != null && row.salary_run_id === run.corrects_run_id) ||
    holder?.status === 'corrected'
  ) {
    return 'take_over'
  }
  return 'conflict'
}

/** What a generation may do with the row of a month summed over several runs. */
export type MonthAgiWriteDecision = 'insert' | 'update_own' | 'take_over' | 'filed' | 'awaiting_signature'

/**
 * The write decision for a company with several runs in one month
 * (SALARY_EXTRA_RUNS_COMPANY_IDS): the month's one row covers every live run
 * paid out in it (`runIds`), whichever of them generates.
 *
 * - no row: insert one.
 * - a filed row (a receipt status) that covers exactly these runs: `filed`,
 *   answered with the stored XML and never rewritten.
 * - a filed row that covers other runs (a run joined the month after the
 *   filing, or a covered run was corrected): `take_over`, a rättelse of the
 *   month that starts unfiled.
 * - a row awaiting signature at Skatteverket that covers other runs:
 *   `awaiting_signature`, refused. The signing would file the runs it was
 *   built from while the row named these.
 * - any other row: `update_own`, rewritten in place under this run.
 */
export function decideMonthAgiWrite(
  row: Pick<StoredAgiDeclaration, 'salary_run_id' | 'salary_run_ids' | 'status'> | null,
  runIds: readonly string[],
): MonthAgiWriteDecision {
  if (!row) return 'insert'
  const covered = row.salary_run_ids ?? (row.salary_run_id ? [row.salary_run_id] : [])
  const same = covered.length === runIds.length && runIds.every((id) => covered.includes(id))
  if (AGI_RECEIPT_STATUSES.includes(row.status)) return same ? 'filed' : 'take_over'
  if (row.status === 'pending_signature' && !same) return 'awaiting_signature'
  return 'update_own'
}

/** Whether two lists name the same runs. */
function sameRunSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && b.every((id) => a.includes(id))
}

/** Why the runs of a month cannot be summed into one declaration. */
type MonthRunsRefusalReason = 'same_employee' | 'different_rates' | 'regional_support' | 'correction_pending' | 'awaiting_signature'

function monthRunsRefusal(
  agiPeriod: AgiReportingPeriod,
  reason: MonthRunsRefusalReason,
  runs: ReadonlyArray<{ id: string }>,
  message: string,
): Extract<GenerateAgiDeclarationResult, { ok: false }> {
  return {
    ok: false,
    code: 'AGI_MONTH_RUNS_NOT_COMBINED',
    status: 409,
    details: {
      period: formatAgiPeriodDashed(agiPeriod),
      reason,
      salary_run_ids: runs.map((r) => r.id),
      message,
    },
  }
}

/**
 * The other live runs of the payout month, read in full for a declaration
 * summed over them, with the checks that make the sum one declaration: no
 * correction of one of them still in draft (the month would be declared
 * without that run's people), one set of frozen rates (sats and caps), and
 * no regionalt stöd, whose monthly cap each run claimed on its own. A month
 * whose filed declaration covers exactly these runs is answered with it
 * (`filed`), so the checks, which guard a new declaration, are not asked.
 */
async function readMonthRunsForAgi(
  supabase: SupabaseClient,
  companyId: string,
  run: AgiSourceRun,
  agiPeriod: AgiReportingPeriod,
): Promise<{ ok: true; others: AgiSourceRun[]; filed: boolean } | Extract<GenerateAgiDeclarationResult, { ok: false }>> {
  const listed = await readOtherRunsPaidInPeriod(supabase, companyId, agiPeriod, run)
  if (!listed.ok) return { ok: false, code: 'DATABASE_ERROR', details: listed.error }

  const { data: stored, error: storedError } = await supabase
    .from('agi_declarations')
    .select('salary_run_id, salary_run_ids, status')
    .eq('company_id', companyId)
    .eq('period_year', agiPeriod.periodYear)
    .eq('period_month', agiPeriod.periodMonth)
    .maybeSingle()
  if (storedError) return { ok: false, code: 'DATABASE_ERROR', details: storedError }
  const ids = [run.id, ...listed.runs.map((other) => other.id)]
  const filed =
    decideMonthAgiWrite(stored as Pick<StoredAgiDeclaration, 'salary_run_id' | 'salary_run_ids' | 'status'> | null, ids) ===
    'filed'

  const monthStart = `${formatAgiPeriodDashed(agiPeriod)}-01`
  const monthEnd = previousMonthEndIso(addMonthsIso(monthStart, 1))
  const { data: drafts, error: draftsError } = await supabase
    .from('salary_runs')
    .select('id, period_year, period_month, run_number, payment_date')
    .eq('company_id', companyId)
    .eq('status', 'draft')
    .not('corrects_run_id', 'is', null)
    .gte('payment_date', monthStart)
    .lte('payment_date', monthEnd)
  if (draftsError) return { ok: false, code: 'DATABASE_ERROR', details: draftsError }
  const pending = (drafts ?? []) as Array<{ id: string; period_year: number; period_month: number; run_number?: number | null }>
  if (!filed && pending.length > 0) {
    return monthRunsRefusal(
      agiPeriod,
      'correction_pending',
      pending,
      `Rättelsen av lönekörningen för ${runPeriodLabelSv(pending[0])} är inte beräknad än. ` +
        `Beräkna och granska den innan arbetsgivardeklarationen för ${formatAgiPeriodDashed(agiPeriod)} tas fram, ` +
        'annars saknas dess anställda i deklarationen.',
    )
  }
  if (listed.runs.length === 0) return { ok: true, others: [], filed }

  const { data: rows, error: rowsError } = await supabase
    .from('salary_runs')
    .select('*')
    .eq('company_id', companyId)
    .in('id', listed.runs.map((other) => other.id))
  if (rowsError) return { ok: false, code: 'DATABASE_ERROR', details: rowsError }
  const others = ((rows ?? []) as AgiSourceRun[]).sort(
    (a, b) => a.payment_date.localeCompare(b.payment_date) || a.id.localeCompare(b.id),
  )
  const all = [run, ...others]
  if (filed) return { ok: true, others, filed }
  if (all.some((r) => regionalSupportEnabled(r.calculation_params))) {
    return monthRunsRefusal(
      agiPeriod,
      'regional_support',
      all,
      `Lönekörningarna med utbetalning i ${formatAgiPeriodDashed(agiPeriod)} är beräknade med regionalt stöd, ` +
        'och avdraget har ett tak per månad som körningarna inte delar. Flera lönekörningar i en månad går inte ihop med regionalt stöd än.',
    )
  }
  const differing = others.find((other) => !sameDeclaredRates(other.calculation_params, run.calculation_params))
  if (differing) {
    return monthRunsRefusal(
      agiPeriod,
      'different_rates',
      all,
      `Lönekörningen för ${runPeriodLabelSv(differing)} är beräknad med andra avgiftssatser än den här körningen. ` +
        `Räkna om körningarna med utbetalning i ${formatAgiPeriodDashed(agiPeriod)} så att de har samma satser.`,
    )
  }
  return { ok: true, others, filed }
}

/** The run holding the period's row, for the conflict answer. */
interface AgiHolderRun {
  id: string
  status: string
  period_year: number
  period_month: number
}

type AgiPeriodRead =
  | { ok: true; row: StoredAgiDeclaration | null; holder: AgiHolderRun | null }
  | { ok: false; error: unknown }

/**
 * Reads the period's declaration and, when another run holds it, that run.
 * A read error is an error, never "no row" or "no live run": either would
 * let the generation insert or take over on a guess.
 */
async function readAgiPeriod(
  supabase: SupabaseClient,
  companyId: string,
  period: { periodYear: number; periodMonth: number },
  run: AgiWriteRun,
  options: { monthRuns?: boolean } = {},
): Promise<AgiPeriodRead> {
  // maybeSingle: no row is the first generation, not an error. The stored
  // XML and totals are read too, for the filed answer and writeOnlyIfChanged
  // (literal selects, so the column guard can check them), and with the IU
  // snapshot they say which individuppgifter are on file at Skatteverket
  // (filedIndividuppgifter). salary_run_ids only for a month summed over
  // several runs: everywhere else the read is the one it always was.
  const { data, error } = await (options.monthRuns
    ? supabase
        .from('agi_declarations')
        .select('id, salary_run_id, salary_run_ids, status, submitted_at, xml_content, individuppgifter, total_gross, total_tax, total_avgifter_basis, total_avgifter, employee_count')
    : supabase
        .from('agi_declarations')
        .select('id, salary_run_id, status, submitted_at, xml_content, individuppgifter, total_gross, total_tax, total_avgifter_basis, total_avgifter, employee_count')
  )
    .eq('company_id', companyId)
    .eq('period_year', period.periodYear)
    .eq('period_month', period.periodMonth)
    .maybeSingle()
  if (error) return { ok: false, error }
  const row = data as StoredAgiDeclaration | null
  const holderId = row?.salary_run_id
  if (!holderId || holderId === run.id || holderId === run.corrects_run_id) {
    return { ok: true, row, holder: null }
  }
  const { data: holder, error: holderError } = await supabase
    .from('salary_runs')
    .select('id, status, period_year, period_month')
    .eq('id', holderId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (holderError) return { ok: false, error: holderError }
  return { ok: true, row, holder: holder as AgiHolderRun | null }
}

/** The declaration columns a generation writes, whichever way it writes them. */
interface AgiDeclarationContent {
  xml_content: string
  individuppgifter: unknown
  total_gross: unknown
  total_tax: number
  total_avgifter_basis: number
  total_avgifter: number
  employee_count: number
  /** A month summed over several runs: every run it covers. Unset: salary_run_id alone. */
  salary_run_ids?: string[]
}

/** A decision that writes, with the row it was made on. */
type AgiWriteTarget =
  | { decision: 'insert'; row: null }
  | { decision: 'update_own' | 'take_over'; row: StoredAgiDeclaration }

/** The identity columns of a new declaration: whose it is and for which period. */
interface AgiDeclarationKeys {
  company_id: string
  user_id: string
  salary_run_id: string
  period_year: number
  period_month: number
}

/**
 * One write of the decided kind. An update only lands on the row as it was
 * read (same salary run, same status): a submission, a kvittens or another
 * run's takeover in between makes it miss. A miss (or an insert that lost
 * the race to the unique period key, 23505) comes back as `id: null` for the
 * caller to read and decide again.
 */
async function writeAgiDeclaration(
  supabase: SupabaseClient,
  target: AgiWriteTarget,
  keys: AgiDeclarationKeys,
  content: AgiDeclarationContent,
): Promise<{ ok: true; id: string | null } | { ok: false; error: unknown }> {
  if (target.decision === 'insert') {
    const { data, error } = await supabase
      .from('agi_declarations')
      // Literal payloads, here and below: the phantom-column guard checks
      // every column of a literal and none of a spread.
      .insert({
        company_id: keys.company_id,
        user_id: keys.user_id,
        salary_run_id: keys.salary_run_id,
        period_year: keys.period_year,
        period_month: keys.period_month,
        xml_content: content.xml_content,
        individuppgifter: content.individuppgifter,
        total_gross: content.total_gross,
        total_tax: content.total_tax,
        total_avgifter_basis: content.total_avgifter_basis,
        total_avgifter: content.total_avgifter,
        employee_count: content.employee_count,
        ...(content.salary_run_ids ? { salary_run_ids: content.salary_run_ids } : {}),
      })
      .select('id')
      .single()
    if ((error as { code?: string } | null)?.code === '23505') return { ok: true, id: null }
    if (error || !data) return { ok: false, error }
    return { ok: true, id: (data as { id: string }).id }
  }

  const { row } = target
  const update = (
    target.decision === 'take_over'
      ? supabase.from('agi_declarations').update({
          xml_content: content.xml_content,
          individuppgifter: content.individuppgifter,
          total_gross: content.total_gross,
          total_tax: content.total_tax,
          total_avgifter_basis: content.total_avgifter_basis,
          total_avgifter: content.total_avgifter,
          employee_count: content.employee_count,
          is_correction: true,
          salary_run_id: keys.salary_run_id,
          ...(content.salary_run_ids ? { salary_run_ids: content.salary_run_ids } : {}),
          // A takeover clears the filing state. The period's one row then
          // takes another run's declaration: the run this one corrects (or a
          // corrected one before it). That declaration's filing state does
          // not carry over: this XML has not been sent, so the row starts
          // unfiled, and the submit flips it to pending_signature and the
          // kvittens reconciliation promotes it on the correction's OWN
          // kvittens. The original's receipt is not lost: agi_kvittenser
          // keeps every kvittens and its run keeps agi_submitted_at.
          status: 'generated',
          kvittensnummer: null,
          submitted_at: null,
          submitted_by: null,
          response_data: null,
        })
      : supabase.from('agi_declarations').update({
          xml_content: content.xml_content,
          individuppgifter: content.individuppgifter,
          total_gross: content.total_gross,
          total_tax: content.total_tax,
          total_avgifter_basis: content.total_avgifter_basis,
          total_avgifter: content.total_avgifter,
          employee_count: content.employee_count,
          is_correction: true,
          salary_run_id: keys.salary_run_id,
          ...(content.salary_run_ids ? { salary_run_ids: content.salary_run_ids } : {}),
        })
  )
    .eq('id', row.id)
    .eq('status', row.status)
  const { data, error } = await (row.salary_run_id === null
    ? update.is('salary_run_id', null)
    : update.eq('salary_run_id', row.salary_run_id)
  ).select('id')
  if (error) return { ok: false, error }
  const updated = (data ?? []) as Array<{ id: string }>
  return { ok: true, id: updated[0]?.id ?? null }
}

/** The employer identity and kontaktperson an AGI files with, before its period is known. */
type AgiCompanyIdentity = Omit<AGICompanyData, 'periodYear' | 'periodMonth'>

/**
 * Reads the employer identity and kontaktperson the AGI files with: one
 * reader for generation and for the staging pre-check, so the check can
 * neither pass a company generation refuses nor refuse one it accepts
 * (crm#1435). Null when the company row is missing. With the company's
 * tjänsteställe for employees without an answer of their own
 * (lib/salary/agi/workplace.ts), null when it has stated none.
 */
export async function readAgiCompanyIdentity(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  userEmail: string | null,
): Promise<(AgiCompanyIdentity & { companyWorkplace: WorkplaceAddress | null }) | null> {
  // An unread company is not a missing one: it would pass the staging
  // pre-check and answer "company not found" for a moment's failure.
  const { data: company, error: companyError } = await supabase
    .from('companies')
    .select('name, org_number, entity_type')
    .eq('id', companyId)
    .maybeSingle()
  if (companyError) throw dbError(companyError, 'AGI company')

  if (!company) return null

  // With the company's tjänsteställe (agi_workplace_street, agi_workplace_city).
  // A database without those columns yet (42703, migration 20261211152913) is
  // read without them: the company has stated none.
  let settingsRead = await supabase
    .from('company_settings')
    .select('company_name, org_number, entity_type, phone, email, tax_contact_name, tax_contact_phone, tax_contact_email, agi_workplace_street, agi_workplace_city')
    .eq('company_id', companyId)
    .single()
  if ((settingsRead.error as { code?: string } | null)?.code === '42703') {
    settingsRead = await supabase
      .from('company_settings')
      .select('company_name, org_number, entity_type, phone, email, tax_contact_name, tax_contact_phone, tax_contact_email')
      .eq('company_id', companyId)
      .single()
  }
  const settings = settingsRead.data

  // The kontaktperson the declaration files with falls back on the profile:
  // an unread profile would file another contact.
  const { data: profile, error: profileError } = await supabase
    .from('profiles')
    .select('full_name, email')
    .eq('id', userId)
    .maybeSingle()
  if (profileError) throw dbError(profileError, 'AGI kontaktperson')

  // Employer name on the arbetsgivardeklaration follows the current company
  // name (company_settings.company_name), not the frozen onboarding companies.name.
  const companyName = settings?.company_name || company.name
  return {
    orgNumber: effectiveOrgNumber(settings?.org_number, company.org_number) ?? '',
    entityType: parseEntityType(settings?.entity_type || company.entity_type),
    companyName,
    // The AGI kontaktperson is the company's tax contact when one is set
    // (company_settings.tax_contact_*, the same contact the periodisk
    // sammanställning files with); each field falls back on its own to the
    // company contact details and then the signed-in user.
    contactName: (settings?.tax_contact_name?.trim() || profile?.full_name || companyName || '').trim(),
    contactPhone: (settings?.tax_contact_phone?.trim() || settings?.phone || '').trim(),
    contactEmail: (settings?.tax_contact_email?.trim() || settings?.email || profile?.email || userEmail || '').trim(),
    companyWorkplace: companyWorkplaceOf(settings),
  }
}

/**
 * The staging pre-check: the AGI_INCOMPLETE_DATA refusal generation would
 * answer for missing company data, read and judged exactly as generation
 * does, so an agent learns what to fill in before anyone approves a
 * generation that cannot succeed (crm#1435). Null when nothing is missing,
 * or when the company row is missing (generation answers that itself).
 */
export async function findAgiCompanyDataGap(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  userEmail: string | null,
): Promise<AGIIncompleteDataError | null> {
  const identity = await readAgiCompanyIdentity(supabase, companyId, userId, userEmail)
  return identity ? findMissingCompanyData(identity) : null
}

/** The salary_runs row a declaration is built from (select '*'). */
interface AgiSourceRun extends RunCalculationSource, RunDeviationSource {
  id: string
  status: string
  payment_date: string
  agi_submitted_at?: string | null
  agi_generated_at?: string | null
  corrects_run_id?: string | null
  calculation_params?: Record<string, unknown> | null
  total_gross?: unknown
  run_number?: number | null
}

/** One run's individuppgifter, or the refusal that stops the declaration. */
type RunDeclarationRows =
  | { ok: true; parsedRows: SalaryRunEmployeeRow[]; employeeData: AGIEmployeeData[] }
  | Extract<GenerateAgiDeclarationResult, { ok: false }>

/**
 * A run's roster, frånvaro and benefits as the declaration reads them, checked
 * and mapped to individuppgifter (steps 3 and 4 of generateAgiDeclaration).
 * One run's declaration reads its own run; a month summed over several runs
 * (several runs in one month, extra-runs.ts) reads each of them the same way.
 */
async function buildRunDeclarationRows(
  supabase: SupabaseClient,
  companyId: string,
  run: AgiSourceRun,
  agiPeriod: AgiReportingPeriod,
  /** The company's tjänsteställe for employees without an answer of their own; null when none is stated. */
  companyWorkplace: WorkplaceAddress | null,
): Promise<RunDeclarationRows> {
  // 3. Roster + line items + per-day absence.
  // With where each employee works (fält 245, 246 and 060,
  // lib/salary/agi/workplace.ts). A database without those columns yet
  // (42703, migration 20261211104417) is read without them: nothing is
  // answered, and the individuppgifter leave the fields out, as before.
  const withWorkplace = await supabase
    .from('salary_run_employees')
    .select(
      '*, employee:employees(personnummer, specification_number, monthly_salary, housing_benefit_type, workplace_street, workplace_city, workplace_several, arbetsstallenummer), line_items:salary_line_items(*)',
    )
    .eq('salary_run_id', run.id)
  const { data: runEmployees, error: rosterError } =
    (withWorkplace.error as { code?: string } | null)?.code === '42703'
      ? await supabase
          .from('salary_run_employees')
          .select(
            '*, employee:employees(personnummer, specification_number, monthly_salary, housing_benefit_type), line_items:salary_line_items(*)',
          )
          .eq('salary_run_id', run.id)
      : withWorkplace
  if (rosterError) throw dbError(rosterError, 'AGI roster')

  // An empty roster is valid: a registered employer must file a
  // nolldeklaration (HU-only, no individuppgifter) for months without payroll.
  // Only a genuine query failure (null) is treated as an error here.
  if (!runEmployees) {
    return { ok: false, code: 'SALARY_RUN_NO_EMPLOYEES' }
  }
  // An emptied run with amounts is no month without payroll. It is refused in
  // every status: one approved before the approval refused it could, once this
  // was filed, neither be taken back nor booked.
  if (!run.agi_submitted_at && hasAmountsWithoutEmployees(run, runEmployees)) {
    return { ok: false, code: 'SALARY_RUN_AMOUNTS_WITHOUT_EMPLOYEES' }
  }
  // A run in review whose inputs moved after its calculation would declare
  // figures the engine did not produce for them (calculation-state.ts). A filed
  // declaration declares nothing new: it is answered from the stored XML below.
  if (!run.agi_submitted_at && runCalculationState(run, runEmployees) === 'stale') {
    return { ok: false, code: 'SALARY_RUN_NOT_CALCULATED' }
  }

  // 4. Build AGI input shapes.
  // Load per-day absence (VAB + parental only: sick days go to FK separately).
  // Read the days the calculation deducted, so the frånvarouppgifter match the
  // payslip: the run's avvikelseperiod (a company on "föregående månads
  // avvikelser" reports August's VAB on the September run) and the late days
  // carried to it from an earlier, already paid or declared period, which
  // belong to the period whose pay they reduce (TB 1.1.18.2, 5.6;
  // lib/salary/late-days.ts). A day carried to another run is that run's.
  const { start: periodStart, end: periodEnd } = runDeviationWindow(run)
  const employeeIds = (runEmployees as Array<{ employee_id: string }>)
    .map((sre) => sre.employee_id)
    .filter(Boolean)

  const absenceByEmployee = new Map<
    string,
    Array<{
      date: string
      type: 'vab' | 'parental'
      hours: number
      specifikationsnummer: number
    }>
  >()
  if (employeeIds.length > 0) {
    let readerRunIds: string[]
    try {
      readerRunIds = await lateDayReaderRunIds(supabase, companyId, run as { id: string; corrects_run_id?: string | null })
    } catch (err) {
      return { ok: false, code: 'DATABASE_ERROR', details: { message: err instanceof Error ? err.message : String(err) } }
    }
    const [windowRead, lateRead] = await Promise.all([
      supabase
        .from('salary_absence_days')
        .select('employee_id, absence_date, absence_type, hours, franvaro_specifikationsnummer, carried_to_run_id')
        .eq('company_id', companyId)
        .in('absence_type', [...FRANVARO_ABSENCE_TYPES])
        .gte('absence_date', periodStart)
        .lte('absence_date', periodEnd)
        .in('employee_id', employeeIds),
      supabase
        .from('salary_absence_days')
        .select('employee_id, absence_date, absence_type, hours, franvaro_specifikationsnummer, carried_to_run_id')
        .eq('company_id', companyId)
        .in('absence_type', [...FRANVARO_ABSENCE_TYPES])
        .in('carried_to_run_id', readerRunIds)
        .in('employee_id', employeeIds),
    ])
    // An unread absence list is not an empty one: filing on it would drop
    // the frånvarouppgifter (FK821-FK827) Försäkringskassan reads.
    const absenceError = windowRead.error ?? lateRead.error
    if (absenceError) {
      return { ok: false, code: 'DATABASE_ERROR', details: absenceError }
    }
    type AbsenceRow = {
      employee_id: string
      absence_date: string
      absence_type: 'vab' | 'parental'
      hours: number
      franvaro_specifikationsnummer: number | null
      carried_to_run_id?: string | null
    }
    const absenceRows = [
      ...((windowRead.data ?? []) as AbsenceRow[]).filter((row) =>
        registerRowReadByRun(row, readerRunIds, true),
      ),
      ...((lateRead.data ?? []) as AbsenceRow[]).filter(
        (row) => row.absence_date < periodStart || row.absence_date > periodEnd,
      ),
    ]
    for (const row of absenceRows) {
      // Row should always have a number for vab/parental (trigger assigns
      // on insert + backfill migration covers existing data). Defensive
      // fallback: skip rows missing the number rather than emit a bogus 0,
      // which would collide with Skatteverket's unique key.
      if (row.franvaro_specifikationsnummer == null) continue
      const list = absenceByEmployee.get(row.employee_id) ?? []
      list.push({
        date: row.absence_date,
        type: row.absence_type,
        hours: Number(row.hours),
        specifikationsnummer: row.franvaro_specifikationsnummer,
      })
      absenceByEmployee.set(row.employee_id, list)
    }
  }

  // Validate the joined rows up-front so a malformed Supabase response
  // (missing column, wrong type, null specification_number, …) surfaces as
  // a clean AGIIncompleteDataError instead of silently emitting wrong
  // flags later. See SalaryRunEmployeeRowSchema definition above.
  const parsedRows: SalaryRunEmployeeRow[] = (runEmployees as unknown[]).map((raw, idx) => {
    const parsed = SalaryRunEmployeeRowSchema.safeParse(raw)
    if (!parsed.success) {
      const fields = parsed.error.issues.map((iss) => iss.path.join('.')).join(', ')
      throw new AGIIncompleteDataError(
        `salary_run_employees rad ${idx} har ogiltig form (saknar/felaktiga fält: ${fields}). ` +
          'Detta blockerar AGI-generering eftersom Skatteverket annars skulle få bogus värden ' +
          '(till exempel emitterade flaggor eller specifikationsnummer = 0).',
        ['salary_run_employees'],
      )
    }
    return parsed.data
  })
  // The roster read has no order: Postgres returns the rows as its plan
  // meets them, and the individuppgifter follow the rows into the XML and the
  // snapshot. Ordered by FK570 instead (one per employee of the company, the
  // same on every correction), so the same run always gives the same
  // declaration (storedDeclarationMatches).
  parsedRows.sort(
    (a, b) =>
      (a.employee?.specification_number ?? 0) - (b.employee?.specification_number ?? 0) ||
      a.employee_id.localeCompare(b.employee_id),
  )

  // The förmånsvärde Skatteverket gets is the value AFTER what the employee
  // paid for the benefit, the same value the engine taxed
  // (lib/salary/benefit-payments.ts). Resolved per payslip up front and
  // refused with a structured result: a throw from the row mapping below is
  // outside the try around generateAGIXml and would surface as a 500. This is
  // NOT benefits_adjusted/FK048: that is Skatteverket's own justering
  // decision, a different thing.
  const rowBenefits: TaxableBenefits[] = []
  for (const sre of parsedRows) {
    // A removed employee is an FK205 tombstone: the XML emits identity fields
    // only and skips every amount and benefit field, and the totals already
    // leave the row out. Nothing on it can be inconsistent, so its rows are
    // never a reason to refuse: that would block the very correction that
    // removes the employee. The placeholder keeps the index aligned.
    if (sre.removed_from_agi) {
      rowBenefits.push(NO_BENEFITS)
      continue
    }
    const who = `Anställd ${sre.employee?.specification_number ?? '?'}`
    // A row calculated at the old reduced växa-stöd sats would be declared
    // under standard at 10,21 %: an under-declaration from 202601, when the
    // IU must carry the full avgifter (Lag 2025:1334). The engine no longer
    // writes such rows; one stored before that is refused, not filed.
    if (
      sre.avgifter_category === 'vaxa_stod' &&
      agiPeriod.periodYear * 100 + agiPeriod.periodMonth >= VAXA_STOD_AGI_FIELDS_RETIRED_FROM
    ) {
      return {
        ok: false,
        code: 'AGI_INCOMPLETE_DATA',
        details: {
          missing_fields: ['avgifter_category'],
          message:
            `${who}: arbetsgivaravgifterna är beräknade med växa-stödets nedsatta sats, som inte gäller från ` +
            'redovisningsperiod 2026-01 (Lag 2025:1334). Räkna om lönekörningen så att fulla avgifter redovisas, ' +
            'och ansök om växa-stöd hos Skatteverket i efterhand.',
        },
      }
    }
    const resolution = resolveTaxableBenefits(
      (sre.line_items ?? []).map((li) => ({ itemType: li.item_type, amount: li.amount ?? 0, benefitType: li.benefit_type })),
    )
    if (!resolution.ok) {
      return {
        ok: false,
        code: 'AGI_INCOMPLETE_DATA',
        details: { missing_fields: ['line_items'], message: `${who}: ${resolution.error}` },
      }
    }
    // A payslip calculated before the reduction existed would declare a
    // benefit that disagrees with its own stored tax and underlag. Same rule
    // as the KU route, one helper (staleBenefitTotalRefusal).
    const stale = staleBenefitTotalRefusal({
      who,
      periodYear: run.period_year as number,
      periodMonth: run.period_month as number,
      document: 'arbetsgivardeklarationen',
      storedBenefitValues: sre.benefit_values,
      benefits: resolution.benefits,
    })
    if (stale) {
      return {
        ok: false,
        code: 'AGI_INCOMPLETE_DATA',
        details: { missing_fields: ['benefit_values'], message: stale },
      }
    }
    // An underlag of 0 with an avgift above 0 contradicts itself: the IU
    // declares the pay as no underlag (Skatteverket charges nothing on it)
    // while the booking and FK487 would carry the avgift. The override
    // route refuses to save that pair; a row stored some other way is
    // refused here rather than filed.
    if (
      declaresNoAvgiftUnderlag(sre) &&
      (sre.avgifter_amount_override ?? sre.avgifter_amount) !== 0
    ) {
      const calculatedWithout = noUnderlagAvgiftError(sre.avgifter_category)
      return {
        ok: false,
        code: 'AGI_INCOMPLETE_DATA',
        details: {
          missing_fields: ['avgifter_amount_override'],
          message:
            calculatedWithout
              ? `${who}: ${calculatedWithout}`
              : `${who}: avgiftsunderlaget är justerat till 0 kr men arbetsgivaravgiften inte. ` +
                'Ett underlag på 0 kr redovisas som ersättning som inte är underlag för socialavgifter (ruta 131-134), ' +
                'så sätt även arbetsgivaravgiften till 0 kr i avancerat läge, eller rensa justeringen.',
        },
      }
    }
    // A partial underlag cannot be declared (hasPartialAvgiftUnderlag): the
    // save refuses it since #91, and a row stored before that is refused
    // here rather than filed with an IU that contradicts the booking.
    if (hasPartialAvgiftUnderlag(sre)) {
      return {
        ok: false,
        code: 'AGI_INCOMPLETE_DATA',
        details: {
          missing_fields: ['avgifter_basis_override'],
          message:
            `${who}: avgiftsunderlaget är justerat till ett delvis belopp, som inte går att redovisa i arbetsgivardeklarationen. ` +
            'Rensa justeringen i avancerat läge, eller markera att ersättningen inte är underlag för arbetsgivaravgifter.',
        },
      }
    }
    rowBenefits.push(resolution.benefits)
  }

  const employeeData: AGIEmployeeData[] = parsedRows.map((sre, rowIdx) => {
      const emp = sre.employee
      const lineItems = (sre.line_items ?? []) as Array<{ item_type: string; amount?: number | null; quantity?: number | null }>

      // Without a reduction every sum below is the historical one, byte for byte.
      const { reduction, taxableByType } = rowBenefits[rowIdx]
      const reduced = (type: BenefitItemType, historical: number): number =>
        reduction > 0 && taxableByType[type] !== undefined ? (taxableByType[type] as number) : historical

      // A benefit is declared when the payslip HAS it (its förmånsvärde as
      // entered is above 0), at the value after the employee's payment: a
      // benefit paid in full by nettolöneavdrag is still reported, as 0
      // (Teknisk beskrivning 1.1.18.2 avsnitt 5.3; Skatteverket's guidance
      // for rutor 012 and 013: "Om värdet blir noll (0) efter avdrag ska du
      // fylla i en nolla (0)").
      const grossCar = sumLineItemAmounts(lineItems, ['benefit_car'])
      const grossHousing = sumLineItemAmounts(lineItems, ['benefit_housing'])
      const benefitCar = reduced('benefit_car', grossCar)
      const benefitFuel = sumLineItemAmounts(lineItems, ['benefit_fuel'])
      const benefitHousing = reduced('benefit_housing', grossHousing)
      // FK012 SkatteplOvrigaFormanerUlagAG carries every taxable benefit
      // except bil and drivmedel: kost, bike, wellness, "other" PLUS the
      // krona-amount for housing (FK041/FK043 carry only the flag).
      // Kostförmån has no field of its own in Skatteverket's schema (#81).
      const FK012_TYPES = ['benefit_meals', 'benefit_bike', 'benefit_wellness', 'benefit_other'] as const
      const grossFk012Types = sumLineItemAmounts(lineItems, [...FK012_TYPES])
      const grossOther = grossFk012Types + grossHousing
      const benefitOther =
        (reduction > 0
          ? FK012_TYPES.reduce((sum, type) => sum + (taxableByType[type] ?? 0), 0)
          : grossFk012Types) + benefitHousing

      // Default housing type: if the employee got a housing benefit line
      // item but no housing_benefit_type is set, treat as 'ej_smahus' (the
      // more common case). NULL with no benefit line item → no flag emitted.
      // A housing benefit paid in full keeps its flag next to FK012 = 0
      // (kontroll S_155 wants FK012 whenever FK041/FK043 is there).
      let housingBenefit: 'smahus' | 'ej_smahus' | undefined
      if (grossHousing > 0) {
        housingBenefit = emp?.housing_benefit_type ?? 'ej_smahus'
      }

      // FK050 / FK051 flag the TAX-FREE part only: the *_taxfree rows, which
      // the line commands cap at the year's schablon. A *_taxable row is the
      // excess (or a payment that does not qualify) and is already pay in
      // gross_salary, so it sets no flag (Fältlista 1.1.18.1 FK050, FK051).
      const mileageAllowancePaid = sumLineItemAmounts(lineItems, ['mileage_taxfree']) > 0
      const traktamentePaid = sumLineItemAmounts(lineItems, ['traktamente_taxfree']) > 0

      const absenceEvents = absenceByEmployee.get(sre.employee_id)

      // Invariant: F-skatt compensation never contributes to the avgifter
      // aggregates (per-IU basis, FK061-series categories, FK487, HU totals),
      // overrides included. The calculation engine already stores
      // avgifter_basis/avgifter_amount = 0 for these rows; a manual
      // advanced-mode override must not resurrect them, or the filing would
      // claim social charges on pay whose IU simultaneously declares it in
      // FK125 (underlag for the recipient's egenavgifter, not the payer's
      // arbetsgivaravgifter).
      const isFSkatt = isFSkattPayslip(sre)
      // Honor advanced-mode per-employee overrides set during review.
      const effectiveTax = sre.tax_withheld_override ?? sre.tax_withheld
      const effectiveAvgifterBasis = isFSkatt
        ? 0
        : sre.avgifter_basis_override ?? sre.avgifter_basis
      // F-skatt payees: inkomst av tjänst for a mottagare med F-skatt is
      // underlag for egenavgifter, so cash goes to FK125 ONLY and benefits
      // to FK126/FK127/FK128/FK123/FK124 (Fältlista 1.1.18.1 FK125; SAL
      // 2 kap. 5 §, 3 kap. 8 §; #82: it used to go to FK131/FK132, which
      // left it out of the recipient's egenavgifter). Payslips declared
      // with no avgiftsunderlag get FK131 + FK132/FK133/FK134/FK137/FK138.
      // Regular employees get FK011 + FK012/FK013/FK018/FK041/FK043.
      const underlag: AGIUnderlag = isFSkatt
        ? 'egenavgifter'
        : declaresNoAvgiftUnderlag(sre)
          ? 'ej_socialavgifter'
          : 'arbetsgivaravgifter'
      return {
        personnummer: emp?.personnummer ?? '',
        specificationNumber: emp?.specification_number ?? 0,
        removed: Boolean(sre.removed_from_agi),
        grossSalary: sre.gross_salary,
        taxWithheld: effectiveTax,
        avgifterBasis: effectiveAvgifterBasis,
        underlag,
        benefitCar: grossCar > 0 ? benefitCar : undefined,
        benefitFuel: benefitFuel > 0 ? benefitFuel : undefined,
        housingBenefit,
        benefitOther: grossOther > 0 ? benefitOther : undefined,
        benefitsAdjusted: Boolean(sre.benefits_adjusted),
        mileageAllowancePaid,
        traktamentePaid,
        sickDays: (sre.sick_days ?? 0) > 0 ? (sre.sick_days ?? 0) : undefined,
        vabDays: (sre.vab_days ?? 0) > 0 ? (sre.vab_days ?? 0) : undefined,
        parentalDays:
          (sre.parental_days ?? 0) > 0 ? (sre.parental_days ?? 0) : undefined,
        absenceEvents: absenceEvents && absenceEvents.length > 0 ? absenceEvents : undefined,
        workplace: agiWorkplaceFields(emp, companyWorkplace),
      }
    },
  )
    // Drop individuppgifter with nothing to report. An employee who took 0 kr
    // and had no benefits, tax-free allowance, tax or absence this month is
    // simply omitted (you only file an IU for a person who received
    // something; a tax-free traktamente alone is reported, as FK051). This yields a clean
    // HU-only nolldeklaration for a full nollkörning, and omits zero-paid
    // employees in a mixed run. Borttag (removed) tombstones are always kept.
    // A negative tax is kept too: generateAGIXml refuses it (FK001 cannot be
    // negative), where dropping it would leave it in FK497 with no IU.
    .filter(
      (e) =>
        e.removed === true ||
        (e.grossSalary ?? 0) > 0 ||
        (e.taxWithheld ?? 0) !== 0 ||
        e.benefitCar !== undefined ||
        (e.benefitFuel ?? 0) > 0 ||
        e.benefitOther !== undefined ||
        e.housingBenefit !== undefined ||
        e.mileageAllowancePaid === true ||
        e.traktamentePaid === true ||
        (e.sickDays ?? 0) > 0 ||
        (e.vabDays ?? 0) > 0 ||
        (e.parentalDays ?? 0) > 0 ||
        (e.absenceEvents?.length ?? 0) > 0,
    )

  return { ok: true, parsedRows, employeeData }
}

const AGI_RUN_UNREAD = 'agiRunUnread'

/**
 * The salary run itself could not be read: thrown before anything is
 * written, with the read's SQLSTATE (dbError). An approval keeps its
 * proposal pending on it.
 */
export function isAgiRunReadFailure(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as Record<string, unknown>)[AGI_RUN_UNREAD] === true
}

export async function generateAgiDeclaration(
  args: GenerateAgiDeclarationArgs,
): Promise<GenerateAgiDeclarationResult> {
  const { supabase, companyId, userId, userEmail, salaryRunId, log, requestId, writeOnlyIfChanged } = args
  const opLog = log.child({ salaryRunId })

  // 1. Run + status precheck.
  const { data: run, error: runError } = await supabase
    .from('salary_runs')
    .select('*')
    .eq('id', salaryRunId)
    .eq('company_id', companyId)
    .maybeSingle()

  if (runError && runError.code !== '22P02') throw Object.assign(dbError(runError, 'AGI salary run'), { [AGI_RUN_UNREAD]: true })
  if (!run) {
    return { ok: false, code: 'SALARY_RUN_NOT_FOUND' }
  }
  if (!AGI_ELIGIBLE_RUN_STATUSES.includes((run.status as typeof AGI_ELIGIBLE_RUN_STATUSES[number]))) {
    return {
      ok: false,
      code: 'AGI_GENERATE_NOT_BOOKABLE',
      details: { current_status: run.status, eligible_statuses: AGI_ELIGIBLE_RUN_STATUSES },
    }
  }

  // The redovisningsperiod is the PAYOUT month (kontantprincipen), which for
  // lön i efterskott is the month after run.period_*; see reporting-period.ts.
  const agiPeriod = agiReportingPeriod(run)

  // 2. Company + settings + profile (for contact info).
  const identity = await readAgiCompanyIdentity(supabase, companyId, userId, userEmail)
  if (!identity) {
    return { ok: false, code: 'COMPANY_NOT_FOUND' }
  }

  // 3. Roster + line items + per-day absence, mapped to individuppgifter.
  const { companyWorkplace, ...identityFields } = identity
  const companyData: AGICompanyData = {
    ...identityFields,
    periodYear: agiPeriod.periodYear,
    periodMonth: agiPeriod.periodMonth,
  }
  const own = await buildRunDeclarationRows(supabase, companyId, run as AgiSourceRun, agiPeriod, companyWorkplace)
  if (!own.ok) return own
  let { parsedRows, employeeData } = own

  // Several runs in one month (SALARY_EXTRA_RUNS_COMPANY_IDS,
  // lib/salary/extra-runs.ts): the payout month's declaration sums every
  // live run paid out in it, one individuppgift per person. Null for every
  // other company, and for a corrected run, which keeps its own declaration.
  let monthRuns: AgiSourceRun[] | null = null
  if (isSalaryExtraRunsEnabled(companyId) && run.status !== 'corrected') {
    const month = await readMonthRunsForAgi(supabase, companyId, run as AgiSourceRun, agiPeriod)
    if (!month.ok) return month
    const built = new Map<string, { parsedRows: SalaryRunEmployeeRow[]; employeeData: AGIEmployeeData[] }>([
      [run.id as string, { parsedRows, employeeData }],
    ])
    for (const other of month.others) {
      let rows: RunDeclarationRows
      try {
        rows = await buildRunDeclarationRows(supabase, companyId, other, agiPeriod, companyWorkplace)
      } catch (err) {
        // A malformed row on another run of the month refuses like one on
        // this run would be named, not as a server error.
        if (err instanceof AGIIncompleteDataError) {
          return { ok: false, code: 'AGI_INCOMPLETE_DATA', details: err.toRefusalDetails() }
        }
        throw err
      }
      if (!rows.ok) return rows
      built.set(other.id, rows)
    }
    // One order whichever run generates (payout day, then id), so the same
    // month always gives the same XML.
    monthRuns = [run as AgiSourceRun, ...month.others].sort(
      (a, b) => a.payment_date.localeCompare(b.payment_date) || a.id.localeCompare(b.id),
    )
    parsedRows = monthRuns.flatMap((r) => built.get(r.id)?.parsedRows ?? [])
    employeeData = monthRuns.flatMap((r) => built.get(r.id)?.employeeData ?? [])
    // One person on two runs of the month (weekly pay) is step 2, not
    // built: the IU would have to sum two payslips. The roster doors refuse
    // it (extra-runs.ts); a month that has it anyway is refused here.
    const seen = new Set<string>()
    const twice = parsedRows.find((sre) => {
      if (seen.has(sre.employee_id)) return true
      seen.add(sre.employee_id)
      return false
    })
    if (twice && !month.filed) {
      return monthRunsRefusal(
        agiPeriod,
        'same_employee',
        monthRuns,
        `Anställd ${twice.employee?.specification_number ?? '?'} finns i mer än en lönekörning med utbetalning i ` +
          `${formatAgiPeriodDashed(agiPeriod)}. En anställd kan vara med i en lönekörning per utbetalningsmånad: ` +
          'ta bort den anställda från den ena körningen och räkna om den.',
      )
    }
  }
  const monthRunIds = monthRuns ? monthRuns.map((r) => r.id).sort() : null
  // The month's pay, for the stored total_gross: every run it sums.
  const totalGross = monthRuns
    ? roundOre(monthRuns.reduce((sum, r) => sum + (Number(r.total_gross) || 0), 0))
    : run.total_gross

  // 5. Build totals: whole-krona declared avgifter (öretal bortfaller, SFF
  // 2011:1261 22 kap. 1 §). Skatteverket does not use the filed FK487 for
  // the beslut: it recomputes the avgift from the declared per-IU underlag,
  // per sats on the whole-krona sums (IK587, kontroll B_006), and draws that
  // amount from the skattekonto. computeDeclaredAvgifter mirrors the
  // computation, and the category map folds from the same cells so the
  // breakdown always cross-foots exactly against the total.
  // Removed-from-AGI rows (FK205 borttag) are tombstones: they must not
  // contribute to FK497/FK487/FK499 because the prior submission's amounts
  // remain on file at Skatteverket; the borttag just removes the IU itself.
  const activeEmployees = parsedRows.filter((sre) => !sre.removed_from_agi)

  // One computation for every roster shape (declaredAvgifterForRun, over
  // computeDeclaredAvgifterWithOverrides). It drops the borttag tombstones
  // and zeroes F-skatt rows (overrides included) itself. Rows WITHOUT an
  // avgifter_amount_override run Skatteverket's underlag computation on the
  // FILED basis (a partial basis override is refused above, #91: it cannot
  // reach the IU fields, and letting it steer FK487 or the payment would
  // file an FK487 contradicting the declaration's own IUs). A basis
  // override of 0 does reach the IU (declaresNoAvgiftUnderlag) and always
  // comes with an amount override of 0, refused above otherwise. Rows WITH an amount
  // override (manual adjustments) contribute their
  // manual amounts per category instead: a manual adjustment on one employee
  // must not cost the colleagues their SKV-exact declared amounts. The
  // salary booking's split runs the same computation, so booked 2731 ==
  // filed FK487 == stored == paid, and the run page and the
  // Lönesammanställning show the declared figure through this same call
  // (crm#1149).
  // A month summed over several runs counts everybody its runs do.
  const calculationParams = monthCalculationParams(
    (monthRuns ?? [run]).map((r) => (r.calculation_params as Record<string, unknown> | null) ?? null),
  )
  const toPay = avgifterToPayForRun(parsedRows, calculationParams)
  const declared = toPay.beforeDeductions
  const avgifterByCategory = declared.byCategory as AGITotals['avgifterByCategory']
  const totalAvgifterBasis = declared.totalUnderlag
  // Regionalt stöd (PH 208): when the run was calculated with the company's
  // setting on, HU carries FK471/FK476 and FK487 is the avgift after the
  // avdrag (Skatteverket's IK587 subtracts FK476; kontroll B_006). The
  // stored total_avgifter, the tax payment and the booked 2731
  // (salary-entries.ts) follow the same net figure.
  // FoU-avdrag the same way: FK470/FK475, off FK487 before regionalt stöd.
  const { regionalSupport, rdDeduction, amount: totalAvgifterAmount } = toPay

  // FK497 SummaSkatteavdr must equal the sum of FK001 on active IUs (not
  // run.total_tax, which includes removed rows). Same for FK487.
  // Coalesce override → computed so manual jämkning adjustments flow
  // into the filed declaration.
  //
  // AGI amounts are whole kronor (öretal bortfaller, SFF 2011:1261
  // 22 kap. 1 §). Each IU serialises FK001 truncated, so the HU total must
  // be the sum of the per-IU truncated values: truncating the öre-exact sum
  // instead could land 1 kr above what the IUs actually declare.
  const totalTax = activeEmployees.reduce(
    (sum, sre) =>
      sum + truncateToWholeKronor((sre.tax_withheld_override ?? sre.tax_withheld) || 0),
    0,
  )

  // Skatteavdrag on kontoförd ränta credited in the month (lib/owner-debt):
  // HU FK492/FK496, and in FK497. Read failing closed: a declaration that
  // silently left out the month's interest would replace the HU that had it.
  // With Ägarskuld turned on, the month's kontoförd ränta is booked first
  // (lib/owner-debt/agi-step.ts): a declaration made before it would be
  // filed without the interest's skatteavdrag and need a correction.
  try {
    const step = await ownerInterestForAgiPeriod(supabase, companyId, agiPeriod.periodYear, agiPeriod.periodMonth, todayIsoStockholm(), run.payment_date)
    if (step.pending) {
      const p = step.pending
      return {
        ok: false,
        code: 'OWNER_INTEREST_NOT_BOOKED',
        details: {
          message:
            `Bokför kontoförd ränta på ägarskulden för ${formatAgiPeriodDashed(agiPeriod)} innan arbetsgivardeklarationen skapas: ` +
            `${p.from} – ${p.through} ger ${p.gross} kr i ränta och ${p.tax} kr i skatteavdrag (ruta 492 och 496). Gör det i lönekörningens steg Ränta på ägarskuld.`,
          from: p.from,
          through: p.through,
          gross: p.gross,
          tax: p.tax,
          net: p.net,
          href: `/salary/runs/${run.id}#owner-interest`,
        },
      }
    }
  } catch (err) {
    return { ok: false, code: 'DATABASE_ERROR', details: err instanceof Error ? err.message : String(err) }
  }

  let capital: CapitalWithholding | null
  try {
    capital = await capitalWithholdingForPeriod(supabase, companyId, agiPeriod.periodYear, agiPeriod.periodMonth, todayIsoStockholm())
  } catch (err) {
    return { ok: false, code: 'DATABASE_ERROR', details: err instanceof Error ? err.message : String(err) }
  }

  const totals: AGITotals = {
    totalTax: totalTax + (capital?.tax ?? 0),
    totalAvgifterBasis,
    totalAvgifterAmount,
    avgifterByCategory,
    ...(rdDeduction ? { rdDeduction: { underlag: rdDeduction.underlag, deduction: rdDeduction.deduction } } : {}),
    ...(regionalSupport ? { regionalSupport } : {}),
    ...(capital ? { capitalWithholding: { underlag: capital.underlag, tax: capital.tax } } : {}),
  }

  // Soft AGI deadline check: warn (but don't block) when generating for a
  // future period or one whose Skatteverket correction window is clearly
  // past. Filing deadline is the 12th (17th in Jan/Aug for small employers)
  // of the month after the period; SKV accepts corrections for a long time
  // after, but a period > 13 months in the past is almost certainly a
  // misclick. Surface via the logger so it lands in the audit log. These are
  // warn-level and carry no alert flag, so they do not reach the observability
  // sink (lib/observability); they are a breadcrumb, not a page.
  {
    const { year: currentYear, month: currentMonth } = stockholmYearMonth()
    const currentYM = currentYear * 100 + currentMonth
    const periodYM = agiPeriod.periodYear * 100 + agiPeriod.periodMonth
    if (periodYM > currentYM) {
      opLog.warn('AGI generated for future period', {
        companyId,
        periodYear: agiPeriod.periodYear,
        periodMonth: agiPeriod.periodMonth,
      })
    } else if (currentYM - periodYM > 13) {
      opLog.warn('AGI generated for period > 13 months past', {
        companyId,
        periodYear: agiPeriod.periodYear,
        periodMonth: agiPeriod.periodMonth,
      })
    }
  }

  // 6. The period's declaration decides what this generation may write
  // (decideAgiWrite). A conflict and a filed declaration write nothing, so
  // they are answered before any XML is built.
  // The stored declaration answers with its own figures, so the XML and the
  // totals next to it always agree. Only the per-category breakdown is not
  // stored; it is today's, which for a booked run is the filed one.
  const storedAnswer = (row: StoredAgiDeclaration, filed: boolean): GenerateAgiDeclarationResult => ({
    ok: true,
    xml: row.xml_content as string,
    agiDeclarationId: row.id,
    periodYear: agiPeriod.periodYear,
    periodMonth: agiPeriod.periodMonth,
    employeeCount: Number(row.employee_count),
    isCorrection: true,
    totals: {
      ...totals,
      totalTax: Number(row.total_tax),
      totalAvgifterBasis: Number(row.total_avgifter_basis),
      totalAvgifterAmount: Number(row.total_avgifter),
    },
    orgNumber: companyData.orgNumber,
    unchanged: true,
    ...(filed ? { filed: true } : {}),
  })
  const readAndDecide = async (): Promise<{ answer: GenerateAgiDeclarationResult } | AgiWriteTarget> => {
    const read = await readAgiPeriod(supabase, companyId, agiPeriod, run, { monthRuns: monthRuns !== null })
    if (!read.ok) return { answer: { ok: false, code: 'DATABASE_ERROR', details: read.error } }
    if (monthRuns && monthRunIds) {
      const monthDecision = decideMonthAgiWrite(read.row, monthRunIds)
      if (monthDecision === 'filed') return { answer: storedAnswer(read.row as StoredAgiDeclaration, true) }
      if (monthDecision === 'awaiting_signature') {
        return {
          answer: monthRunsRefusal(
            agiPeriod,
            'awaiting_signature',
            monthRuns,
            `Arbetsgivardeklarationen för ${formatAgiPeriodDashed(agiPeriod)} väntar på signering hos Skatteverket och ` +
              'omfattar inte alla lönekörningar som betalas ut i månaden. Signera den först; ta sedan fram deklarationen ' +
              'igen, så lämnas en rättelse med alla körningar.',
          ),
        }
      }
      if (monthDecision === 'insert') return { decision: 'insert', row: null }
      return { decision: monthDecision, row: read.row as StoredAgiDeclaration }
    }
    const decision = decideAgiWrite(read.row, run, read.holder)
    if (decision === 'conflict') {
      return {
        answer: {
          ok: false,
          code: 'AGI_PERIOD_CONFLICT',
          status: 409,
          details: {
            period: formatAgiPeriodDashed(agiPeriod),
            other_salary_run_id: read.row?.salary_run_id ?? null,
            ...(read.holder
              ? {
                  other_run_period: formatAgiPeriodDashed({
                    periodYear: read.holder.period_year,
                    periodMonth: read.holder.period_month,
                  }),
                }
              : {}),
          },
        },
      }
    }
    if (decision === 'filed') return { answer: storedAnswer(read.row as StoredAgiDeclaration, true) }
    // Every write, the month's first included: refused while another live
    // run is paid out in the same month, since this declaration would leave
    // that run's pay out (readOtherRunsPaidInPeriod). A filed declaration
    // above is still answered as filed: nothing new is declared.
    const others = await readOtherRunsPaidInPeriod(supabase, companyId, agiPeriod, run)
    if (!others.ok) return { answer: { ok: false, code: 'DATABASE_ERROR', details: others.error } }
    if (others.runs.length > 0) {
      return {
        answer: {
          ok: false,
          code: 'AGI_PERIOD_CONFLICT',
          status: 409,
          details: agiPeriodConflictDetails(
            agiPeriod,
            others.runs,
            (named, period) =>
              `${named} hör också till redovisningsperiod ${period}. ` +
              'Arbetsgivardeklarationen för en månad ska omfatta alla utbetalningar den månaden, och Accounted kan ännu inte ' +
              'slå ihop flera lönekörningar till en deklaration, så den här körningen deklareras inte ensam. ' +
              `Lämna in deklarationen för ${period} med summan av körningarna i Skatteverkets e-tjänst.`,
          ),
        },
      }
    }
    if (decision === 'insert') return { decision, row: null }
    return { decision, row: read.row as StoredAgiDeclaration }
  }

  let target = await readAndDecide()
  if ('answer' in target) return target.answer
  let isCorrection = target.row !== null

  // A month whose first declaration is filed takes no frånvarouppgift: this
  // declaration is a rättelse (agiPeriodFiled, Kontroller ba_824). Read only
  // when the XML would carry one: none before 202501 or for a removed IU.
  const franvarouppgifter = franvarouppgiftCount(agiPeriod, employeeData)
  let periodFiled = false
  if (franvarouppgifter > 0) {
    const filing = await agiPeriodFiled(supabase, companyId, agiPeriod, target.row)
    if (!filing.ok) return { ok: false, code: 'DATABASE_ERROR', details: filing.error }
    periodFiled = filing.filed
    if (periodFiled) {
      opLog.info('AGI rättelse leaves out frånvarouppgifter: the month is filed (Kontroller ba_824)', {
        companyId,
        periodYear: agiPeriod.periodYear,
        periodMonth: agiPeriod.periodMonth,
        leftOut: franvarouppgifter,
      })
    }
  }

  // 7. Generate XML, against the individuppgifter on file at Skatteverket for
  // the period as the row it writes knows them (filedIndividuppgifter): an
  // IU with the same FK215 and FK570 replaces the filed one, and a filed IU
  // that none replaces (the person was taken off the correction run, or has
  // nothing left to report) is withdrawn with a borttagsuppgift (Teknisk
  // beskrivning 1.1.18.2, 9.1 and 9.2). Built again after a re-read, since
  // what is on file follows the row.
  const buildDeclaration = (
    write: AgiWriteTarget,
  ): { ok: true; xml: string; content: AgiDeclarationContent } | Extract<GenerateAgiDeclarationResult, { ok: false }> => {
    // A row rewritten in place (update_own) is unfiled: decideAgiWrite
    // answers the run's own filed row before this (agiFiledForRun), and
    // decideMonthAgiWrite writes a month's filed row only by taking it over.
    // So a legacy own row that kept the corrected original's receipt status
    // reads as the unfiled XML it holds, and a taken-over row by its status,
    // whichever of a month's runs holds it and generates.
    const plan = planIndividuppgifter(
      employeeData,
      filedIndividuppgifter(write.row, write.decision === 'update_own' ? false : undefined),
    )
    let xml: string
    try {
      xml = generateAGIXml(companyData, employeeData, totals, periodFiled, plan.withdrawn)
    } catch (err) {
      if (err instanceof AGIIncompleteDataError) {
        return {
          ok: false,
          code: 'AGI_INCOMPLETE_DATA',
          details: err.toRefusalDetails(),
        }
      }
      if (err instanceof AGIPayloadTooLargeError) {
        return {
          ok: false,
          code: 'AGI_PAYLOAD_TOO_LARGE',
          details: {
            message: err.message,
            size_bytes: err.sizeBytes,
            limit_bytes: err.limitBytes,
          },
          status: 413,
        }
      }
      throw err
    }
    return {
      ok: true,
      xml,
      content: {
        xml_content: xml,
        individuppgifter: buildIndividuppgifterSnapshot(employeeData, plan),
        total_gross: totalGross,
        // Declared whole-krona totals, exactly as serialised into the XML
        // (FK497/FK487): the amounts Skatteverket computes from the declared
        // underlag and draws from the skattekonto (modulo the two documented
        // krona-scale approximations in declared-avgifter.ts). This is what
        // agi-tax-settlement matches the draw against. run.total_tax would
        // drift: it keeps öre and includes removed rows.
        total_tax: totals.totalTax,
        total_avgifter_basis: totals.totalAvgifterBasis,
        total_avgifter: totals.totalAvgifterAmount,
        employee_count: employeeData.length,
        ...(monthRunIds ? { salary_run_ids: monthRunIds } : {}),
      },
    }
  }
  let declaration = buildDeclaration(target)
  if (!declaration.ok) return declaration
  const keys: AgiDeclarationKeys = {
    company_id: companyId,
    user_id: userId,
    salary_run_id: run.id,
    period_year: agiPeriod.periodYear,
    period_month: agiPeriod.periodMonth,
  }

  // 8. Write: compare-and-set on the row as read. A miss means something
  // else wrote the period in between (another generation, the submit, the
  // kvittens): read and decide once more, then give up rather than write
  // over it blind.
  let agiDeclarationId: string | null = null
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) {
      target = await readAndDecide()
      if ('answer' in target) return target.answer
      // The re-read can turn a lost insert into an update of the row the
      // winner wrote: the caller is told what this write is. The XML follows
      // the row: what is on file for the period is read from it.
      isCorrection = target.row !== null
      declaration = buildDeclaration(target)
      if (!declaration.ok) return declaration
    }
    const { xml, content } = declaration

    // Submit-time regeneration: the run's own stored declaration already
    // says this, so leave it (and agi_generated_at) exactly as it is.
    if (
      writeOnlyIfChanged &&
      target.decision === 'update_own' &&
      storedDeclarationMatches(target.row, {
        xml,
        totals,
        employeeCount: employeeData.length,
        totalGross,
      })
    ) {
      // A month summed over several runs: the row may sit under another of
      // its runs. The submit reads the row of the run it submits
      // (declaration-prep.ts), so this run takes it over, nothing else
      // changed and agi_generated_at left as it is.
      // The runs it covers changed (a run with nothing to declare joined):
      // written below, so the coverage follows.
      const coverageChanged =
        monthRuns !== null &&
        !sameRunSet(target.row.salary_run_ids ?? (target.row.salary_run_id ? [target.row.salary_run_id] : []), monthRunIds ?? [])
      if (!coverageChanged && monthRuns && target.row.salary_run_id !== run.id) {
        const { data: moved, error: moveError } = await supabase
          .from('agi_declarations')
          .update({ salary_run_id: run.id })
          .eq('id', target.row.id)
          .eq('status', target.row.status)
          .eq('salary_run_id', target.row.salary_run_id as string)
          .select('id')
        if (moveError) return { ok: false, code: 'DATABASE_ERROR', details: moveError }
        if (((moved ?? []) as unknown[]).length === 0) continue
      }
      if (!coverageChanged) return storedAnswer(target.row, false)
    }

    const written = await writeAgiDeclaration(supabase, target, keys, content)
    if (!written.ok) return { ok: false, code: 'DATABASE_ERROR', details: written.error }
    agiDeclarationId = written.id
    if (agiDeclarationId !== null) break
  }
  if (agiDeclarationId === null) {
    opLog.warn('agi_declarations write missed twice; refusing', {
      companyId,
      periodYear: agiPeriod.periodYear,
      periodMonth: agiPeriod.periodMonth,
    })
    return {
      ok: false,
      code: 'AGI_GENERATION_CONFLICT',
      status: 409,
      details: { period: formatAgiPeriodDashed(agiPeriod) },
    }
  }

  // 9. Stamp generation timestamp on salary_runs: every run a month's
  // summed declaration covers, so each of them shows the declaration.
  const stamp = supabase.from('salary_runs').update({ agi_generated_at: new Date().toISOString() })
  await (monthRunIds && monthRunIds.length > 1 ? stamp.in('id', monthRunIds).eq('company_id', companyId) : stamp.eq('id', salaryRunId))

  // 10. Emit agi.generated (best-effort: never block the success path).
  try {
    await eventBus.emit({
      type: 'agi.generated',
      payload: {
        agiId: agiDeclarationId,
        periodYear: agiPeriod.periodYear,
        periodMonth: agiPeriod.periodMonth,
        userId,
        companyId,
      },
    })
  } catch (err) {
    opLog.warn('agi.generated emit failed', err as Error)
  }

  // NOTE: generating the XML deliberately does NOT complete the
  // arbetsgivardeklaration deadline. SFL 26 kap. deems the obligation
  // satisfied only when the declaration has come in to Skatteverket; the
  // Skatteverket extension confirms the deadline on kvittens receipt
  // (agi-kvittens-reconcile), and manual filers tick it off themselves.
  // Completing here made a generated-but-never-filed AGI silently sail
  // past its statutory date.

  opLog.info('AGI declaration generated', {
    requestId,
    salaryRunId,
    agiDeclarationId,
    isCorrection,
    employeeCount: employeeData.length,
  })

  return {
    ok: true,
    xml: declaration.xml,
    agiDeclarationId,
    periodYear: agiPeriod.periodYear,
    periodMonth: agiPeriod.periodMonth,
    employeeCount: employeeData.length,
    isCorrection,
    totals,
    orgNumber: companyData.orgNumber,
  }
}
