/**
 * Deadline generator - creates tax deadlines based on company settings
 */

import { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { filesIncomeReturn, isEntityType } from '@/lib/company/entity-type'
import { ofLiveCompanies } from '@/lib/company/live-company'
import { fetchIncomeReturnAnswers, readIncomeReturnAnswer } from '@/lib/company/income-return-answer'
import { fetchVatByraanstand, readVatByraanstand } from '@/lib/company/vat-byraanstand'
import type { TaxDeadlineType, DeadlineStatus } from '@/types'
import { addDaysIso, stockholmYearMonth, todayIsoStockholm } from '@/lib/dates/iso'
import { AGI_RECEIPT_STATUSES } from '@/lib/deadlines/agi-filed'

const log = createLogger('deadline-generator')
import {
  fiscalYearEndKey,
  fiscalYearForDeadlines,
  fiscalYearsEndingIn,
  getApplicableDeadlineConfigs,
  helarsmomsDeadline,
  helarsmomsLaterDeadline,
  helarsmomsPeriodOf,
  type CompanySettingsForDeadlines,
  type DeadlineFiscalYear,
  type DeadlineInstance,
  type FiscalPeriodRowForDeadlines,
  type FiscalYearForDeadlines,
  type TaxAssessmentNoticeForDeadline,
} from './deadline-config'
import {
  fiscalYearsWithEuTrade,
  needsEuTradeEvidence,
  readEuTradeChecks,
  readLatestUndoneImports,
  readRecordedEuTradeYears,
  recordEuTradeChecks,
  withdrawEuTradeYear,
} from './fiscal-year-eu-trade'
import { adjustDeadlineToNextBankingDay } from './swedish-holidays'
import {
  skattekontoDecidedCharges,
  type SkattekontoDecidedCharges,
  type SkattekontoRowForDeadlines,
} from './skattekonto-decided-charges'
import { formatDateISO, parseDate } from '@/lib/calendar/utils'
import { FISCAL_YEAR_RE } from '@/lib/invariants/fiscal-year'

/**
 * Rolling generation horizons. Recurring skattekonto obligations (monthly
 * and quarterly filings) only generate ~6 months ahead: nobody acts on a
 * moms deadline 14 months out, and the rows just bury the near-term list.
 * Annual obligations keep 12 months so year-end planning still gets
 * warning. The daily backfill cron rolls the window forward: a row is
 * created once its due date enters the horizon.
 *
 * The same cutoff MUST apply in generateTaxDeadlinesForUser and
 * getExpectedUpcomingDeadlineKeys: if detection expected a row the
 * generator refuses to create, the nightly cron would regenerate (and
 * status-reset) the company every day forever.
 */
export const RECURRING_HORIZON_DAYS = 183
export const ANNUAL_HORIZON_DAYS = 365

/** Types on the recurring horizon; anything not listed defaults to annual. */
const RECURRING_HORIZON_TYPES = new Set<TaxDeadlineType>([
  'moms_monthly',
  'moms_quarterly',
  'f_skatt',
  'arbetsgivardeklaration',
  'skatteinbetalning',
  'periodisk_sammanstallning',
  'oss_quarterly',
  'ioss_monthly',
  'intrastat_monthly',
  'punktskatt_monthly',
])

function horizonEndFor(type: TaxDeadlineType, today: Date): Date {
  const days = RECURRING_HORIZON_TYPES.has(type)
    ? RECURRING_HORIZON_DAYS
    : ANNUAL_HORIZON_DAYS
  const end = new Date(today)
  end.setDate(end.getDate() + days)
  return end
}

/**
 * The years the generator dates and detection expects, as of `fromDate`:
 * last year, this year and the next. The monthly and quarterly configs are
 * keyed by the year of the period (generateDates), and a December or Q4
 * period falls due in the next calendar year (AGI and moms for December in
 * January and February). Without last year, every regeneration from 1 January
 * leaves them out of the set, and replace_system_tax_deadlines deletes their
 * pending rows while they are still ahead. The configs keyed by the year a
 * deadline falls due add nothing from last year but a notice's kvarskatt,
 * which is kept past its date as in any year; every other row already past
 * is skipped.
 */
export function deadlineWindowYears(fromDate: Date = new Date()): number[] {
  const year = stockholmYearMonth(fromDate).year
  return [year - 1, year, year + 1]
}

/**
 * Fields in company_settings that affect tax deadline generation
 */
export const TAX_RELEVANT_FIELDS = [
  'entity_type',
  'moms_period',
  'f_skatt',
  'preliminary_tax_monthly',
  'preliminary_tax_first_due_date',
  'vat_registered',
  'pays_salaries',
  'employer_registered',
  'employer_seasonal',
  'fiscal_year_start_month',
  'vat_taxable_base_over_40m',
  'vat_has_eu_trade',
  'vat_filing_method',
  'periodisk_sammanstallning_enabled',
  'periodisk_sammanstallning_period',
  'periodisk_sammanstallning_filing_method',
  'kontrolluppgifter_enabled',
  'rot_rut_enabled',
  'oss_enabled',
  'ioss_enabled',
  'intrastat_enabled',
  'punktskatt_enabled',
  'fyllnadsinbetalning_enabled',
  'ink3_exempt_through',
  'income_return_required',
  'vat_byraanstand',
] as const

export const DEADLINE_SETTINGS_SELECT =
  'company_id, entity_type, moms_period, f_skatt, preliminary_tax_monthly, preliminary_tax_first_due_date, vat_registered, pays_salaries, employer_registered, employer_seasonal, fiscal_year_start_month, vat_taxable_base_over_40m, vat_has_eu_trade, vat_filing_method, periodisk_sammanstallning_enabled, periodisk_sammanstallning_period, periodisk_sammanstallning_filing_method, kontrolluppgifter_enabled, rot_rut_enabled, oss_enabled, ioss_enabled, intrastat_enabled, punktskatt_enabled, fyllnadsinbetalning_enabled' as const

export function hasTaxRelevantFields(body: Record<string, unknown>): boolean {
  return TAX_RELEVANT_FIELDS.some((field) => Object.prototype.hasOwnProperty.call(body, field))
}

export function toDeadlineSettings(
  settings: Partial<CompanySettingsForDeadlines>,
): CompanySettingsForDeadlines {
  if (!isEntityType(settings.entity_type)) {
    throw new Error('Company entity type is required to generate tax deadlines')
  }

  return {
    entity_type: settings.entity_type,
    moms_period: settings.moms_period ?? null,
    f_skatt: settings.f_skatt ?? true,
    preliminary_tax_monthly: settings.preliminary_tax_monthly ?? null,
    preliminary_tax_first_due_date: settings.preliminary_tax_first_due_date ?? null,
    vat_registered: settings.vat_registered ?? false,
    pays_salaries: settings.pays_salaries ?? false,
    employer_registered: settings.employer_registered ?? null,
    employer_seasonal: settings.employer_seasonal ?? false,
    fiscal_year_start_month: settings.fiscal_year_start_month ?? 1,
    vat_taxable_base_over_40m: settings.vat_taxable_base_over_40m ?? false,
    vat_has_eu_trade: settings.vat_has_eu_trade ?? false,
    vat_filing_method: settings.vat_filing_method ?? 'electronic',
    periodisk_sammanstallning_enabled: settings.periodisk_sammanstallning_enabled ?? false,
    periodisk_sammanstallning_period: settings.periodisk_sammanstallning_period ?? 'monthly',
    periodisk_sammanstallning_filing_method:
      settings.periodisk_sammanstallning_filing_method ?? 'electronic',
    kontrolluppgifter_enabled: settings.kontrolluppgifter_enabled ?? false,
    rot_rut_enabled: settings.rot_rut_enabled ?? false,
    rot_rut_payment_years: settings.rot_rut_payment_years,
    oss_enabled: settings.oss_enabled ?? false,
    ioss_enabled: settings.ioss_enabled ?? false,
    intrastat_enabled: settings.intrastat_enabled ?? false,
    punktskatt_enabled: settings.punktskatt_enabled ?? false,
    fyllnadsinbetalning_enabled: settings.fyllnadsinbetalning_enabled ?? false,
    // Undefined (a row read without the column) stays undefined, so the
    // generator reads it (fetchInk3ExemptThrough, readIncomeReturnAnswer,
    // readVatByraanstand).
    ink3_exempt_through: settings.ink3_exempt_through,
    income_return_required: settings.income_return_required,
    vat_byraanstand: settings.vat_byraanstand,
    tax_assessment_notices: settings.tax_assessment_notices,
    skattekonto_charges: settings.skattekonto_charges,
    fiscal_years: settings.fiscal_years,
    salaried_employee_since: settings.salaried_employee_since,
    eu_trade_fiscal_year_ends: settings.eu_trade_fiscal_year_ends,
  }
}

/**
 * Every company's (or one company's) earliest employment_start among active
 * employees with a monthly salary or hourly rate set: the employer evidence
 * isAgiEmployer reads while neither employer flag is attested
 * (CompanySettingsForDeadlines.salaried_employee_since). "Active" is
 * is_active alone, as everywhere else (lib/agent/composer/employee-facts.ts):
 * deactivation sets it false. One paginated query for every company when
 * companyId is omitted (cron paths).
 */
async function fetchSalariedEmployeeSince(
  supabase: SupabaseClient,
  companyId?: string,
): Promise<Map<string, string>> {
  const rows = await fetchAllRows<{
    company_id: string
    employment_start: string | null
    monthly_salary: number | string | null
    hourly_rate: number | string | null
  }>(({ from, to }) => {
    let query = supabase
      .from('employees')
      .select('company_id, employment_start, monthly_salary, hourly_rate')
      .eq('is_active', true)
    if (companyId) query = query.eq('company_id', companyId)
    return query.order('id', { ascending: true }).range(from, to)
  })
  const since = new Map<string, string>()
  for (const row of rows) {
    const salaried = Number(row.monthly_salary ?? 0) > 0 || Number(row.hourly_rate ?? 0) > 0
    if (!salaried || !row.employment_start) continue
    const current = since.get(row.company_id)
    if (!current || row.employment_start < current) since.set(row.company_id, row.employment_start)
  }
  return since
}

/** Only an unattested company reads the employee evidence (isAgiEmployer). */
function needsEmployeeEvidence(settings: Partial<CompanySettingsForDeadlines>): boolean {
  return settings.employer_registered == null && !settings.pays_salaries
}

async function hydrateSalariedEmployeeSince(
  supabase: SupabaseClient,
  settingsRows: DeadlineSettingsRow[],
): Promise<DeadlineSettingsRow[]> {
  const byCompany = await fetchSalariedEmployeeSince(supabase)
  return settingsRows.map((settings) => ({
    ...settings,
    salaried_employee_since: byCompany.get(settings.company_id) ?? null,
  }))
}

/**
 * Every company's fiscal_periods (or one company's), grouped by company: the
 * räkenskapsår the yearly deadlines are computed from
 * (CompanySettingsForDeadlines.fiscal_years). One paginated query for every
 * company when companyId is omitted (cron paths).
 */
async function fetchFiscalYears(
  supabase: SupabaseClient,
  companyId?: string,
): Promise<Map<string, FiscalYearForDeadlines[]>> {
  const rows = await fetchAllRows<FiscalPeriodRowForDeadlines & { company_id: string }>(
    ({ from, to }) => {
      let query = supabase
        .from('fiscal_periods')
        .select('company_id, name, period_start, period_end')
      if (companyId) query = query.eq('company_id', companyId)
      return query.order('id', { ascending: true }).range(from, to)
    },
  )
  const byCompany = new Map<string, FiscalYearForDeadlines[]>()
  for (const row of rows) {
    const current = byCompany.get(row.company_id) ?? []
    current.push(fiscalYearForDeadlines(row))
    byCompany.set(row.company_id, current)
  }
  return byCompany
}

async function hydrateFiscalYears(
  supabase: SupabaseClient,
  settingsRows: DeadlineSettingsRow[],
  companyId?: string,
): Promise<DeadlineSettingsRow[]> {
  const byCompany = await fetchFiscalYears(supabase, companyId)
  return settingsRows.map((settings) => ({
    ...settings,
    fiscal_years: byCompany.get(settings.company_id) ?? [],
  }))
}

/** Every company's recorded EU-trade years (CompanySettingsForDeadlines.eu_trade_fiscal_year_ends), in one read. */
async function hydrateRecordedEuTradeYears(
  supabase: SupabaseClient,
  settingsRows: DeadlineSettingsRow[],
): Promise<DeadlineSettingsRow[]> {
  const { byCompany } = await readRecordedEuTradeYears(supabase)
  return settingsRows.map((settings) => ({
    ...settings,
    eu_trade_fiscal_year_ends: byCompany.get(settings.company_id) ?? [],
  }))
}

interface TaxAssessmentNoticeRow {
  id: string
  company_id: string
  decision_type: 'final' | 'reassessment'
  payment_due_date: string
  fiscal_periods: { name: string } | Array<{ name: string }> | null
}

async function fetchActiveTaxAssessmentNotices(
  supabase: SupabaseClient,
  companyId?: string,
): Promise<TaxAssessmentNoticeRow[]> {
  return fetchAllRows<TaxAssessmentNoticeRow>(({ from, to }) => {
    let query = supabase
      .from('tax_assessment_notices')
      .select('id, company_id, decision_type, payment_due_date, fiscal_periods(name)')
      .is('archived_at', null)
      .order('id', { ascending: true })
      .range(from, to)

    if (companyId) query = query.eq('company_id', companyId)
    return query
  })
}

function toDeadlineNotice(row: TaxAssessmentNoticeRow): TaxAssessmentNoticeForDeadline {
  const fiscalPeriod = Array.isArray(row.fiscal_periods)
    ? row.fiscal_periods[0]
    : row.fiscal_periods
  return {
    id: row.id,
    fiscalPeriodName: fiscalPeriod?.name ?? '',
    decisionType: row.decision_type,
    paymentDueDate: row.payment_due_date,
  }
}

async function hydrateTaxAssessmentNotices(
  supabase: SupabaseClient,
  settingsRows: DeadlineSettingsRow[],
): Promise<DeadlineSettingsRow[]> {
  const notices = await fetchActiveTaxAssessmentNotices(supabase)
  const byCompany = new Map<string, TaxAssessmentNoticeForDeadline[]>()
  for (const notice of notices) {
    const current = byCompany.get(notice.company_id) ?? []
    current.push(toDeadlineNotice(notice))
    byCompany.set(notice.company_id, current)
  }
  return settingsRows.map((settings) => ({
    ...settings,
    tax_assessment_notices: byCompany.get(settings.company_id) ?? [],
  }))
}

/**
 * Every company's (or one company's) skattekonto rows the deadlines read
 * (CompanySettingsForDeadlines.skattekonto_charges): Skatteverket's kommande
 * transaktioner, and the rows booked from `todayIso` on, so a charge booked on
 * its own förfallodag keeps that day's row. Both are rows on Skatteverket's
 * side: a Kronofogden-only row (lib/skatteverket/skattekonto-open-rows.ts) is
 * no charge. Grouped by company and read into the decided charges; a company
 * without rows gets empty lists.
 */
async function fetchSkattekontoCharges(
  supabase: SupabaseClient,
  todayIso: string,
  companyId?: string,
): Promise<Map<string, SkattekontoDecidedCharges>> {
  const rows = await fetchAllRows<SkattekontoRowForDeadlines & { company_id: string }>(({ from, to }) => {
    let query = supabase
      .from('skattekonto_transactions')
      .select('company_id, status, transaktionsdatum, forfallodatum, ranteberakningsdatum, transaktionstext, belopp_skatteverket')
      .or(`status.eq.upcoming,and(status.eq.booked,transaktionsdatum.gte.${todayIso})`)
    if (companyId) query = query.eq('company_id', companyId)
    return query.order('id', { ascending: true }).range(from, to)
  })
  const rowsByCompany = new Map<string, SkattekontoRowForDeadlines[]>()
  for (const row of rows) {
    const companyRows = rowsByCompany.get(row.company_id)
    if (companyRows) companyRows.push(row)
    else rowsByCompany.set(row.company_id, [row])
  }
  const byCompany = new Map<string, SkattekontoDecidedCharges>()
  for (const [id, companyRows] of rowsByCompany) byCompany.set(id, skattekontoDecidedCharges(companyRows, todayIso))
  return byCompany
}

const NO_SKATTEKONTO_CHARGES: SkattekontoDecidedCharges = { kvarskatt: [], fSkatt: [] }

async function hydrateSkattekontoCharges(
  supabase: SupabaseClient,
  settingsRows: DeadlineSettingsRow[],
): Promise<DeadlineSettingsRow[]> {
  const byCompany = await fetchSkattekontoCharges(supabase, todayIsoStockholm())
  return settingsRows.map((settings) => ({
    ...settings,
    skattekonto_charges: byCompany.get(settings.company_id) ?? NO_SKATTEKONTO_CHARGES,
  }))
}

/**
 * Every company's (or one company's) befrielse from särskild uppgift
 * (company_settings.ink3_exempt_through), only where one is stored. Read
 * apart from DEADLINE_SETTINGS_SELECT so a database without the column yet
 * (the minutes between deploy and migration, 42703) reads as no decision
 * instead of failing every company's deadlines.
 */
async function fetchInk3ExemptThrough(
  supabase: SupabaseClient,
  companyId?: string,
): Promise<Map<string, string>> {
  let rows: Array<{ company_id: string; ink3_exempt_through: string | null }>
  try {
    rows = await fetchAllRows<{ company_id: string; ink3_exempt_through: string | null }>(({ from, to }) => {
      let query = supabase
        .from('company_settings')
        .select('company_id, ink3_exempt_through')
        .not('ink3_exempt_through', 'is', null)
      if (companyId) query = query.eq('company_id', companyId)
      return query.order('company_id', { ascending: true }).range(from, to)
    })
  } catch (err) {
    if ((err as { code?: string }).code === '42703') return new Map()
    throw err
  }
  const byCompany = new Map<string, string>()
  for (const row of rows) {
    if (row.ink3_exempt_through) byCompany.set(row.company_id, row.ink3_exempt_through)
  }
  return byCompany
}

async function hydrateInk3ExemptThrough(
  supabase: SupabaseClient,
  settingsRows: DeadlineSettingsRow[],
): Promise<DeadlineSettingsRow[]> {
  const byCompany = await fetchInk3ExemptThrough(supabase)
  return settingsRows.map((settings) => ({
    ...settings,
    ink3_exempt_through: byCompany.get(settings.company_id) ?? null,
  }))
}

/** Every company's answer whether it files an inkomstdeklaration (CompanySettingsForDeadlines.income_return_required), in one read. */
async function hydrateIncomeReturnRequired(
  supabase: SupabaseClient,
  settingsRows: DeadlineSettingsRow[],
): Promise<DeadlineSettingsRow[]> {
  const byCompany = await fetchIncomeReturnAnswers(supabase)
  return settingsRows.map((settings) => ({
    ...settings,
    income_return_required: byCompany.get(settings.company_id) ?? null,
  }))
}

/** Every company's byråanstånd for its helårsmoms (CompanySettingsForDeadlines.vat_byraanstand), in one read. */
async function hydrateVatByraanstand(
  supabase: SupabaseClient,
  settingsRows: DeadlineSettingsRow[],
): Promise<DeadlineSettingsRow[]> {
  const byCompany = await fetchVatByraanstand(supabase)
  return settingsRows.map((settings) => ({
    ...settings,
    vat_byraanstand: byCompany.get(settings.company_id) ?? null,
  }))
}

/**
 * Decide whether a settings save should (re)generate tax deadlines.
 *
 * Regenerate when a tax-relevant field changed OR when the company has no
 * system-generated deadlines yet. The second case is the common one: tax
 * settings are filled at onboarding, so a later save with no tax-field change
 * used to skip generation entirely and the deadlines page stayed empty even
 * though the settings were "filled in". Backfilling an empty set is safe: there
 * is no existing status/progress to clobber.
 */
export function shouldRegenerateTaxDeadlines(
  taxFieldsChanged: boolean,
  existingSystemDeadlineCount: number
): boolean {
  return taxFieldsChanged || existingSystemDeadlineCount === 0
}

/**
 * What a regenerated system deadline inherits from the row it replaces.
 *
 * Regeneration deletes and reinserts, so anything not carried across here is
 * silently discarded. ONE rule decides the split, not a list of special
 * cases: **the generator owns what the statute decides, the row owns every
 * mark a person put on it.** The template decides which obligation this is,
 * what it is called, when it falls due and which report it opens; the notes,
 * the clock time, the priority flag and the manually advanced status are the
 * user's, and they survive.
 *
 * Inherited (user-owned or system state):
 * - `notes`, `due_time`, `customer_id`: the generator never writes these, so
 *   a non-null value can only have come from the deadline editor.
 * - `priority`: the editor's only other non-statutory field.
 * - `status` + `status_changed_at`: only when the stored status is one a
 *   human set (see MANUAL_STATUSES); the date-derived ones are recomputed.
 *
 * Deliberately NOT inherited, so a corrected template still reaches rows
 * nobody touched:
 * - `title`, `due_date`: statutory. A law change, a schedule fix or a
 *   banking-day correction must propagate. `due_date` additionally forms the
 *   backfill identity (`type:period:due_date`), so a preserved divergent date
 *   would make findSettingsMissingUpcomingDeadlines flag the company on every
 *   cron run without ever converging.
 * - `deadline_type`: the backfill query filters on `deadline_type = 'tax'`.
 * - `linked_report_type`, `linked_report_period`, `tax_assessment_notice_id`:
 *   derived from the obligation, no user surface writes them.
 * - `reminder_offsets`: template data today, because no surface lets a user
 *   change it. Move it into the inherited set the day one does.
 * - `user_id`: system deadlines are company-owned; migration
 *   20260704100000 made the column nullable precisely so the generator can
 *   leave it unset.
 *
 * The schema cannot distinguish "the user edited this field" from "the
 * template changed under an untouched row" for the statutory columns: nothing
 * records the template's value at creation time, and the `deadlines_updated_at`
 * trigger bumps `updated_at` on every automatic status sweep too. Rather than
 * guess, the statutory columns always take the template value, which is the
 * conservative choice for a compliance surface: a stale filing date is a
 * missed filing, a lost title edit is cosmetic.
 */
// due_date is read, never inherited: once a helårsmoms period's earlier date
// has passed, its open row's date decides where it stays (helarsmomsSettledByOpenRows).
const SUPERSEDED_ROW_SELECT =
  'tax_deadline_type, tax_period, due_date, status, status_changed_at, notes, due_time, priority, customer_id' as const

interface SupersededDeadlineRow {
  tax_deadline_type: string | null
  tax_period: string | null
  due_date: string | null
  status: DeadlineStatus | null
  status_changed_at: string | null
  notes: string | null
  due_time: string | null
  priority: 'critical' | 'important' | 'normal' | null
  customer_id: string | null
}

/**
 * Statuses only a human sets. `upcoming`, `action_needed` and `overdue` are
 * derived from the due date by the nightly status engine, so a replacement
 * row recomputes them; these three represent work the user reported and are
 * carried across. (`confirmed` also sets `is_completed`, so such a row is
 * never replaced in the first place; it is listed for completeness.)
 */
const MANUAL_STATUSES = new Set<DeadlineStatus>(['in_progress', 'submitted', 'confirmed'])

/**
 * The AGI periods of `years` already filed at Skatteverket, keyed like the
 * generator's rows (`arbetsgivardeklaration:YYYY-MM`), each with the earliest
 * filing moment known (`now` when none is recorded). Filed means the period
 * has a kvittens (agi_kvittenser) or its declaration carries one
 * (AGI_RECEIPT_STATUSES). The earliest filing is the one that met the
 * deadline: a correction filed later does not move it.
 *
 * The generator reads this because every filing signal (the kvittens
 * reconcile through completeTaxDeadline) only completes a row that already
 * exists. A company that files before it has any AGI deadline, typically a
 * new company's first AGI, got the filed period created open afterwards and
 * nothing ever completed it (#201). Reading the filing here, where the row
 * is born, makes the order irrelevant. (VAT closes the same gap at the other
 * end: recording a moms filing creates the period's missing row completed,
 * lib/vat/filing-record-store.ts.)
 */
async function fetchFiledAgiPeriods(
  supabase: SupabaseClient,
  companyId: string,
  years: number[],
  now: string,
): Promise<Map<string, string>> {
  const [kvittenser, declarations] = await Promise.all([
    fetchAllRows<{ period_year: number; period_month: number; signerad_tid: string | null; recorded_at: string }>(
      ({ from, to }) =>
        supabase
          .from('agi_kvittenser')
          .select('period_year, period_month, signerad_tid, recorded_at')
          .eq('company_id', companyId)
          .in('period_year', years)
          .order('id', { ascending: true })
          .range(from, to),
    ),
    fetchAllRows<{ period_year: number; period_month: number; submitted_at: string | null }>(({ from, to }) =>
      supabase
        .from('agi_declarations')
        .select('period_year, period_month, submitted_at')
        .eq('company_id', companyId)
        .in('period_year', years)
        .in('status', [...AGI_RECEIPT_STATUSES])
        .order('id', { ascending: true })
        .range(from, to),
    ),
  ])

  const filedAt = new Map<string, string>()
  const record = (year: number, month: number, at: string) => {
    const key = `arbetsgivardeklaration:${year}-${String(month).padStart(2, '0')}`
    const current = filedAt.get(key)
    if (!current || Date.parse(at) < Date.parse(current)) filedAt.set(key, at)
  }
  // signerad_tid is Skatteverket's signing moment; recorded_at, when it is
  // missing, is when the receipt was read (an upper bound).
  for (const row of kvittenser) record(row.period_year, row.period_month, row.signerad_tid ?? row.recorded_at)
  for (const row of declarations) record(row.period_year, row.period_month, row.submitted_at ?? now)
  return filedAt
}

/**
 * Generate all tax deadlines for a user based on their company settings
 */
export async function generateTaxDeadlinesForUser(
  supabase: SupabaseClient,
  companyId: string,
  settings: CompanySettingsForDeadlines,
  years: number[] = []
): Promise<{ created: number; deleted: number }> {
  if (settings.tax_assessment_notices === undefined) {
    const notices = await fetchActiveTaxAssessmentNotices(supabase, companyId)
    settings = {
      ...settings,
      tax_assessment_notices: notices.map(toDeadlineNotice),
    }
  }

  // The kvarskatt and debiterad preliminärskatt Skatteverket has decided, on
  // the synced skattekonto (DEADLINES-02): a kvarskatt nobody typed still
  // gets its row, and the rows state Skatteverket's amounts.
  if (settings.skattekonto_charges === undefined) {
    const charges = await fetchSkattekontoCharges(supabase, todayIsoStockholm(), companyId)
    settings = { ...settings, skattekonto_charges: charges.get(companyId) ?? NO_SKATTEKONTO_CHARGES }
  }

  // A befrielse from särskild uppgift only removes INK3 rows: read only for
  // a form that files INK3.
  if (settings.ink3_exempt_through === undefined) {
    const filesInk3 = isEntityType(settings.entity_type) && filesIncomeReturn(settings.entity_type) === 'INK3'
    settings = {
      ...settings,
      ink3_exempt_through: filesInk3
        ? (await fetchInk3ExemptThrough(supabase, companyId)).get(companyId) ?? null
        : null,
    }
  }

  // Whether the förening files an inkomstdeklaration dates its helårsmoms and
  // names its INK3 row (answeredIncomeReturn): read only for a form whose
  // duty depends on its income.
  if (settings.income_return_required === undefined) {
    settings = {
      ...settings,
      income_return_required: await readIncomeReturnAnswer(supabase, companyId, settings.entity_type),
    }
  }

  // An enskild firma's byråanstånd moves its helårsmoms to 26 June
  // (SFL 36 kap. 6 §): read only for the form whose helårsmoms it can move.
  if (settings.vat_byraanstand === undefined) {
    settings = { ...settings, vat_byraanstand: await readVatByraanstand(supabase, companyId, settings.entity_type) }
  }

  // The company's real räkenskapsår decide the yearly deadlines (and, for a
  // company whose first year starts mid-month, where its periods begin).
  if (settings.fiscal_years === undefined) {
    const fiscalYears = await fetchFiscalYears(supabase, companyId)
    settings = { ...settings, fiscal_years: fiscalYears.get(companyId) ?? [] }
  }

  // An active employee with a salary makes an unattested company an employer
  // for the AGI rows (isAgiEmployer, crm#1790). Read only when it can matter.
  if (settings.salaried_employee_since === undefined) {
    const since = needsEmployeeEvidence(settings)
      ? (await fetchSalariedEmployeeSince(supabase, companyId)).get(companyId) ?? null
      : null
    settings = { ...settings, salaried_employee_since: since }
  }

  // A helårsmoms period whose books showed EU trade takes the earlier
  // date, as the setting would give it (vat_eu_trade_fiscal_years,
  // alignYearlyVatDeadlinesWithBooks). Read only when it can matter.
  if (settings.eu_trade_fiscal_year_ends === undefined) {
    const recorded = needsEuTradeEvidence(settings)
      ? (await readRecordedEuTradeYears(supabase, companyId)).byCompany.get(companyId) ?? []
      : []
    settings = { ...settings, eu_trade_fiscal_year_ends: recorded }
  }

  // Recurring deadlines use the current rolling window. Explicit tax notices
  // also include their own due-date years so a newly entered overdue notice is
  // represented instead of disappearing only because its exact date has passed.
  if (years.length === 0) {
    const noticeYears = (settings.tax_assessment_notices ?? [])
      .map((notice) => Number(notice.paymentDueDate.slice(0, 4)))
      .filter(Number.isInteger)
    years = Array.from(new Set([...deadlineWindowYears(), ...noticeYears]))
  }

  // The begäran deadline is data-dependent: a row for year Y only exists
  // when Y has paid deduction invoices (ROT/RUT per Lag 2009:194 8 §, and
  // grön teknik, which has the same 31 January rule; payment dates). The
  // query below is kind-agnostic (deduction_total > 0), so grön teknik years
  // count too. Resolve the payment years here, in the one place that inserts
  // and deletes rows, so every generation path agrees. Callers that pass
  // pure settings (backfill detection) leave the field undefined and simply
  // never expect rot_rut_begaran rows.
  if (settings.rot_rut_enabled && settings.rot_rut_payment_years === undefined) {
    const rotRutRows = await fetchAllRows<{ paid_at: string | null }>(({ from, to }) =>
      supabase
        .from('invoices')
        .select('paid_at')
        .eq('company_id', companyId)
        .gt('deduction_total', 0)
        .not('paid_at', 'is', null)
        .order('id', { ascending: true })
        .range(from, to),
    )
    settings = {
      ...settings,
      rot_rut_payment_years: Array.from(
        new Set(
          rotRutRows
            .filter((row) => row.paid_at)
            .map((row) => Number(String(row.paid_at).slice(0, 4))),
        ),
      ),
    }
  }

  // Get applicable deadline configs based on settings
  const applicableConfigs = getApplicableDeadlineConfigs(settings)

  const todayIso = todayIsoStockholm()
  const today = parseDate(todayIso)
  const endDate = `${Math.max(...years) + 1}-12-31`

  // Completed deadlines represent real filing progress and dismissed
  // deadlines represent an explicit opt-out; preserve both and do not create
  // a second pending row for the same obligation. The window starts a year
  // before the earliest generated year, NOT today: a completed row can carry
  // a superseded due date that already passed while the current statutory
  // date is still ahead, and filtering on today would resurrect a pending
  // row for an obligation the user already filed.
  const completedFloor = `${Math.min(...years) - 1}-01-01`
  const { data: preservedRows, error: preservedRowsError } = await supabase
    .from('deadlines')
    .select('tax_deadline_type, tax_period')
    .eq('company_id', companyId)
    .eq('source', 'system')
    .or('is_completed.eq.true,dismissed_at.not.is.null')
    .gte('due_date', completedFloor)

  if (preservedRowsError) {
    log.error('Error fetching completed/dismissed deadlines:', preservedRowsError)
    throw preservedRowsError
  }

  const completedKeys = new Set(
    (preservedRows ?? []).map(
      (row: { tax_deadline_type: string | null; tax_period: string | null }) =>
        `${row.tax_deadline_type}:${row.tax_period}`,
    ),
  )

  // Everything the user (or the status flow) put on the rows about to be
  // replaced, keyed by the same tax_deadline_type:tax_period identity the
  // completed/dismissed check uses. See SUPERSEDED_ROW_SELECT for the rule.
  const { data: supersededRows, error: supersededError } = await supabase
    .from('deadlines')
    .select(SUPERSEDED_ROW_SELECT)
    .eq('company_id', companyId)
    .eq('source', 'system')
    .eq('is_completed', false)
    .is('dismissed_at', null)

  if (supersededError) {
    log.error('Error fetching superseded deadlines:', supersededError)
    throw supersededError
  }

  const supersededByKey = new Map<string, SupersededDeadlineRow>()
  for (const row of (supersededRows ?? []) as SupersededDeadlineRow[]) {
    supersededByKey.set(`${row.tax_deadline_type}:${row.tax_period}`, row)
  }

  // Once a helårsmoms period's earlier date has passed, its open row stays
  // where it is, whatever the EU-trade answer says now.
  settings = {
    ...settings,
    helarsmoms_settled: helarsmomsSettledByOpenRows(
      settings,
      (supersededRows ?? []) as SupersededDeadlineRow[],
      todayIso,
    ),
  }

  const nowIso = new Date().toISOString()

  // A period already filed at Skatteverket is created completed, keyed like
  // completedKeys. Read only when the company has AGI deadlines at all.
  const filedAtByKey = applicableConfigs.some((config) => config.type === 'arbetsgivardeklaration')
    ? await fetchFiledAgiPeriods(supabase, companyId, years, nowIso)
    : new Map<string, string>()

  // Generate new deadlines. Every row carries the identical key set: a
  // PostgREST bulk insert rejects objects whose keys differ (PGRST102), so
  // inherited columns are always present, null when there is nothing to
  // inherit.
  const deadlines: Array<{
    company_id: string
    title: string
    due_date: string
    due_time: string | null
    deadline_type: 'tax'
    priority: 'critical' | 'important' | 'normal'
    is_completed: boolean
    completed_at: string | null
    source: 'system'
    status: DeadlineStatus
    status_changed_at: string
    notes: string | null
    customer_id: string | null
    tax_deadline_type: TaxDeadlineType
    tax_period: string
    linked_report_type: string | null
    linked_report_period: Record<string, unknown> | null
    reminder_offsets: number[]
    is_auto_generated: boolean
    tax_assessment_notice_id: string | null
  }> = []

  for (const config of applicableConfigs) {
    const horizonEnd = horizonEndFor(config.type, today)
    for (const year of years) {
      const instances = config.generateDates(year, settings)

      for (const instance of instances) {
        // Create the raw deadline date
        const rawDate = new Date(instance.year, instance.month, instance.day)

        // Adjust for banking days (skip weekends and holidays). EU-law
        // deadlines (OSS/IOSS) opt out: their dates stand on weekends.
        const adjustedDate = config.skipBankingDayAdjustment
          ? rawDate
          : adjustDeadlineToNextBankingDay(rawDate)
        const dueDate = formatDateISO(adjustedDate)

        // Skip if the deadline is in the past. A notice's kvarskatt is kept:
        // one entered after its payment date must still show. Its old row
        // lies before the window, so the replacement removes it by notice
        // (replace_system_tax_deadlines, migration 20261121111517).
        if (adjustedDate < today && !instance.taxAssessmentNoticeId) {
          continue
        }

        // Skip rows beyond the rolling horizon; the daily backfill creates
        // them once they come into view.
        if (adjustedDate > horizonEnd) {
          continue
        }

        const deadlineKey = `${config.type}:${instance.period}`
        if (completedKeys.has(deadlineKey)) {
          continue
        }

        // The row this one replaces, if any: its user-owned columns and its
        // manually reported progress carry across (see SUPERSEDED_ROW_SELECT).
        const superseded = supersededByKey.get(deadlineKey)

        // A period Skatteverket already has a filing for is born completed,
        // with the status the kvittens path sets (completeTaxDeadline).
        const filedAt = filedAtByKey.get(deadlineKey)
        const filed = filedAt !== undefined

        // Determine initial status based on days until deadline, keeping a
        // manually reported status from the row being replaced.
        const daysUntil = Math.ceil((adjustedDate.getTime() - today.getTime()) / (1000 * 60 * 60 * 24))
        const keepsManualStatus =
          !filed && superseded?.status != null && MANUAL_STATUSES.has(superseded.status)
        const status: DeadlineStatus = filed
          ? 'confirmed'
          : keepsManualStatus
            ? superseded!.status!
            : daysUntil <= 14 ? 'action_needed' : 'upcoming'

        // Generate title from template
        const title = config.titleTemplate.replace('{periodLabel}', instance.periodLabel)

        // Create linked report period data
        const linkedReportPeriod = createLinkedReportPeriod(instance, config.type)

        deadlines.push({
          company_id: companyId,
          title,
          due_date: dueDate,
          due_time: superseded?.due_time ?? null,
          deadline_type: 'tax',
          priority: superseded?.priority ?? config.priority,
          is_completed: filed,
          completed_at: filedAt ?? null,
          source: 'system',
          status,
          // Only meaningful alongside a carried status; a recomputed status
          // changed just now.
          status_changed_at: (keepsManualStatus ? superseded!.status_changed_at : null) ?? nowIso,
          notes: superseded?.notes ?? null,
          customer_id: superseded?.customer_id ?? null,
          tax_deadline_type: config.type,
          tax_period: instance.period,
          linked_report_type: config.linkedReportType,
          linked_report_period: linkedReportPeriod,
          reminder_offsets: [14, 7, 1, 0],
          is_auto_generated: true,
          tax_assessment_notice_id: instance.taxAssessmentNoticeId ?? null,
        })
      }
    }
  }

  const uniqueDeadlines = Array.from(
    new Map(
      deadlines.map((deadline) => [
        `${deadline.tax_deadline_type}:${deadline.tax_period}`,
        deadline,
      ]),
    ).values(),
  )

  // The new set replaces the old one in one transaction, under a per-company
  // lock (replace_system_tax_deadlines, migrations 20261113020219 and
  // 20261121111517): the rows are inserted, then every other pending system
  // row in the window is deleted, and every other pending row of a notice the
  // set has a row for, wherever its date falls. A failed insert leaves the
  // previous deadlines intact, and two regenerations that overlap (a settings
  // save racing the nightly repair) run one after the other, so the company
  // always holds one whole set. As two separate statements each deleted the
  // other's freshly inserted rows.
  //
  // Dismissed rows survive the delete: deleting one would erase the opt-out
  // and let the next regeneration recreate the obligation as a fresh pending
  // row.
  //
  // An obligation the settings no longer produce is deleted even when the
  // user had edited it. Its notes go with it, and that is the right trade:
  // the settings change is the user's own explicit statement that the
  // obligation does not apply, and a deadlines page that keeps showing a
  // momsdeklaration to a company that deregistered from moms is worse than a
  // lost note. Notes on obligations that still apply survive, which is the
  // case this preservation is about; anything worth keeping past a settings
  // change belongs in a manual (source='user') deadline, which the generator
  // never touches.
  const { data: replaced, error: replaceError } = await supabase.rpc('replace_system_tax_deadlines', {
    p_company_id: companyId,
    p_rows: uniqueDeadlines,
    p_from: todayIso,
    p_to: endDate,
  })

  if (replaceError && (replaceError as { code?: string }).code === REPLACE_FUNCTION_NOT_DEPLOYED_CODE) {
    // Right after a deploy the database may not have the function yet. The
    // two statements are not safe against a second regeneration, which is
    // acceptable for those minutes and no longer: an error, said once per
    // process, so a fallback that keeps happening is seen.
    if (!replaceFallbackReported) {
      replaceFallbackReported = true
      log.error(
        'replace_system_tax_deadlines is not in the database; deadlines are replaced in two statements',
        replaceError,
        { companyId },
      )
    }
    return replaceDeadlinesInTwoStatements(supabase, companyId, uniqueDeadlines, todayIso, endDate)
  }
  if (replaceError) {
    log.error('Error replacing deadlines:', replaceError)
    throw replaceError
  }

  const counts = (Array.isArray(replaced) ? replaced[0] : replaced) as
    | { created?: number; deleted?: number }
    | null
    | undefined
  return {
    created: counts?.created ?? uniqueDeadlines.length,
    deleted: counts?.deleted ?? 0,
  }
}

/**
 * PostgREST's answer for a function its schema cache does not hold: the
 * migration has not run yet. Only this code means "not deployed": 42883 is
 * also what Postgres raises for a function or operator it cannot resolve
 * inside the body or a trigger it fires, and that is a failure to report,
 * not a reason to run the unsafe path.
 */
const REPLACE_FUNCTION_NOT_DEPLOYED_CODE = 'PGRST202'

/** Whether this process already reported the fallback. */
let replaceFallbackReported = false

/**
 * The replacement as it was before replace_system_tax_deadlines, kept for a
 * database that does not have the function yet: insert, then delete the
 * rest. Insert first, so a failed insert leaves the old set in place. Not
 * safe against a second regeneration of the same company running at the same
 * time, which is what the function is for.
 */
async function replaceDeadlinesInTwoStatements(
  supabase: SupabaseClient,
  companyId: string,
  uniqueDeadlines: Array<Record<string, unknown>>,
  todayIso: string,
  endDate: string,
): Promise<{ created: number; deleted: number }> {
  let newIds: string[] = []
  if (uniqueDeadlines.length > 0) {
    const { data: insertedData, error: insertError } = await supabase
      .from('deadlines')
      .insert(uniqueDeadlines)
      .select('id')

    if (insertError) {
      log.error('Error inserting deadlines:', insertError)
      throw insertError
    }
    newIds = (insertedData ?? []).map((d: { id: string }) => d.id)
  }

  // The window, and the old rows of a notice the new set has a row for
  // wherever they fall (a kvarskatt already past due), as the function does.
  // The ids went into a uuid column in the insert above, so they are safe
  // inside the filter string.
  const noticeIds = Array.from(new Set(
    uniqueDeadlines
      .map((row) => row.tax_assessment_notice_id)
      .filter((id): id is string => typeof id === 'string'),
  ))

  let deleteQuery = supabase
    .from('deadlines')
    .delete()
    .eq('company_id', companyId)
    .eq('source', 'system')
    .eq('is_completed', false)
    .is('dismissed_at', null)

  deleteQuery = noticeIds.length > 0
    ? deleteQuery.or(
        `and(due_date.gte.${todayIso},due_date.lte.${endDate}),tax_assessment_notice_id.in.(${noticeIds.join(',')})`,
      )
    : deleteQuery.gte('due_date', todayIso).lte('due_date', endDate)

  if (newIds.length > 0) {
    deleteQuery = deleteQuery.not('id', 'in', `(${newIds.join(',')})`)
  }

  const { data: deletedData, error: deleteError } = await deleteQuery.select('id')

  if (deleteError) {
    log.error('Error deleting existing deadlines:', deleteError)
    throw deleteError
  }

  return {
    created: uniqueDeadlines.length,
    deleted: deletedData?.length || 0,
  }
}

/**
 * Create linked report period object for navigation. Exported for the VAT
 * filing record (lib/vat/filing-record-store.ts), which builds the period's
 * deadline row itself when the company has none and must build it the same way.
 */
export function createLinkedReportPeriod(
  instance: DeadlineInstance,
  _type: TaxDeadlineType
): Record<string, unknown> | null {
  const period = instance.period

  // Parse the period string
  if (period.includes('-Q')) {
    // Quarterly: "2025-Q1"
    const [year, quarter] = period.split('-Q')
    return { year: parseInt(year), quarter: parseInt(quarter) }
  }

  if (period.includes('-') && period.length === 7) {
    // Monthly: "2025-01"
    const [year, month] = period.split('-')
    return { year: parseInt(year), month: parseInt(month) }
  }

  if (period.includes('/')) {
    // Fiscal year: "2024/2025"
    const [startYear, endYear] = period.split('/')
    return { startYear: parseInt(startYear), endYear: parseInt(endYear) }
  }

  // Annual: "2025"
  if (FISCAL_YEAR_RE.test(period)) {
    return { year: parseInt(period) }
  }

  return null
}

/**
 * Regenerate one company's tax deadlines, after a settings change, an import
 * or in the nightly repair.
 *
 * The recorded EU-trade years are read again once the rows are in place, and
 * when they changed the company is placed anew from its settings as they are
 * then: whoever records a year places its rows after that
 * (alignYearlyVatDeadlinesWithBooks), so a regeneration that read the years
 * before and wrote its rows after would leave the helårsmoms on the other
 * date. That second read is tried twice. Failing both times undoes nothing:
 * the rows are in place, and the nightly repair compares them with the
 * recorded years.
 */
export async function regenerateTaxDeadlinesForUser(
  supabase: SupabaseClient,
  companyId: string,
  newSettings: CompanySettingsForDeadlines
): Promise<{ created: number; deleted: number }> {
  const years = deadlineWindowYears()
  if (newSettings.eu_trade_fiscal_year_ends !== undefined || !needsEuTradeEvidence(newSettings)) {
    return generateTaxDeadlinesForUser(supabase, companyId, newSettings, years)
  }
  const readRecorded = async () =>
    (await readRecordedEuTradeYears(supabase, companyId)).byCompany.get(companyId) ?? []
  const recorded = await readRecorded()
  const placed = await generateTaxDeadlinesForUser(
    supabase,
    companyId,
    { ...newSettings, eu_trade_fiscal_year_ends: recorded },
    years,
  )
  const current = await readRecorded().catch(() => readRecorded()).catch((err) => {
    log.error('Recorded EU trade not read again after placing the deadlines; the nightly repair compares them:', err)
    return recorded
  })
  if (current.join() === recorded.join()) return placed
  const [settings] = await fetchAllDeadlineSettings(supabase, companyId)
  return settings ? regenerateTaxDeadlinesForUser(supabase, companyId, toDeadlineSettings(settings)) : placed
}

interface DeadlineSettingsRow extends Partial<CompanySettingsForDeadlines> {
  company_id: string
}

interface UpcomingDeadlineCompanyRow {
  id: string
  company_id: string
  tax_deadline_type: string | null
  tax_period: string | null
  due_date: string | null
  is_completed: boolean | null
  dismissed_at: string | null
}

// The due date is part of the identity: rows created by older schedule logic
// keep their type and period but carry a superseded statutory date, and the
// repair loop must treat those as missing so they get regenerated.
function deadlineIdentity(
  type: string | null,
  period: string | null,
  dueDate: string | null,
): string {
  return `${type}:${period}:${dueDate}`
}

// Completed and dismissed rows use the looser type:period identity (no due
// date): a filed or opted-out obligation is satisfied even when its stored
// date comes from a superseded schedule, and the generator never replaces
// either kind, so flagging them by date would make the repair loop re-run
// for the same company every day without ever converging.
function completedIdentity(type: string | null, period: string | null): string {
  return `${type}:${period}`
}

export function getExpectedUpcomingDeadlineKeys(
  settings: CompanySettingsForDeadlines,
  years: number[] = [],
  fromDate: Date = new Date(),
): Set<string> {
  if (years.length === 0) years = deadlineWindowYears(fromDate)

  const today = parseDate(todayIsoStockholm(fromDate))
  // Keyed by type:period, last one wins, exactly like the generator's own
  // de-duplication: two räkenskapsår ending in the same calendar year (a
  // re-laid year) can share a label, and expecting both dates while the
  // generator inserts one would flag the company every night.
  const keysByTypeAndPeriod = new Map<string, string>()

  for (const config of getApplicableDeadlineConfigs(settings)) {
    const horizonEnd = horizonEndFor(config.type, today)
    for (const year of years) {
      for (const instance of config.generateDates(year, settings)) {
        const rawDate = new Date(instance.year, instance.month, instance.day)
        const adjustedDate = config.skipBankingDayAdjustment
          ? rawDate
          : adjustDeadlineToNextBankingDay(rawDate)
        // Same window as the generator: past rows and rows beyond the
        // rolling horizon are never expected.
        if (adjustedDate >= today && adjustedDate <= horizonEnd) {
          keysByTypeAndPeriod.set(
            `${config.type}:${instance.period}`,
            deadlineIdentity(config.type, instance.period, formatDateISO(adjustedDate)),
          )
        }
      }
    }
  }

  return new Set(keysByTypeAndPeriod.values())
}

function groupRowsByCompany(rows: readonly UpcomingDeadlineCompanyRow[]): Map<string, UpcomingDeadlineCompanyRow[]> {
  const byCompany = new Map<string, UpcomingDeadlineCompanyRow[]>()
  for (const row of rows) byCompany.set(row.company_id, [...(byCompany.get(row.company_id) ?? []), row])
  return byCompany
}

/** Detection reads helarsmomsSettledByOpenRows from the same open rows the generator replaces. */
function withHelarsmomsSettled(
  settings: CompanySettingsForDeadlines,
  rows: readonly UpcomingDeadlineCompanyRow[],
  todayIso: string,
): CompanySettingsForDeadlines {
  const open = rows.filter((row) => !row.is_completed && !row.dismissed_at)
  return { ...settings, helarsmoms_settled: helarsmomsSettledByOpenRows(settings, open, todayIso) }
}

export function findSettingsMissingUpcomingDeadlines(
  settingsRows: DeadlineSettingsRow[],
  upcomingDeadlineRows: UpcomingDeadlineCompanyRow[],
  years: number[] = [],
  fromDate: Date = new Date(),
): DeadlineSettingsRow[] {
  const actualKeysByCompany = new Map<string, Set<string>>()
  const completedKeysByCompany = new Map<string, Set<string>>()
  const rowsByCompany = groupRowsByCompany(upcomingDeadlineRows)
  const todayIso = todayIsoStockholm(fromDate)
  for (const row of upcomingDeadlineRows) {
    const keys = actualKeysByCompany.get(row.company_id) ?? new Set<string>()
    keys.add(deadlineIdentity(row.tax_deadline_type, row.tax_period, row.due_date))
    actualKeysByCompany.set(row.company_id, keys)

    if (row.is_completed || row.dismissed_at) {
      const completed = completedKeysByCompany.get(row.company_id) ?? new Set<string>()
      completed.add(completedIdentity(row.tax_deadline_type, row.tax_period))
      completedKeysByCompany.set(row.company_id, completed)
    }
  }

  return settingsRows.filter((settings) => {
    try {
      const expectedKeys = getExpectedUpcomingDeadlineKeys(
        withHelarsmomsSettled(toDeadlineSettings(settings), rowsByCompany.get(settings.company_id) ?? [], todayIso),
        years,
        fromDate,
      )
      const actualKeys = actualKeysByCompany.get(settings.company_id) ?? new Set<string>()
      const completedKeys = completedKeysByCompany.get(settings.company_id) ?? new Set<string>()
      return Array.from(expectedKeys).some((key) => {
        if (actualKeys.has(key)) return false
        // key is `${type}:${period}:${dueDate}`; strip the date to compare
        // against the completed set (periods never contain a colon).
        const typeAndPeriod = key.slice(0, key.lastIndexOf(':'))
        return !completedKeys.has(typeAndPeriod)
      })
    } catch {
      // Include malformed settings so the repair loop logs the company-specific
      // generation error without aborting recovery for every other company.
      return true
    }
  })
}

/**
 * Types whose rows detection cannot predict from settings alone:
 * rot_rut_begaran exists only for years with paid deduction invoices, which
 * the generator reads from the invoices table and detection never loads.
 */
const UNPREDICTABLE_TYPES = new Set<string>(['rot_rut_begaran'])

/**
 * Companies holding a pending system deadline the generator would not create
 * today, the mirror of findSettingsMissingUpcomingDeadlines. Without it a row
 * for an obligation that never existed (a räkenskapsår that is not the
 * company's, a quarter before it was registered) stays on the deadlines page
 * and in the calendar feed after the schedule is fixed, because nothing ever
 * regenerates a company that is missing nothing.
 *
 * Only rows regeneration actually replaces count, so a flagged company stops
 * being flagged after one run: pending (not completed, not dismissed), due
 * from today through the end of the year after the window, and of a type
 * detection can predict.
 */
export function findSettingsWithStaleUpcomingDeadlines(
  settingsRows: DeadlineSettingsRow[],
  upcomingDeadlineRows: UpcomingDeadlineCompanyRow[],
  years: number[] = [],
  fromDate: Date = new Date(),
): DeadlineSettingsRow[] {
  const windowYears = years.length > 0 ? years : deadlineWindowYears(fromDate)
  const todayIso = todayIsoStockholm(fromDate)
  // The generator's delete window (generateTaxDeadlinesForUser's endDate).
  const windowEnd = `${Math.max(...windowYears) + 1}-12-31`

  const replaceableByCompany = new Map<string, UpcomingDeadlineCompanyRow[]>()
  for (const row of upcomingDeadlineRows) {
    if (row.is_completed || row.dismissed_at) continue
    if (!row.due_date || row.due_date < todayIso || row.due_date > windowEnd) continue
    if (row.tax_deadline_type && UNPREDICTABLE_TYPES.has(row.tax_deadline_type)) continue
    const rows = replaceableByCompany.get(row.company_id) ?? []
    rows.push(row)
    replaceableByCompany.set(row.company_id, rows)
  }

  const rowsByCompany = groupRowsByCompany(upcomingDeadlineRows)
  return settingsRows.filter((settings) => {
    const rows = replaceableByCompany.get(settings.company_id)
    if (!rows) return false
    try {
      const expectedKeys = getExpectedUpcomingDeadlineKeys(
        withHelarsmomsSettled(toDeadlineSettings(settings), rowsByCompany.get(settings.company_id) ?? [], todayIso),
        windowYears,
        fromDate,
      )
      return rows.some(
        (row) => !expectedKeys.has(deadlineIdentity(row.tax_deadline_type, row.tax_period, row.due_date)),
      )
    } catch {
      // Malformed settings are already returned by the missing-side check.
      return false
    }
  })
}

// Paginate: PostgREST silently caps a plain .select() at 1000 rows, which
// would leave companies beyond the cap without deadlines. Live companies only:
// an archived one took a share of the run's budget for rows nobody sees, and
// misses them if it is taken back, so the repair fills them in then.
async function fetchAllDeadlineSettings(supabase: SupabaseClient, companyId?: string): Promise<DeadlineSettingsRow[]> {
  return fetchAllRows<DeadlineSettingsRow>(({ from, to }) => {
    let query = ofLiveCompanies(
      supabase.from('company_settings').select(`${DEADLINE_SETTINGS_SELECT}, companies!inner(archived_at)`),
    )
    if (companyId) query = query.eq('company_id', companyId)
    return query.order('company_id', { ascending: true }).range(from, to)
  })
}

/** A time budget for a pass over many companies: no company is started after `deadline` (epoch ms). */
export interface DeadlinePassOptions {
  deadline?: number
}

function pastDeadline(options: DeadlinePassOptions): boolean {
  return options.deadline !== undefined && Date.now() >= options.deadline
}

/**
 * Generate tax deadlines for the new year for every company.
 *
 * One company at a time, so the pass stops starting companies at
 * `options.deadline` and counts the rest in `companiesNotReached`. Nothing
 * records a company as done: one that was not reached still lacks the rows
 * the horizon expects, so backfillMissingTaxDeadlines finds it on its next
 * run.
 */
export async function generateNewYearDeadlines(
  supabase: SupabaseClient,
  options: DeadlinePassOptions = {},
): Promise<{ usersProcessed: number; totalCreated: number; companiesNotReached: number }> {
  const allSettings = await hydrateRecordedEuTradeYears(
    supabase,
    await hydrateSalariedEmployeeSince(
      supabase,
      await hydrateFiscalYears(
        supabase,
        await hydrateSkattekontoCharges(
          supabase,
          await hydrateTaxAssessmentNotices(
            supabase,
            await hydrateVatByraanstand(
              supabase,
              await hydrateIncomeReturnRequired(
                supabase,
                await hydrateInk3ExemptThrough(supabase, await fetchAllDeadlineSettings(supabase)),
              ),
            ),
          ),
        ),
      ),
    ),
  )

  let usersProcessed = 0
  let totalCreated = 0
  let companiesNotReached = 0

  for (const [index, settings] of allSettings.entries()) {
    if (pastDeadline(options)) {
      companiesNotReached = allSettings.length - index
      break
    }
    try {
      const result = await generateTaxDeadlinesForUser(
        supabase,
        settings.company_id,
        toDeadlineSettings(settings),
        deadlineWindowYears(),
      )
      usersProcessed++
      totalCreated += result.created
    } catch (err) {
      log.error(`Error generating deadlines for company ${settings.company_id}:`, err)
    }
  }

  return { usersProcessed, totalCreated, companiesNotReached }
}

/**
 * Repair companies whose upcoming system tax deadlines are missing or carry
 * dates from superseded schedule logic.
 *
 * The rolling horizon flags every company with a recurring obligation on the
 * night a due date enters it, and the repairs run one company at a time
 * (2026-11-10: 175 s against a 300 s limit, median 6.6 s). So no repair is
 * started after `options.deadline`; the companies left are counted in
 * `companiesNotReached` and nothing marks them as done: they still miss rows,
 * so the next run finds them again, and the ones repaired tonight are no
 * longer in its way.
 */
export async function backfillMissingTaxDeadlines(
  supabase: SupabaseClient,
  options: DeadlinePassOptions = {},
): Promise<{
  companiesScanned: number
  companiesRepaired: number
  totalCreated: number
  companiesNotReached: number
}> {
  // Window starts a year back, not today: completed rows with a superseded
  // (already passed) due date must still count as satisfied, otherwise the
  // repair loop flags the company forever while the generator (correctly)
  // refuses to recreate a filed obligation. Matches the generator's own
  // completed-row floor for the window regeneration uses.
  const pastFloor = `${Math.min(...deadlineWindowYears()) - 1}-01-01`
  const [rawSettings, upcomingDeadlineRows] = await Promise.all([
    fetchAllDeadlineSettings(supabase),
    fetchAllRows<UpcomingDeadlineCompanyRow>(({ from, to }) =>
      supabase
        .from('deadlines')
        .select('id, company_id, tax_deadline_type, tax_period, due_date, is_completed, dismissed_at')
        .eq('source', 'system')
        .eq('deadline_type', 'tax')
        .gte('due_date', pastFloor)
        .order('id', { ascending: true })
        .range(from, to),
    ),
  ])
  // Fiscal years, the employee evidence, the recorded EU-trade years and the
  // skattekonto's decided charges must be hydrated here exactly as the
  // generator resolves them: if detection expected a räkenskapsår (an AGI
  // row, a helårsmoms date) the generator refuses to create, or missed one it
  // creates, the company would be regenerated every night. The charges are
  // also how a kvarskatt a sync brought in gets its row: detection expects it.
  const allSettings = await hydrateRecordedEuTradeYears(
    supabase,
    await hydrateSalariedEmployeeSince(
      supabase,
      await hydrateFiscalYears(
        supabase,
        await hydrateSkattekontoCharges(
          supabase,
          await hydrateTaxAssessmentNotices(
            supabase,
            await hydrateVatByraanstand(
              supabase,
              await hydrateIncomeReturnRequired(supabase, await hydrateInk3ExemptThrough(supabase, rawSettings)),
            ),
          ),
        ),
      ),
    ),
  )

  // Missing rows and rows the schedule no longer produces both need a
  // regeneration; one per company.
  const toRepair = new Map<string, DeadlineSettingsRow>()
  for (const settings of [
    ...findSettingsMissingUpcomingDeadlines(allSettings, upcomingDeadlineRows),
    ...findSettingsWithStaleUpcomingDeadlines(allSettings, upcomingDeadlineRows),
  ]) {
    toRepair.set(settings.company_id, settings)
  }
  let companiesRepaired = 0
  let totalCreated = 0
  let companiesNotReached = 0

  for (const [index, settings] of Array.from(toRepair.values()).entries()) {
    if (pastDeadline(options)) {
      companiesNotReached = toRepair.size - index
      break
    }
    try {
      // The recorded EU-trade years were read before the first company was
      // repaired, and an import finishing since may have recorded one: left
      // out here, they are read as they are now.
      const result = await regenerateTaxDeadlinesForUser(
        supabase,
        settings.company_id,
        toDeadlineSettings({ ...settings, eu_trade_fiscal_year_ends: undefined }),
      )
      companiesRepaired++
      totalCreated += result.created
    } catch (err) {
      log.error(`Error repairing deadlines for company ${settings.company_id}:`, err)
    }
  }

  return {
    companiesScanned: allSettings.length,
    companiesRepaired,
    totalCreated,
    companiesNotReached,
  }
}

/** needsEuTradeEvidence over a raw settings row, before toDeadlineSettings fills its defaults. */
function needsEuTradeEvidenceRow(row: DeadlineSettingsRow): boolean {
  return needsEuTradeEvidence({
    vat_registered: row.vat_registered ?? false,
    moms_period: row.moms_period ?? null,
    vat_has_eu_trade: row.vat_has_eu_trade ?? false,
  })
}

/** An instance's due date as the rows carry it: moved to the next banking day. */
function dueIso(instance: DeadlineInstance): string {
  return formatDateISO(adjustDeadlineToNextBankingDay(new Date(instance.year, instance.month, instance.day)))
}

/**
 * The helårsmoms periods whose EU-trade date has passed, keyed like
 * eu_trade_fiscal_year_ends, with the EU-trade answer their open row was
 * placed by (CompanySettingsForDeadlines.helarsmoms_settled). The generator
 * writes no row in the past, so without this a later answer would undo the
 * row: the books recorded after the row should have moved, or the setting
 * turned on, would delete a row still ahead and write none; the setting
 * turned off would add a second, later row next to the overdue one. A row
 * still ahead stays on the later date (false); otherwise a row on the earlier
 * date stays the period's row (true). A label two periods share (a re-laid
 * aktiebolag year) is left to the plain answer: its rows cannot be told
 * apart.
 */
export function helarsmomsSettledByOpenRows(
  settings: CompanySettingsForDeadlines,
  openRows: ReadonlyArray<{ tax_deadline_type: string | null; tax_period: string | null; due_date: string | null }>,
  todayIso: string,
): Readonly<Record<string, boolean | string>> | undefined {
  const open = openRows.filter((row) => row.tax_deadline_type === 'moms_yearly' && row.tax_period && row.due_date)
  if (open.length === 0) return undefined
  const year = Number(todayIso.slice(0, 4))
  const periods = fiscalYearsEndingIn([year - 2, year - 1, year, year + 1], settings).flatMap((fy) => {
    const withTrade = helarsmomsDeadline(fy, settings, true)
    if (!withTrade) return []
    const without = helarsmomsLaterDeadline(fy, settings)
    return [{
      key: fiscalYearEndKey(helarsmomsPeriodOf(fy, settings)),
      label: withTrade.period,
      earlier: dueIso(withTrade),
      later: without ? dueIso(without) : null,
    }]
  })
  // Two periods (not two räkenskapsår of one period, as an enskild firma's
  // broken years re-laid to the calendar year are) under one label.
  const sharedLabels = new Set(
    periods
      .filter((period) => periods.some((other) => other.label === period.label && other.key !== period.key))
      .map((period) => period.label),
  )
  const settled: Record<string, boolean | string> = {}
  for (const period of periods) {
    if (period.earlier >= todayIso || sharedLabels.has(period.label)) continue
    const rows = open.filter((row) => row.tax_period === period.label)
    // A row still ahead first: a period that already has one next to an
    // overdue row (the setting turned off after the earlier date, before this
    // rule) keeps both rather than losing the one the user goes by.
    const ahead = rows.find((row) => row.due_date! >= todayIso)
    // On the later date the answers give now, or, when that one has passed
    // too (byråanstånd taken back after 12 May), on its own date.
    if (period.later !== null && ahead) settled[period.key] = period.later >= todayIso ? false : ahead.due_date!
    else if (rows.some((row) => row.due_date === period.earlier)) settled[period.key] = true
  }
  return Object.keys(settled).length > 0 ? settled : undefined
}

/**
 * The helårsmoms periods (helarsmomsPeriodOf) of the räkenskapsår the
 * generator dates for `years` that the books can still move: started, not
 * recorded with EU trade, and with the EU-trade date still ahead. Without EU
 * trade the date is later, so once the EU-trade date has passed the row stays
 * where it is (helarsmomsSettledByOpenRows).
 */
function periodsTheBooksCanMove(
  settings: CompanySettingsForDeadlines,
  years: readonly number[],
  recorded: readonly string[],
  todayIso: string,
): DeadlineFiscalYear[] {
  const periods = new Map<string, DeadlineFiscalYear>()
  const endYears = Array.from(new Set(years.flatMap((year) => [year - 1, year])))
  for (const fy of fiscalYearsEndingIn(endYears, settings)) {
    const period = helarsmomsPeriodOf(fy, settings)
    const key = fiscalYearEndKey(period)
    if (recorded.includes(key) || period.start > todayIso) continue
    const instance = helarsmomsDeadline(fy, settings, true)
    if (instance && dueIso(instance) >= todayIso) periods.set(key, period)
  }
  return Array.from(periods.values())
}

/**
 * A recorded yes is not taken back in the last days before its EU-trade date.
 * Once that date has passed the books are not read for the period any more, so
 * an import undone just before it and made again just after would leave the row
 * on the later date. A yes left standing only keeps the date early.
 */
const EU_TRADE_YES_STANDS_DAYS = 14

/**
 * Read the open helårsmoms periods' books for the yearly filers that have not
 * said they trade within the EU, write what each read found
 * (vat_eu_trade_fiscal_years), and regenerate each company a period with EU
 * trade was found for, so its row takes the earlier date the VAT close check
 * names. Nothing else would: booking an EU purchase changes no setting, and
 * the generator and the repair's detection read only what is recorded.
 *
 * A period is read while its EU-trade date is still ahead and until it is
 * found with EU trade. After that only once an import has been undone since
 * that read (readLatestUndoneImports): the import may have been the EU trade.
 * The yes stands, and with it the earlier date, until the new read answers;
 * one that finds none takes it back and the row returns to the later date.
 * Not in the last days before the EU-trade date (EU_TRADE_YES_STANDS_DAYS).
 *
 * One read of a declaration per open period, so the companies whose periods
 * were read longest ago (never read first) come first, and none is started
 * after `options.deadline`: a run that stops early leaves the most recently
 * read ones to the next, and every company is reached in turn.
 *
 * With `options.companyId` it reads that company alone. A finished or undone
 * import calls it so (lib/import/sie-job-worker.ts): a whole year of books
 * arrives at once, and the date is shown minutes later, on the last page of
 * the onboarding.
 */
export async function alignYearlyVatDeadlinesWithBooks(
  supabase: SupabaseClient,
  options: DeadlinePassOptions & { companyId?: string } = {},
): Promise<{ companiesChecked: number; companiesMoved: number; companiesNotReached: number }> {
  const nothing = { companiesChecked: 0, companiesMoved: 0, companiesNotReached: 0 }
  // The reads below count against the budget too: none of them when it is spent.
  if (pastDeadline(options)) return nothing
  const candidates = (await fetchAllDeadlineSettings(supabase, options.companyId)).filter(
    (row) => isEntityType(row.entity_type) && needsEuTradeEvidenceRow(row),
  )
  if (candidates.length === 0) return nothing
  const checks = await readEuTradeChecks(supabase, options.companyId)
  // Deployed before its migration: nowhere to record yet.
  if (!checks.available) return nothing
  // Without them no yes is in doubt: it stands, on the earlier date, and the
  // periods without EU trade are read all the same.
  const undoneImports = await readLatestUndoneImports(supabase, options.companyId).catch((err) => {
    log.error('Undone imports could not be read; recorded EU trade for helårsmoms stands until the next pass:', err)
    return new Map<string, string>()
  })
  if (pastDeadline(options)) return nothing

  const todayIso = todayIsoStockholm()
  const years = deadlineWindowYears()
  const queue = (await hydrateFiscalYears(supabase, candidates, options.companyId))
    .map((row) => {
      const settings = toDeadlineSettings(row)
      const checkedAt = checks.checkedAt.get(row.company_id)
      const undoneAt = undoneImports.get(row.company_id)
      const recorded = checks.recorded.get(row.company_id) ?? []
      const canBeTakenBack = undoneAt
        ? periodsTheBooksCanMove(settings, years, [], addDaysIso(todayIso, EU_TRADE_YES_STANDS_DAYS)).map(fiscalYearEndKey)
        : []
      // Recorded before the undo: read again, by the time it was recorded.
      const doubted = new Map(recorded.flatMap((key): Array<[string, string]> => {
        const seen = checkedAt?.get(key)
        return undoneAt && seen && Date.parse(seen) <= Date.parse(undoneAt) && canBeTakenBack.includes(key) ? [[key, seen]] : []
      }))
      const open = periodsTheBooksCanMove(settings, years, recorded.filter((key) => !doubted.has(key)), todayIso)
      // '' sorts first: a period never read.
      const oldestRead = open.map((period) => checkedAt?.get(fiscalYearEndKey(period)) ?? '').sort()[0] ?? ''
      return { companyId: row.company_id, doubted, open, oldestRead }
    })
    .filter((entry) => entry.open.length > 0)
    .sort((a, b) => a.oldestRead.localeCompare(b.oldestRead) || a.companyId.localeCompare(b.companyId))

  let companiesChecked = 0
  let companiesMoved = 0
  for (const [index, entry] of queue.entries()) {
    if (pastDeadline(options)) {
      return { companiesChecked, companiesMoved, companiesNotReached: queue.length - index }
    }
    try {
      companiesChecked++
      const readAt = new Date()
      const found = await fiscalYearsWithEuTrade(supabase, entry.companyId, entry.open, todayIso)
      const withdrawn = entry.open.map(fiscalYearEndKey).filter((key) => entry.doubted.has(key) && !found.includes(key))
      for (const key of withdrawn) {
        await withdrawEuTradeYear(supabase, entry.companyId, key, entry.doubted.get(key)!, readAt)
      }
      await recordEuTradeChecks(
        supabase,
        entry.companyId,
        entry.open.map((period) => {
          const key = fiscalYearEndKey(period)
          return { key, hasEuTrade: found.includes(key) }
        }),
        readAt,
      )
      if (found.length === 0 && withdrawn.length === 0) continue
      // Read again: the books took a while to read, and a period changed in
      // the settings meanwhile must not be replaced by the old one's rows.
      const [current] = await fetchAllDeadlineSettings(supabase, entry.companyId)
      if (!current) continue
      // The recorded periods are read there, as they are now: another
      // import's pass may have written one since. A failed
      // regeneration is repaired by the next run's detection, which reads
      // them the same way.
      await regenerateTaxDeadlinesForUser(supabase, entry.companyId, toDeadlineSettings(current))
      companiesMoved++
    } catch (err) {
      log.error(`Error reading EU trade for the helårsmoms of company ${entry.companyId}:`, err)
      // Written as read without EU trade, so a company whose read keeps
      // failing does not go first every night and spend the pass on itself: a
      // no only orders the queue, and the next read decides. A yes is never
      // overwritten (recordEuTradeChecks): one being read again after an undo
      // keeps its date and its place in the queue until a read succeeds.
      await recordEuTradeChecks(
        supabase,
        entry.companyId,
        entry.open.map((period) => ({ key: fiscalYearEndKey(period), hasEuTrade: false })),
      ).catch((touchError) => log.warn(`EU-trade read time not recorded for company ${entry.companyId}`, { error: String(touchError) }))
    }
  }
  return { companiesChecked, companiesMoved, companiesNotReached: 0 }
}
