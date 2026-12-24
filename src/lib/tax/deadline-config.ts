/**
 * Static configuration of all Swedish tax deadlines (Skatteverket)
 * Based on Skatteverket's official deadline schedule
 */

import type { TaxDeadlineType, EntityType, MomsPeriod, TaxFilingMethod } from '@/types'
import { companyLaw, filesIncomeReturn, fiscalYearLockedToCalendar, incomeReturnDependsOnIncome, isEntityType, preparesForenklatArsbokslut } from '@/lib/company/entity-type'
import { nextFiscalYearRange } from '@/lib/bookkeeping/suggest-fiscal-period'
import { isDeclaredFirstFiscalYearName } from '@/lib/company/compute-fiscal-period'
import { adjustDeadlineToNextBankingDay, getNextBankingDay, isBankingDay } from './swedish-holidays'
import { helarsmomsHasEuTrade } from '@/lib/reports/eu-trade'
import { formatKronor } from '@/lib/utils'
import type { SkattekontoDecidedCharge, SkattekontoDecidedCharges } from './skattekonto-decided-charges'
import {
  ANNUAL_MEETING_MONTHS,
  BOLAGSVERKET_FILING_MONTHS,
  lastDayMonthsAfterYearEnd,
} from './annual-report-deadlines'
import { ISO_DATE_RE } from '@/lib/invariants/iso-date'

// Condition function type for determining if a deadline applies
export type DeadlineCondition = (settings: CompanySettingsForDeadlines) => boolean

export interface TaxAssessmentNoticeForDeadline {
  id: string
  fiscalPeriodName: string
  decisionType: 'final' | 'reassessment'
  paymentDueDate: string
}

// Subset of company settings needed for deadline generation
export interface CompanySettingsForDeadlines {
  entity_type: EntityType
  moms_period: MomsPeriod | null
  f_skatt: boolean
  preliminary_tax_monthly: number | null
  /**
   * The first förfallodag of the debiterad preliminärskatt (YYYY-MM-DD), from
   * Skatteverket's decision: the f_skatt rows start in its month. Null or
   * undefined: every month gets its row.
   */
  preliminary_tax_first_due_date?: string | null
  vat_registered: boolean
  pays_salaries: boolean
  // null = never attested; the generator falls back to pays_salaries so
  // rows saved before the registration flag existed keep their deadlines.
  employer_registered: boolean | null
  employer_seasonal: boolean
  fiscal_year_start_month: number // 1-12
  vat_taxable_base_over_40m: boolean
  vat_has_eu_trade: boolean
  vat_filing_method: TaxFilingMethod
  periodisk_sammanstallning_enabled: boolean
  periodisk_sammanstallning_period: 'monthly' | 'quarterly'
  periodisk_sammanstallning_filing_method: TaxFilingMethod
  kontrolluppgifter_enabled: boolean
  rot_rut_enabled: boolean
  oss_enabled: boolean
  ioss_enabled: boolean
  intrastat_enabled: boolean
  punktskatt_enabled: boolean
  fyllnadsinbetalning_enabled: boolean
  /**
   * The last day of the time Skatteverket's decision on befrielse from
   * särskild uppgift covers (YYYY-MM-DD; SFL 33 kap. 4 §, applied for on
   * SKV 2501): no Inkomstdeklaration 3 row for a räkenskapsår that ends on
   * or before it (ink3FilingDates). Null: no decision. Undefined: not
   * resolved (the generator reads it, tolerating a database that does not
   * have the column yet).
   */
  ink3_exempt_through?: string | null
  /**
   * A förening whose duty to file an inkomstdeklaration depends on its
   * income: its answer whether it files one (answeredIncomeReturn). False
   * gives helårsmoms the 26 kap. 33 § date and makes the INK3 row the
   * särskild uppgift; true keeps the INK3 row through a befrielse. Null: not
   * answered. Undefined: not resolved (the generator reads it, tolerating a
   * database that does not have the column yet).
   */
  income_return_required?: boolean | null
  /**
   * An enskild firma's byrå has byråanstånd for its helårsmoms (SFL 36 kap.
   * 6 §): without EU trade it is due 26 June, not 12 May. Null or false:
   * none. Undefined: not resolved (the generator reads it, tolerating a
   * database that does not have the column yet).
   */
  vat_byraanstand?: boolean | null
  /**
   * Derived, NOT a company_settings column: distinct years with paid ROT/RUT
   * invoices. Populated by the generator from the invoices table (a begäran
   * deadline for year Y only exists when Y actually has ROT/RUT payments,
   * Lag 2009:194 8 §). Undefined in pure-settings contexts (backfill
   * detection), where rot_rut_begaran rows are simply never expected.
   */
  rot_rut_payment_years?: number[]
  /** Derived from active tax_assessment_notices rows by the generator. */
  tax_assessment_notices?: TaxAssessmentNoticeForDeadline[]
  /**
   * Derived, NOT a company_settings column: the kvarskatt and debiterad
   * preliminärskatt Skatteverket has decided, read from the synced
   * skattekonto (lib/tax/skattekonto-decided-charges.ts), with their
   * förfallodagar and amounts. Undefined = not resolved (the generator
   * resolves it); empty lists for a company that does not sync.
   */
  skattekonto_charges?: SkattekontoDecidedCharges
  /**
   * Derived, NOT a company_settings column: the company's fiscal_periods.
   * Where they exist they decide which räkenskapsår there are, and the
   * years not created yet chain from them (see fiscalYearsEndingIn).
   * Undefined = not resolved (the generator resolves it); an empty list leaves
   * the schedule to fiscal_year_start_month alone.
   */
  fiscal_years?: FiscalYearForDeadlines[]
  /**
   * Derived, NOT a company_settings column: the earliest employment_start
   * (YYYY-MM-DD) among the company's active employees with a monthly salary
   * or hourly rate set; null when there is none. Employer evidence for the
   * AGI rows while neither employer flag is attested (isAgiEmployer).
   * Undefined = not resolved (the generator resolves it).
   */
  salaried_employee_since?: string | null
  /**
   * Derived, NOT a company_settings column: the helårsmoms periods the
   * nightly job saw trade with other EU countries in, while the company has
   * not said so (vat_has_eu_trade), as vat_eu_trade_fiscal_years records them:
   * keyed by the month the period ends (YYYY-MM, fiscalYearEndKey of
   * helarsmomsPeriodOf). Their helårsmoms takes the earlier EU-trade date
   * (helarsmomsHasEuTrade). Undefined = not resolved (the generator resolves
   * it, lib/tax/fiscal-year-eu-trade.ts).
   */
  eu_trade_fiscal_year_ends?: readonly string[]
  /**
   * Derived, NOT a company_settings column: the helårsmoms periods whose
   * earlier date (26 kap. 33 §: EU trade, or a förening that files no
   * inkomstdeklaration) has passed, keyed like eu_trade_fiscal_year_ends,
   * with the date their open row was placed on: true the earlier, false the
   * later (33 a or 33 b §), or the row's own due date (YYYY-MM-DD) when it
   * is a later date the answers no longer give and the one they give has
   * passed (byråanstånd taken back after 12 May). Once the earlier date has
   * passed, no later answer moves the row out of the window (the generator
   * writes no row in the past): a row on that date stays the period's row, a
   * row still ahead stays on a later date. Read from the open rows by the
   * generator and the repair's detection alike (helarsmomsSettledByOpenRows).
   * Undefined: none.
   */
  helarsmoms_settled?: Readonly<Record<string, boolean | string>>
}

/**
 * Whether the company gets the monthly AGI rows (and the storföretag payment
 * row). An attested employer_registered decides in both directions: a
 * registered employer files every month (SFL 26 kap. 3 §) and an explicit
 * false is the user's own answer. Never attested, pays_salaries decides, and
 * without it an active employee with a salary set does (crm#1790): the flags
 * only follow the ledger once a salary run is booked (20260904191000), so a
 * company that set up its first employee got no AGI reminder until then.
 */
export function isAgiEmployer(settings: CompanySettingsForDeadlines): boolean {
  if (settings.employer_registered != null) return settings.employer_registered
  return settings.pays_salaries || employeeEvidenceAgiStart(settings) !== null
}

/**
 * The first AGI period (YYYY-MM) when only an employee record, not a flag,
 * makes the company an employer: no salary is paid for a month before anyone
 * is employed, so the rows start at the earliest employment month. null when
 * a flag decides (every period counts) or there is no such employee.
 */
function employeeEvidenceAgiStart(settings: CompanySettingsForDeadlines): string | null {
  if (settings.employer_registered != null || settings.pays_salaries) return null
  return settings.salaried_employee_since ? settings.salaried_employee_since.slice(0, 7) : null
}

function fromEmployeeEvidenceStart(
  instances: DeadlineInstance[],
  settings: CompanySettingsForDeadlines,
): DeadlineInstance[] {
  const start = employeeEvidenceAgiStart(settings)
  return start === null ? instances : instances.filter((instance) => instance.period >= start)
}

/** One fiscal_periods row: its first and last day, YYYY-MM-DD. */
export interface FiscalYearForDeadlines {
  start: string
  end: string
  /**
   * The company was created in this räkenskapsår and said it was its first
   * (isDeclaredFirstFiscalYearName): no year came before it, kept here or
   * elsewhere.
   */
  declaredFirst?: boolean
}

/** The fiscal_periods columns a FiscalYearForDeadlines is read from. */
export interface FiscalPeriodRowForDeadlines {
  name: string | null
  period_start: string
  period_end: string
}

/** One fiscal_periods row as the deadline schedule reads it. */
export function fiscalYearForDeadlines(row: FiscalPeriodRowForDeadlines): FiscalYearForDeadlines {
  return {
    start: row.period_start,
    end: row.period_end,
    ...(isDeclaredFirstFiscalYearName(row.name) ? { declaredFirst: true } : {}),
  }
}

/** A räkenskapsår a yearly deadline is computed from. */
export interface DeadlineFiscalYear {
  /** Calendar year the räkenskapsår ends in. */
  endYear: number
  /** Month (1-12) it ends in, on the month's last day (BFL 3 kap.). */
  endMonth: number
  /** First day, YYYY-MM-DD. */
  start: string
}

// Configuration for a single tax deadline type
export interface TaxDeadlineConfig {
  type: TaxDeadlineType
  titleTemplate: string
  description: string
  condition: DeadlineCondition
  priority: 'critical' | 'important' | 'normal'
  // Function to generate all instances for a year
  generateDates: (year: number, settings: CompanySettingsForDeadlines) => DeadlineInstance[]
  // Link to report type for navigation
  linkedReportType: string | null
  /**
   * EU-law deadlines (OSS/IOSS) do not move to the next banking day: the
   * last day of the month stands even on weekends and holidays. Also set
   * for dates that are already computed as banking days (Intrastat).
   */
  skipBankingDayAdjustment?: boolean
}

// A specific instance of a deadline
export interface DeadlineInstance {
  day: number      // Day of month
  month: number    // 0-indexed month
  year: number
  period: string   // e.g., "2025-Q1", "2025-01", "2025"
  periodLabel: string // Human-readable, e.g., "Q1 2025", "januari 2025"
  taxAssessmentNoticeId?: string
}

export interface VatDeadlineCalculationSettings {
  vat_taxable_base_over_40m: boolean
  entity_type?: EntityType | null
  fiscal_year_start_month?: number | null
  vat_has_eu_trade?: boolean | null
  vat_filing_method?: TaxFilingMethod | null
  /** The förening's answer whether it files an inkomstdeklaration (answeredIncomeReturn). */
  income_return_required?: boolean | null
  /** An enskild firma's byråanstånd for its helårsmoms (SFL 36 kap. 6 §). */
  vat_byraanstand?: boolean | null
}

interface AnnualVatDeadlineSettings {
  entity_type: EntityType
  fiscal_year_start_month: number
  vat_has_eu_trade: boolean
  vat_filing_method?: TaxFilingMethod | null
  income_return_required?: boolean | null
  vat_byraanstand?: boolean | null
}

/**
 * The company's answer whether it files an inkomstdeklaration, as the
 * deadlines read it: true or false for a form whose duty depends on its
 * income (incomeReturnDependsOnIncome: an ideell förening, SFL 30 kap. 4 §
 * 2-4, tax-free income not counted, 5 §) that has answered; null when it has
 * not, and for a form that files whatever its income, whose return the
 * deadlines take as due (30 kap. 4 § 1). The answer is the förening's own:
 * Accounted never infers it from the books.
 */
export function answeredIncomeReturn(settings: {
  entity_type?: EntityType | string | null
  income_return_required?: boolean | null
}): boolean | null {
  if (!isEntityType(settings.entity_type) || !incomeReturnDependsOnIncome(settings.entity_type)) return null
  return settings.income_return_required ?? null
}

/**
 * Day-of-month of the nth Swedish banking day in a month (1-based n).
 * Used for Intrastat, whose SCB reporting dates follow the ~10th working
 * day of the month after the reference month.
 */
function nthBankingDayOfMonth(year: number, month: number, n: number): number {
  let count = 0
  for (let day = 1; day <= 31; day++) {
    const date = new Date(year, month, day)
    if (date.getMonth() !== month) break
    if (isBankingDay(date)) {
      count++
      if (count === n) return day
    }
  }
  // A month always has more than 10 banking days; never reached.
  return 28
}

/**
 * The räkenskapsår label a yearly deadline carries as its tax_period and
 * title: `YYYY` for a calendar year, `YYYY-1/YYYY` for a broken one. Keyed
 * by the calendar year the räkenskapsår ENDS in, like every yearly VAT
 * period in the app.
 */
export function getFiscalYearLabel(fiscalYearEndMonth: number, fiscalYearEndYear: number): string {
  return fiscalYearEndMonth === 12
    ? `${fiscalYearEndYear}`
    : `${fiscalYearEndYear - 1}/${fiscalYearEndYear}`
}

function boundToCalendarYear(settings: { entity_type?: EntityType | string | null }): boolean {
  return isEntityType(settings.entity_type) && fiscalYearLockedToCalendar(settings.entity_type)
}

/**
 * A form registered under lagen (2018:672) om ekonomiska föreningar: an
 * ekonomisk förening or a bostadsrättsförening (BRL 1 kap. 1 §). Its
 * föreningsstämma, Bolagsverket filing and INK2 are on the deadline list.
 */
function underEkonomiskForeningLaw(settings: CompanySettingsForDeadlines): boolean {
  return isEntityType(settings.entity_type) && companyLaw(settings.entity_type) === 'EFL'
}

/**
 * A form registered under aktiebolagslagen (2005:551): its INK2, årsstämma
 * and Bolagsverket filing are on the deadline list.
 */
function underAktiebolagLaw(settings: CompanySettingsForDeadlines): boolean {
  return isEntityType(settings.entity_type) && companyLaw(settings.entity_type) === 'ABL'
}

/**
 * Month (1-12) the company's räkenskapsår ends, or null when it cannot be
 * known. A form bound to the calendar year (enskild firma, BFL 3 kap 1 §)
 * ends in December whatever fiscal_year_start_month says; every other form
 * ends the month before its configured start month.
 *
 * Helårsmoms is declared per beskattningsår, which is the räkenskapsår
 * (SFL 26 kap 10-11 §§), so this month is what places a yearly VAT period:
 * the generator's label, the filing record's key and the period's last day.
 */
function fiscalYearEndMonthFor(settings: {
  entity_type?: EntityType | string | null
  fiscal_year_start_month?: number | null
}): number | null {
  if (boundToCalendarYear(settings)) return 12
  const start = settings.fiscal_year_start_month
  if (start == null || !Number.isInteger(start) || start < 1 || start > 12) return null
  return start === 1 ? 12 : start - 1
}

function isoDate(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

/** Last day of a 1-12 month. */
function lastDayOfMonth(year: number, month: number): number {
  return new Date(year, month, 0).getDate()
}

/** The date `days` days from a YYYY-MM-DD date. */
function shiftIsoDate(iso: string, days: number): string {
  const [year, month, day] = iso.split('-').map(Number)
  const date = new Date(year, month - 1, day + days)
  return isoDate(date.getFullYear(), date.getMonth() + 1, date.getDate())
}

/** First day of the twelve-month räkenskapsår ending on `end`. */
function twelveMonthStart(end: string): string {
  const [year, month] = end.split('-').map(Number)
  return month === 12 ? isoDate(year, 1, 1) : isoDate(year - 1, month + 1, 1)
}

/** The settings that place a company's räkenskapsår. */
type FiscalCalendar = Pick<CompanySettingsForDeadlines, 'fiscal_years'> &
  Parameters<typeof fiscalYearEndMonthFor>[0]

function recordedFiscalYears(settings: FiscalCalendar): FiscalYearForDeadlines[] {
  return (settings.fiscal_years ?? [])
    .filter((fy) => ISO_DATE_RE.test(fy.start) && ISO_DATE_RE.test(fy.end) && fy.start <= fy.end)
    .sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0))
}

/**
 * The räkenskapsår ending in any of `endYears`, which is what every yearly
 * deadline (årsstämma, årsredovisning, INK2/INK3, helårsmoms,
 * fyllnadsinbetalning) is computed from:
 *
 * 1. Every recorded fiscal period is a räkenskapsår, whatever its length: a
 *    first year may be shorter than twelve months or extended up to 18
 *    (BFL 3 kap.), so its own end date counts, not one derived from
 *    fiscal_year_start_month.
 * 2. Before the first recorded period, only the year ending the day before
 *    it can exist, and only when the first one starts on the 1st. A
 *    räkenskapsår starts mid-month only when bokföringsskyldigheten begins
 *    (BFL 3 kap. 1 and 3 §§), so a first period starting mid-month has no
 *    predecessor. One starting on the 1st may follow years kept elsewhere;
 *    that year's obligations are real and stay, unless the company declared
 *    the period its first räkenskapsår (declaredFirst). A form bound to the
 *    calendar year (enskild firma, BFL 3 kap. 1 § andra stycket) can only
 *    follow a calendar year, so only a first period starting 1 January has
 *    one before it.
 * 3. Where nothing is recorded after a recorded year, the next years chain
 *    from it (nextFiscalYearRange): the years not created yet, and a gap
 *    between two recorded years. One that would run into a recorded period
 *    never existed. A year is re-laid by recording it, not by the setting.
 *
 * Without recorded periods this is the twelve-month schedule from
 * fiscal_year_start_month alone.
 */
export function fiscalYearsEndingIn(
  endYears: readonly number[],
  settings: FiscalCalendar,
): DeadlineFiscalYear[] {
  const recorded = recordedFiscalYears(settings)
  const found = new Map<string, DeadlineFiscalYear>()
  const add = (end: string, start: string) => {
    const [year, month] = end.split('-').map(Number)
    const key = end.slice(0, 7)
    if (endYears.includes(year) && !found.has(key)) {
      found.set(key, { endYear: year, endMonth: month, start })
    }
  }

  if (recorded.length === 0) {
    const endMonth = fiscalYearEndMonthFor(settings) ?? 12
    for (const endYear of endYears) {
      const end = isoDate(endYear, endMonth, lastDayOfMonth(endYear, endMonth))
      add(end, twelveMonthStart(end))
    }
  }

  for (const fy of recorded) add(fy.end, fy.start)

  const first = recorded[0]
  const mayFollowKeptYear = boundToCalendarYear(settings)
    ? first?.start.endsWith('-01-01')
    : first?.start.endsWith('-01')
  if (first && mayFollowKeptYear && !first.declaredFirst) {
    const end = shiftIsoDate(first.start, -1)
    add(end, twelveMonthStart(end))
  }

  const horizon = `${Math.max(...endYears)}-12-31`
  recorded.forEach((fy, index) => {
    const nextRecorded = recorded[index + 1]?.start ?? null
    let year = nextFiscalYearRange(fy.end)
    while (year.end <= horizon && (nextRecorded === null || year.end < nextRecorded)) {
      add(year.end, year.start)
      year = nextFiscalYearRange(year.end)
    }
  })

  return Array.from(found.values()).sort(
    (a, b) => a.endYear - b.endYear || a.endMonth - b.endMonth,
  )
}

/**
 * Month (1-12) the räkenskapsår named by `year` ends, `year` being the
 * calendar year it ends in: the key of a helårsmoms period. The later one when
 * an omläggning ends two in one calendar year; the settings month when no year
 * ends in `year`; December when that is not configured either.
 *
 * Always December for a form bound to the calendar year, whatever a stored
 * year says: the generator labels that form's helårsmoms by the calendar year
 * (getVatDeadlineForPeriod), so an enskild firma imported on broken years keeps
 * one key for its filing and its deadline row.
 */
export function fiscalYearEndMonthIn(year: number, settings: FiscalCalendar): number {
  if (boundToCalendarYear(settings)) return 12
  return fiscalYearsEndingIn([year], settings).at(-1)?.endMonth ?? fiscalYearEndMonthFor(settings) ?? 12
}

/**
 * Month (1-12) the räkenskapsår running on `day` (YYYY-MM-DD) ends. Before the
 * first recorded year and in the rest of a gap no year runs: the settings month,
 * else December. December for a form bound to the calendar year, as in
 * fiscalYearEndMonthIn.
 */
export function fiscalYearEndMonthOn(day: string, settings: FiscalCalendar): number {
  if (boundToCalendarYear(settings)) return 12
  const year = Number(day.slice(0, 4))
  const running = fiscalYearsEndingIn([year, year + 1, year + 2], settings).find(
    ({ start, endYear, endMonth }) =>
      start <= day && day <= isoDate(endYear, endMonth, lastDayOfMonth(endYear, endMonth)),
  )
  return running?.endMonth ?? fiscalYearEndMonthFor(settings) ?? 12
}

/**
 * The day the company's bookkeeping began, when its recorded fiscal periods
 * prove it: the first one starts mid-month, which only a company's first
 * räkenskapsår does (BFL 3 kap. 1 and 3 §§), or the company declared it its
 * first (declaredFirst). Any other first period starting on the 1st may
 * follow years kept elsewhere, so it proves nothing and null is returned.
 */
export function bookkeepingStartFor(settings: CompanySettingsForDeadlines): string | null {
  const first = recordedFiscalYears(settings)[0]
  return first && (first.declaredFirst || !first.start.endsWith('-01')) ? first.start : null
}

/**
 * Last day (YYYY-MM-DD) of a monthly (`YYYY-MM`) or quarterly (`YYYY-Qn`)
 * reporting period; null for every other period label (yearly, notices).
 */
function reportingPeriodEnd(period: string): string | null {
  const monthly = /^(\d{4})-(\d{2})$/.exec(period)
  const quarterly = /^(\d{4})-Q([1-4])$/.exec(period)
  const year = Number((monthly ?? quarterly)?.[1])
  const month = monthly ? Number(monthly[2]) : quarterly ? Number(quarterly[2]) * 3 : null
  if (month === null || month < 1 || month > 12) return null
  return isoDate(year, month, lastDayOfMonth(year, month))
}

/**
 * The month (1-12) a juridisk person's beskattningsår ends in for the dates
 * SFL 3 kap. 5 § groups, from the month its räkenskapsår ends in. Among them
 * are helårsmoms (26 kap. 33 b §), the inkomstdeklaration (32 kap. 2 §) and
 * the interest on slutlig skatt (65 kap. 5, 6, 9, 17 and 18 §§). A
 * räkenskapsår that does not end 30 April, 30 June, 31 August or 31 December
 * counts as the one of those four periods that ends next after it: January to
 * April end in April, May and June in June, July and August in August,
 * September to December in December, always in the same calendar year.
 */
export function groupedBeskattningsarEndMonth(endMonth: number): 4 | 6 | 8 | 12 {
  if (endMonth <= 4) return 4
  if (endMonth <= 6) return 6
  if (endMonth <= 8) return 8
  return 12
}

function getAnnualVatDeadline(
  fiscalYearEndMonth: number,
  fiscalYearEndYear: number,
  settings: AnnualVatDeadlineSettings,
): { day: number; month: number; year: number } {
  // Enskild firma (calendar year only, BFL 3 kap.): without EU trade the
  // annual momsdeklaration follows the income tax return (12 May); with EU
  // trade it is due 26 February (26 kap. 33-33a §§ SFL, Skatteverket's
  // published helårsmoms schedule). Every juridisk person (AB, ideell
  // förening) follows the räkenskapsår schedule below.
  if (fiscalYearLockedToCalendar(settings.entity_type)) {
    if (settings.vat_has_eu_trade) return { day: 26, month: 1, year: fiscalYearEndYear + 1 }
    // Byråanstånd (helarsmomsByraanstand): "längst till och med den 26 juni".
    if (helarsmomsByraanstand(settings)) return { day: 26, month: 5, year: fiscalYearEndYear + 1 }
    return { day: 12, month: 4, year: fiscalYearEndYear + 1 }
  }

  // 26 kap. 33 §: "senast den 26 i andra månaden efter redovisningsperiodens
  // utgång, med undantag för december då deklarationen i stället ska ha
  // kommit in senast den 27". A 26 December due date lands on annandag jul;
  // the banking-day adjustment moves it to the 27th (or later).
  const twentySixthOfSecondMonth = () => ({
    day: 26,
    month: (fiscalYearEndMonth + 1) % 12,
    year: fiscalYearEndYear + (fiscalYearEndMonth >= 11 ? 1 : 0),
  })
  // The 33 b § table "gäller inte" with EU trade (its third paragraph).
  if (settings.vat_has_eu_trade) return twentySixthOfSecondMonth()
  // Nor for a förening that files no inkomstdeklaration: 33 b § dates only a
  // juridisk person "som har beskattningsår som redovisningsperiod och ska
  // lämna inkomstdeklaration". Skatteverket (När ska jag deklarera moms?):
  // "Du som har helt beskattningsår som redovisningsperiod, men inte ska
  // lämna inkomstdeklaration eller om du har handel med andra EU-länder, ska
  // deklarera och betala moms senast den 26:e i andra månaden efter
  // redovisningsperioden (förutom i december då det är den 27:e som gäller)."
  if (answeredIncomeReturn(settings) === false) return twentySixthOfSecondMonth()

  const paper = settings.vat_filing_method === 'paper'
  switch (groupedBeskattningsarEndMonth(fiscalYearEndMonth)) {
    case 4:
      return { day: 12, month: paper ? 10 : 11, year: fiscalYearEndYear }
    case 6:
      return paper
        ? { day: 27, month: 11, year: fiscalYearEndYear }
        : { day: 17, month: 0, year: fiscalYearEndYear + 1 }
    case 8:
      return { day: 12, month: paper ? 2 : 3, year: fiscalYearEndYear + 1 }
    case 12:
      return { day: paper ? 12 : 17, month: paper ? 6 : 7, year: fiscalYearEndYear + 1 }
  }
}

/**
 * Whether a helårsmoms takes the byråanstånd date: the form whose helårsmoms
 * is due with its income return under SFL 26 kap. 33 a § (the enskild firma,
 * bound to the calendar year), without EU trade, whose byrå has byråanstånd.
 * "Anstånd med att lämna mervärdesskattedeklaration ska beviljas för fysiska
 * personer och dödsbon som ska lämna mervärdesskattedeklaration i enlighet
 * med 26 kap. 33 a § och som anlitar deklarationshjälp, om hjälpen lämnas i
 * en näringsverksamhet. ... Anstånd enligt första stycket får beviljas längst
 * till och med den 26 juni." (36 kap. 6 §); 33 a § "gäller inte" with EU
 * trade (its second paragraph). Skatteverket, När ska jag deklarera moms?:
 * "Då ska du redovisa och betala momsen senast den 26 juni. Även om du har
 * byråanstånd räknas kostnadsränta på moms att betala från dagen efter
 * ordinarie inlämningsdatum 12 maj."
 */
function helarsmomsByraanstand(settings: {
  entity_type?: EntityType | string | null
  vat_has_eu_trade?: boolean | null
  vat_byraanstand?: boolean | null
}): boolean {
  return (
    isEntityType(settings.entity_type)
    && fiscalYearLockedToCalendar(settings.entity_type)
    && settings.vat_has_eu_trade !== true
    && settings.vat_byraanstand === true
  )
}

/**
 * The title note of a helårsmoms on the byråanstånd date: the kostnadsränta
 * still runs from the day after the ordinary date, 12 May (SFL 65 kap. 7 §:
 * "från och med dagen efter beloppets ursprungliga förfallodag").
 */
const BYRAANSTAND_HELARSMOMS_NOTE = 'byråanstånd, kostnadsränta från 13 maj'

/**
 * Resolve the raw statutory VAT filing date for one reporting period.
 * Banking-day adjustment is deliberately left to callers, matching the other
 * deadline configs whose generated instances are adjusted by the generator.
 */
export function getVatDeadlineForPeriod(
  periodType: 'monthly' | 'quarterly' | 'yearly',
  year: number,
  period: number,
  settings: VatDeadlineCalculationSettings,
): DeadlineInstance | null {
  if (periodType === 'monthly') {
    if (period < 1 || period > 12) return null

    const month = period - 1
    const monthOffset = settings.vat_taxable_base_over_40m ? 1 : 2
    const deadlineMonth = (month + monthOffset) % 12
    const deadlineYear = year + Math.floor((month + monthOffset) / 12)
    const day = settings.vat_taxable_base_over_40m
      ? 26
      : (deadlineMonth === 0 || deadlineMonth === 7 ? 17 : 12)

    return {
      day,
      month: deadlineMonth,
      year: deadlineYear,
      period: `${year}-${String(period).padStart(2, '0')}`,
      periodLabel: getMonthLabel(month, year),
    }
  }

  if (periodType === 'quarterly') {
    if (period < 1 || period > 4) return null

    return [
      { day: 12, month: 4, year, period: `${year}-Q1`, periodLabel: `Q1 ${year}` },
      { day: 17, month: 7, year, period: `${year}-Q2`, periodLabel: `Q2 ${year}` },
      { day: 12, month: 10, year, period: `${year}-Q3`, periodLabel: `Q3 ${year}` },
      { day: 12, month: 1, year: year + 1, period: `${year}-Q4`, periodLabel: `Q4 ${year}` },
    ][period - 1]
  }

  if (period !== 1) return null
  if (!isEntityType(settings.entity_type)) {
    return null
  }
  const calendarYearOnly = fiscalYearLockedToCalendar(settings.entity_type)
  if (typeof settings.vat_has_eu_trade !== 'boolean') return null
  if (
    !calendarYearOnly
    && settings.vat_has_eu_trade === false
    && settings.vat_filing_method !== 'electronic'
    && settings.vat_filing_method !== 'paper'
  ) {
    return null
  }

  const fiscalYearEndMonth = fiscalYearEndMonthFor(settings)
  if (fiscalYearEndMonth === null) return null
  const fiscalYearStartMonth = fiscalYearEndMonth === 12 ? 1 : fiscalYearEndMonth + 1
  const deadline = getAnnualVatDeadline(fiscalYearEndMonth, year, {
    entity_type: settings.entity_type,
    fiscal_year_start_month: fiscalYearStartMonth,
    vat_has_eu_trade: settings.vat_has_eu_trade,
    vat_filing_method: settings.vat_filing_method,
    income_return_required: settings.income_return_required,
    vat_byraanstand: settings.vat_byraanstand,
  })
  const fiscalYearLabel = getFiscalYearLabel(fiscalYearEndMonth, year)

  return {
    ...deadline,
    period: fiscalYearLabel,
    // The row's title says the date is the byråanstånd's and when the
    // kostnadsränta starts all the same.
    periodLabel: helarsmomsByraanstand(settings)
      ? `${fiscalYearLabel} (${BYRAANSTAND_HELARSMOMS_NOTE})`
      : fiscalYearLabel,
  }
}

/** The key a helårsmoms period is known by in eu_trade_fiscal_year_ends: the month it ends, YYYY-MM. */
export function fiscalYearEndKey(fy: Pick<DeadlineFiscalYear, 'endYear' | 'endMonth'>): string {
  return isoDate(fy.endYear, fy.endMonth, 1).slice(0, 7)
}

/**
 * The period a räkenskapsår's helårsmoms declares, as getVatDeadlineForPeriod
 * dates it: the räkenskapsår itself, and for a form bound to the calendar year
 * (enskild firma) the calendar year it ends in, whatever a stored year says,
 * the key fiscalYearEndMonthIn gives the filing record.
 */
export function helarsmomsPeriodOf(fy: DeadlineFiscalYear, settings: FiscalCalendar): DeadlineFiscalYear {
  if (!boundToCalendarYear(settings)) return fy
  return { endYear: fy.endYear, endMonth: 12, start: isoDate(fy.endYear, 1, 1) }
}

/**
 * A räkenskapsår's helårsmoms deadline, with or without the EU-trade date:
 * the one placement the generator, the repair's detection and the nightly
 * pass read (lib/tax/deadline-generator.ts). A förening that files no
 * inkomstdeklaration has the earlier date either way (getAnnualVatDeadline).
 */
export function helarsmomsDeadline(
  fy: DeadlineFiscalYear,
  settings: CompanySettingsForDeadlines,
  euTrade: boolean,
): DeadlineInstance | null {
  return getVatDeadlineForPeriod('yearly', fy.endYear, 1, {
    ...settings,
    fiscal_year_start_month: fy.endMonth === 12 ? 1 : fy.endMonth + 1,
    vat_has_eu_trade: euTrade,
  })
}

/**
 * A räkenskapsår's helårsmoms deadline on its later date, the one 26 kap.
 * 33 a or 33 b § gives a company without EU trade that files an
 * inkomstdeklaration, whatever the förening answered since: where an open
 * row placed there stays once the earlier date has passed
 * (helarsmoms_settled).
 */
export function helarsmomsLaterDeadline(
  fy: DeadlineFiscalYear,
  settings: CompanySettingsForDeadlines,
): DeadlineInstance | null {
  return helarsmomsDeadline(fy, { ...settings, income_return_required: null }, false)
}

/**
 * The period's later date that falls on `dueIso` (YYYY-MM-DD, after the
 * banking-day move), with or without byråanstånd: where an open row stays
 * when the answers have moved on to a later date that has already passed.
 * None matching: the later date the answers give.
 */
function helarsmomsLaterDeadlineOn(
  fy: DeadlineFiscalYear,
  settings: CompanySettingsForDeadlines,
  dueIso: string,
): DeadlineInstance | null {
  for (const vat_byraanstand of [false, true]) {
    const instance = helarsmomsLaterDeadline(fy, { ...settings, vat_byraanstand })
    if (instance && bankingDayIso(instance) === dueIso) return instance
  }
  return helarsmomsLaterDeadline(fy, settings)
}

/** An instance's date as the rows carry it: moved to the next banking day. */
function bankingDayIso(instance: DeadlineInstance): string {
  const day = adjustDeadlineToNextBankingDay(new Date(instance.year, instance.month, instance.day))
  return isoDate(day.getFullYear(), day.getMonth() + 1, day.getDate())
}

function generateAnnualVatDates(
  deadlineYear: number,
  settings: CompanySettingsForDeadlines,
): DeadlineInstance[] {
  const results: DeadlineInstance[] = []

  // Helårsmoms is declared per beskattningsår, the räkenskapsår (SFL 26 kap.
  // 10-11 §§): an extended first year is one period, dated by its own end.
  // EU trade the nightly job saw in that period's rutor dates it as the
  // setting would (eu_trade_fiscal_year_ends), until the earlier date has
  // passed: then the period's open row stays where it is (helarsmoms_settled),
  // whatever the EU-trade or income-return answer says now.
  for (const fy of fiscalYearsEndingIn([deadlineYear - 1, deadlineYear], settings)) {
    const key = fiscalYearEndKey(helarsmomsPeriodOf(fy, settings))
    const booksShowEuTrade = settings.eu_trade_fiscal_year_ends?.includes(key) ?? false
    const settled = settings.helarsmoms_settled?.[key]
    const instance = settled === undefined
      ? helarsmomsDeadline(fy, settings, helarsmomsHasEuTrade(settings.vat_has_eu_trade, booksShowEuTrade))
      : settled === true
        ? helarsmomsDeadline(fy, settings, true)
        : settled === false
          ? helarsmomsLaterDeadline(fy, settings)
          : helarsmomsLaterDeadlineOn(fy, settings, settled)
    if (instance?.year === deadlineYear) results.push(instance)
  }

  return results
}

/**
 * Digital INK2 filing deadline per Skatteverket's lookup table for juridiska
 * personer (SFL 32 kap. 2 § with the digital-filing extension), keyed on the
 * fiscal year end month. Shared by the aktiebolag and ekonomisk förening
 * rules: same return, same schedule, form-specific labels.
 */
function ink2DigitalFilingDates(
  year: number,
  settings: CompanySettingsForDeadlines,
  /** Which räkenskapsår get a row (all when left out), each read by its own end. */
  includes: (fy: DeadlineFiscalYear) => boolean = () => true,
): DeadlineInstance[] {
  // Skatteverket digital filing deadline lookup, by the grouped beskattningsår
  // (groupedBeskattningsarEndMonth):
  // FY end Jan-Apr  → Dec 1 same year as FY end
  // FY end May-Jun  → Jan 15 year after FY end
  // FY end Jul-Aug  → Apr 1 year after FY end
  // FY end Sep-Dec  → Aug 1 year after FY end
  const getDeadline = (fyEndMonth: number, fyEndYear: number) => {
    switch (groupedBeskattningsarEndMonth(fyEndMonth)) {
      case 4:
        return { day: 1, month: 11, year: fyEndYear } // Dec 1
      case 6:
        return { day: 15, month: 0, year: fyEndYear + 1 } // Jan 15
      case 8:
        return { day: 1, month: 3, year: fyEndYear + 1 } // Apr 1
      case 12:
        return { day: 1, month: 7, year: fyEndYear + 1 } // Aug 1
    }
  }

  // A deadline in `year` belongs to a räkenskapsår ending in year-1 or year.
  const results: DeadlineInstance[] = []
  for (const fy of fiscalYearsEndingIn([year - 1, year], settings)) {
    if (!includes(fy)) continue
    const dl = getDeadline(fy.endMonth, fy.endYear)
    if (dl.year === year) {
      const label = getFiscalYearLabel(fy.endMonth, fy.endYear)
      results.push({ ...dl, period: label, periodLabel: label })
    }
  }
  return results
}

/**
 * Inkomstdeklaration 3 (ideell förening). Skatteverket's INK3 table ("Du ska
 * ha skickat in inkomstdeklaration 3", #47) is the INK2 table above, the
 * dates for a return filed electronically: räkenskapsår ending January-April
 * 1 December the same year, May-June 15 January, July-August 1 April and
 * September-December 1 August the year after, moved to the next banking day
 * by the generator (2 August 2027 for a 2026 calendar year). They are the
 * product's dates because its INK3 path is the e-tjänst
 * (app/api/reports/ink3).
 *
 * A return on paper is due one month earlier: SFL 32 kap. 2 § första
 * stycket gives "31 december 1 juli / 30 april 1 november / 30 juni 15
 * december / 31 augusti 1 mars", and only "Den som lämnar inkomstdeklaration
 * elektroniskt får lämna deklaration en månad senare". Skatteverket's page
 * lists the later dates alone although it also offers "På papper". Paper
 * dates are not modelled: there is no income-return filing method setting.
 *
 * There is no byråanstånd for INK3 (Skatteverket skrivelse 2022-11-02), so
 * no later date exists for a byrå's clients.
 *
 * A befrielse (ink3_exempt_through) covers the särskild uppgift alone:
 * "Skatteverket får besluta om undantag från skyldigheten att lämna
 * särskilda uppgifter enligt 3 §" (SFL 33 kap. 4 §). A förening that has
 * answered that it files an inkomstdeklaration (30 kap. 4 §) keeps its row
 * through it.
 */
function ink3FilingDates(year: number, settings: CompanySettingsForDeadlines): DeadlineInstance[] {
  const exemptThrough = settings.ink3_exempt_through ?? null
  if (!exemptThrough || answeredIncomeReturn(settings) === true) return ink2DigitalFilingDates(year, settings)
  // Each räkenskapsår by its own end date, before it becomes a label: a
  // short year after an omläggning can share its label with the year before.
  return ink2DigitalFilingDates(
    year,
    settings,
    (fy) => isoDate(fy.endYear, fy.endMonth, lastDayOfMonth(fy.endYear, fy.endMonth)) > exemptThrough,
  )
}

/**
 * Seven months after the fiscal year end: the Bolagsverket filing deadline
 * for an aktiebolag and, for financial years beginning 1 January 2025 or
 * later, for every ekonomisk förening (årsredovisning together with
 * revisionsberättelse). ÅRL 8 kap. 3 § asks for the copies within a month of
 * the stämma that adopted the accounts; 8 kap. 6 § charges a
 * förseningsavgift when they are not in within seven months.
 */
function bolagsverketFilingDates(year: number, settings: CompanySettingsForDeadlines): DeadlineInstance[] {
  return monthsAfterFiscalYearEnd(BOLAGSVERKET_FILING_MONTHS, year, fiscalYearsEndingIn([year - 1, year], settings))
}

/**
 * The last day of the month `months` after each räkenskapsår's end, for the
 * deadlines that fall in `year`. Swedish fiscal years end on the last day of
 * a calendar month (BFL 3 kap.), so this equals the statutory limit.
 */
function monthsAfterFiscalYearEnd(
  months: number,
  year: number,
  fiscalYears: DeadlineFiscalYear[],
): DeadlineInstance[] {
  const results: DeadlineInstance[] = []
  for (const fy of fiscalYears) {
    const deadline = lastDayMonthsAfterYearEnd(fy.endYear, fy.endMonth, months)
    if (deadline.year !== year) continue
    const label = getFiscalYearLabel(fy.endMonth, fy.endYear)
    results.push({
      day: deadline.day,
      month: deadline.month0,
      year: deadline.year,
      period: label,
      periodLabel: label,
    })
  }
  return results
}

/**
 * Six months after the fiscal year end: årsstämma for an aktiebolag (ABL
 * 7 kap. 10 §) and ordinarie föreningsstämma for an ekonomisk förening (EFL
 * 6 kap. 9 §). Swedish fiscal years end on the last day of a calendar month
 * (BFL 3 kap.), so the last day of month + 6 is the statutory limit.
 */
function annualMeetingDates(year: number, settings: CompanySettingsForDeadlines): DeadlineInstance[] {
  return monthsAfterFiscalYearEnd(ANNUAL_MEETING_MONTHS, year, fiscalYearsEndingIn([year - 1, year], settings))
}

/**
 * All tax deadline configurations
 */
export const TAX_DEADLINE_CONFIGS: TaxDeadlineConfig[] = [
  // Momsdeklaration (monthly)
  {
    type: 'moms_monthly',
    titleTemplate: 'Momsdeklaration {periodLabel}',
    description: 'Momsdeklaration för månadsredovisare',
    condition: (s) => s.vat_registered && s.moms_period === 'monthly',
    priority: 'important',
    linkedReportType: 'vat',
    generateDates: (year, settings) => Array.from(
      { length: 12 },
      (_, month) => getVatDeadlineForPeriod('monthly', year, month + 1, settings)!,
    ),
  },

  // Momsdeklaration (quarterly)
  {
    type: 'moms_quarterly',
    titleTemplate: 'Momsdeklaration {periodLabel}',
    description: 'Momsdeklaration för kvartalsredovisare',
    condition: (s) => s.vat_registered && s.moms_period === 'quarterly',
    priority: 'important',
    linkedReportType: 'vat',
    generateDates: (year, settings) => Array.from(
      { length: 4 },
      (_, quarter) => getVatDeadlineForPeriod('quarterly', year, quarter + 1, settings)!,
    ),
  },

  // Momsdeklaration (yearly)
  {
    type: 'moms_yearly',
    titleTemplate: 'Momsdeklaration {periodLabel}',
    description: 'Momsdeklaration för årsredovisare',
    condition: (s) => s.vat_registered && s.moms_period === 'yearly',
    priority: 'important',
    linkedReportType: 'vat',
    generateDates: (year, settings) => generateAnnualVatDates(year, settings),
  },

  // Debiterad preliminärskatt (monthly payment). Gated on the debited amount,
  // NOT on F-skatt approval: approval is a status with no recurring duty, and
  // Skatteverket debits nothing below 2 400 kr/år (SFL 55 kap. 2 §). The
  // monthly payment obligation exists only while an amount > 0 is debited
  // (SFL 62 kap. 4-5 §§): the amount the company states, or a debit
  // Skatteverket has decided on the synced skattekonto. A month with
  // Skatteverket's debit takes its förfallodag and states its amount.
  {
    type: 'f_skatt',
    titleTemplate: 'Betala preliminärskatt {periodLabel}',
    description: 'Inbetalning av debiterad preliminärskatt',
    condition: (s) => (s.preliminary_tax_monthly ?? 0) > 0 || (s.skattekonto_charges?.fSkatt.length ?? 0) > 0,
    priority: 'important',
    linkedReportType: null,
    generateDates: (year, settings) => {
      const byPeriod = new Map<string, DeadlineInstance>()
      if ((settings.preliminary_tax_monthly ?? 0) > 0) {
        for (const instance of statedFSkattInstances(year, settings)) byPeriod.set(instance.period, instance)
      }
      for (const charge of settings.skattekonto_charges?.fSkatt ?? []) {
        const { day, month, year: dueYear } = isoDateParts(charge.dueDate)
        if (dueYear !== year) continue
        const period = charge.dueDate.slice(0, 7)
        byPeriod.set(period, { day, month, year, period, periodLabel: withChargeAmount(getMonthLabel(month, year), charge) })
      }
      return [...byPeriod.values()].sort((a, b) => (a.period < b.period ? -1 : a.period > b.period ? 1 : 0))
    },
  },

  // Arbetsgivardeklaration (monthly). A REGISTERED employer must file AGI
  // every month, including nil months (SFL 26 kap. 3 §): the gate is
  // registration, not whether salaries were paid, with pays_salaries and then
  // an active salaried employee as fallbacks while registration was never
  // attested (isAgiEmployer).
  // Säsongsregistrerade employers file only for months with payments plus a
  // December nil declaration when nothing was paid all year, so they get
  // only the December-period row; payment months are handled by the salary
  // flow itself.
  // The filing day is keyed to the VAT taxable base, not a separate employer
  // measure (SFL 26 kap.): above SEK 40M the whole skattedeklaration (AGI and
  // VAT) is due the 26th of the following month; otherwise the 12th (17th in
  // January and August). Employers without VAT reporting follow the same
  // 12th/17th small-company schedule.
  {
    type: 'arbetsgivardeklaration',
    titleTemplate: 'Arbetsgivardeklaration {periodLabel}',
    description: 'Arbetsgivardeklaration för registrerade arbetsgivare',
    condition: isAgiEmployer,
    priority: 'important',
    linkedReportType: null,
    generateDates: (year, settings) => {
      const storforetag = settings.vat_registered && settings.vat_taxable_base_over_40m
      const instances: DeadlineInstance[] = []
      for (let month = 0; month < 12; month++) {
        if (settings.employer_seasonal && month !== 11) continue
        const deadlineMonth = (month + 1) % 12
        const deadlineYear = month === 11 ? year + 1 : year
        const day = storforetag
          ? 26
          : (deadlineMonth === 0 || deadlineMonth === 7 ? 17 : 12)
        instances.push({
          day,
          month: deadlineMonth,
          year: deadlineYear,
          period: `${year}-${String(month + 1).padStart(2, '0')}`,
          periodLabel: getMonthLabel(month, year),
        })
      }
      return fromEmployeeEvidenceStart(instances, settings)
    },
  },

  // Skatteinbetalning (storföretag): companies above the SEK 40M VAT taxable
  // base file the skattedeklaration on the 26th but must still have deducted
  // tax and employer contributions paid into skattekontot by the 12th (17th
  // in January). Without this row the 26th filing date hides a payment
  // deadline two weeks earlier.
  {
    type: 'skatteinbetalning',
    titleTemplate: 'Betala skatt och arbetsgivaravgifter {periodLabel}',
    description: 'Inbetalning av avdragen skatt och arbetsgivaravgifter för företag med beskattningsunderlag över 40 miljoner kronor',
    condition: (s) => isAgiEmployer(s) && s.vat_registered && s.vat_taxable_base_over_40m,
    priority: 'important',
    linkedReportType: null,
    generateDates: (year, settings) => {
      const instances: DeadlineInstance[] = []
      for (let month = 0; month < 12; month++) {
        const deadlineMonth = (month + 1) % 12
        const deadlineYear = month === 11 ? year + 1 : year
        instances.push({
          // Deliberately January-only: the 17 August exception applies to the
          // small-company (below SEK 40M) schedule. Storföretag payment dates
          // are the 12th every month except January (62 kap. 3 § SFL and
          // Skatteverket's published storföretag calendar).
          day: deadlineMonth === 0 ? 17 : 12,
          month: deadlineMonth,
          year: deadlineYear,
          period: `${year}-${String(month + 1).padStart(2, '0')}`,
          periodLabel: getMonthLabel(month, year),
        })
      }
      return fromEmployeeEvidenceStart(instances, settings)
    },
  },

  // Periodisk sammanställning (EU sales)
  {
    type: 'periodisk_sammanstallning',
    titleTemplate: 'Periodisk sammanställning {periodLabel}',
    description: 'Periodisk sammanställning för EU-försäljning',
    condition: (s) => s.vat_registered && s.periodisk_sammanstallning_enabled,
    priority: 'normal',
    linkedReportType: null,
    generateDates: (year, settings) => {
      const day = settings.periodisk_sammanstallning_filing_method === 'paper' ? 20 : 25
      if (settings.periodisk_sammanstallning_period === 'quarterly') {
        return [
          { day, month: 3, year, period: `${year}-Q1`, periodLabel: `Q1 ${year}` },
          { day, month: 6, year, period: `${year}-Q2`, periodLabel: `Q2 ${year}` },
          { day, month: 9, year, period: `${year}-Q3`, periodLabel: `Q3 ${year}` },
          { day, month: 0, year: year + 1, period: `${year}-Q4`, periodLabel: `Q4 ${year}` },
        ]
      }

      return Array.from({ length: 12 }, (_, month) => ({
        day,
        month: (month + 1) % 12,
        year: month === 11 ? year + 1 : year,
        period: `${year}-${String(month + 1).padStart(2, '0')}`,
        periodLabel: getMonthLabel(month, year),
      }))
    },
  },

  // OSS (unionsordningen): quarterly declaration for B2C distance sales
  // above the EUR 10 000 threshold, filed in Skatteverket's OSS portal
  // (ML 22 kap., Art. 369f VAT directive). Due the last day of the month
  // after the quarter. EU-law deadline: it does NOT move to the next
  // banking day; a Sunday 31st stands. The VAT is paid by the same day, in
  // euro, to Skatteverket's own OSS account (ML 22 kap. 44 §), not the
  // skattekonto.
  {
    type: 'oss_quarterly',
    titleTemplate: 'OSS-deklaration {periodLabel}',
    description: 'OSS-deklaration (unionsordningen) för EU-försäljning till konsumenter, och betalning av momsen i euro senast samma dag',
    condition: (s) => s.vat_registered && s.oss_enabled,
    priority: 'important',
    linkedReportType: null,
    skipBankingDayAdjustment: true,
    generateDates: (year) => [
      { day: 30, month: 3, year, period: `${year}-Q1`, periodLabel: `Q1 ${year}` },
      { day: 31, month: 6, year, period: `${year}-Q2`, periodLabel: `Q2 ${year}` },
      { day: 31, month: 9, year, period: `${year}-Q3`, periodLabel: `Q3 ${year}` },
      { day: 31, month: 0, year: year + 1, period: `${year}-Q4`, periodLabel: `Q4 ${year}` },
    ],
  },

  // IOSS (importordningen): monthly declaration for distance sales of
  // imported low-value goods (Art. 369s VAT directive). Due the last day
  // of the following month; same EU no-shift rule as OSS. Unlike OSS the
  // scheme does not require Swedish VAT registration (Art. 369s applies to
  // registered IOSS sellers regardless), so the opt-in flag stands alone.
  {
    type: 'ioss_monthly',
    titleTemplate: 'IOSS-deklaration {periodLabel}',
    description: 'IOSS-deklaration (importordningen) för distansförsäljning av importerade varor',
    condition: (s) => s.ioss_enabled,
    priority: 'important',
    linkedReportType: null,
    skipBankingDayAdjustment: true,
    generateDates: (year) =>
      Array.from({ length: 12 }, (_, month) => {
        const deadlineYear = month === 11 ? year + 1 : year
        const deadlineMonth = (month + 1) % 12
        // Last day of the month after the reference month.
        const day = new Date(deadlineYear, deadlineMonth + 1, 0).getDate()
        return {
          day,
          month: deadlineMonth,
          year: deadlineYear,
          period: `${year}-${String(month + 1).padStart(2, '0')}`,
          periodLabel: getMonthLabel(month, year),
        }
      }),
  },

  // Intrastat: SCB's monthly trade-in-goods report for companies above the
  // arrival/dispatch thresholds. SCB publishes exact dates yearly; they
  // follow the ~10th working day of the month after the reference month,
  // which is what we compute. Already a banking day, so no adjustment.
  {
    type: 'intrastat_monthly',
    titleTemplate: 'Intrastat {periodLabel}',
    description: 'Intrastat-rapport till SCB för varuhandel inom EU',
    condition: (s) => s.vat_registered && s.intrastat_enabled,
    priority: 'normal',
    linkedReportType: null,
    skipBankingDayAdjustment: true,
    generateDates: (year) =>
      Array.from({ length: 12 }, (_, month) => {
        const deadlineYear = month === 11 ? year + 1 : year
        const deadlineMonth = (month + 1) % 12
        return {
          day: nthBankingDayOfMonth(deadlineYear, deadlineMonth, 10),
          month: deadlineMonth,
          year: deadlineYear,
          period: `${year}-${String(month + 1).padStart(2, '0')}`,
          periodLabel: getMonthLabel(month, year),
        }
      }),
  },

  // Punktskattedeklaration (monthly), SFL 26 kap.:
  // - VAT-registered: the punktskatt column of the momsdeklaration tables,
  //   the same dates a monthly momsdeklaration has (27 § points to it), so
  //   they come from getVatDeadlineForPeriod. At or below 40 MSEK (26 §) the
  //   12th of the second month after the period, the 17th in January and
  //   August ("december ... 12 februari", "juni ... 17 augusti"); above it
  //   (30 §) the 26th of the following month.
  // - Not VAT-registered (32 §): the 12th of the following month, the 17th in
  //   January and August.
  {
    type: 'punktskatt_monthly',
    titleTemplate: 'Punktskattedeklaration {periodLabel}',
    description: 'Punktskattedeklaration för punktskattepliktiga företag',
    condition: (s) => s.punktskatt_enabled,
    priority: 'important',
    linkedReportType: null,
    generateDates: (year, settings) => {
      if (settings.vat_registered) {
        return Array.from(
          { length: 12 },
          (_, month) => getVatDeadlineForPeriod('monthly', year, month + 1, settings)!,
        )
      }
      const instances: DeadlineInstance[] = []
      for (let month = 0; month < 12; month++) {
        const deadlineMonth = (month + 1) % 12
        const deadlineYear = month === 11 ? year + 1 : year
        const day = deadlineMonth === 0 || deadlineMonth === 7 ? 17 : 12
        instances.push({
          day,
          month: deadlineMonth,
          year: deadlineYear,
          period: `${year}-${String(month + 1).padStart(2, '0')}`,
          periodLabel: getMonthLabel(month, year),
        })
      }
      return instances
    },
  },

  // Fyllnadsinbetalning: an extra payment to the skattekonto that stops
  // kostnadsränta on the coming kvarskatt (SFL 65 kap. 4 § andra stycket,
  // 6 and 18 §§). Parts over 30 000 kr must be on skattekontot by the 12th of
  // the second month after the beskattningsår ends (12 Feb for calendar
  // years); the remainder by the 3rd of the fifth month (3 May). For a
  // juridisk person these months count from the grouped beskattningsår of
  // SFL 3 kap. 5 § (groupedBeskattningsarEndMonth): a räkenskapsår ending in
  // October has the calendar year's 12 February and 3 May, as Skatteverket's
  // tables publish them. Both dates are generated since the app cannot know
  // the kvarskatt amount; the labels say which part each date covers.
  {
    type: 'fyllnadsinbetalning',
    titleTemplate: 'Fyllnadsinbetalning {periodLabel}',
    description: 'Extra inbetalning av preliminärskatt för att undvika kostnadsränta',
    condition: (s) => s.fyllnadsinbetalning_enabled,
    priority: 'normal',
    linkedReportType: null,
    generateDates: (year, settings) => {
      const results: DeadlineInstance[] = []
      for (const { endMonth: fyEndMonth, endYear: fyEndYear } of fiscalYearsEndingIn([year - 1, year], settings)) {
        const fyLabel = getFiscalYearLabel(fyEndMonth, fyEndYear)
        const { over30k, rest } = fyllnadsinbetalningDays(fyEndMonth, fyEndYear, settings)
        if (over30k.year === year) {
          results.push({
            ...over30k,
            period: `${fyLabel}-over30k`,
            periodLabel: `belopp över 30 000 kr, beskattningsår ${fyLabel}`,
          })
        }
        if (rest.year === year) {
          results.push({
            ...rest,
            period: `${fyLabel}-rest`,
            periodLabel: `resterande belopp, beskattningsår ${fyLabel}`,
          })
        }
      }
      return results
    },
  },

  // Kvarskatt: the payment date is copied exactly from the final tax notice
  // or reassessment decision, or from the förfallodag of the slutlig skatt on
  // the synced skattekonto. It must not be estimated or moved to a banking
  // day because Skatteverket has already determined the statutory due date.
  // A notice and the skattekonto on the same day are one kvarskatt: the
  // notice's row, with the amount the skattekonto states.
  {
    type: 'kvarskatt',
    titleTemplate: 'Kvarskatt {periodLabel}',
    description: 'Kvarskatt enligt slutskattebesked, omprövningsbeslut eller skattekontot',
    condition: (s) => (s.tax_assessment_notices?.length ?? 0) > 0 || (s.skattekonto_charges?.kvarskatt.length ?? 0) > 0,
    priority: 'critical',
    linkedReportType: null,
    skipBankingDayAdjustment: true,
    generateDates: (year, settings) => {
      const fromSkattekonto = new Map((settings.skattekonto_charges?.kvarskatt ?? []).map((c) => [c.dueDate, c]))
      const notices = settings.tax_assessment_notices ?? []
      const instances: DeadlineInstance[] = notices
        .filter((notice) => Number(notice.paymentDueDate.slice(0, 4)) === year)
        .map((notice) => ({
          ...isoDateParts(notice.paymentDueDate),
          year,
          period: `notice:${notice.id}`,
          periodLabel: withChargeAmount(
            notice.decisionType === 'reassessment'
              ? `omprövning, ${notice.fiscalPeriodName}`
              : `slutskattebesked, ${notice.fiscalPeriodName}`,
            fromSkattekonto.get(notice.paymentDueDate),
          ),
          taxAssessmentNoticeId: notice.id,
        }))
      const noticeDates = new Set(notices.map((notice) => notice.paymentDueDate))
      for (const charge of fromSkattekonto.values()) {
        if (noticeDates.has(charge.dueDate) || isoDateParts(charge.dueDate).year !== year) continue
        instances.push({
          ...isoDateParts(charge.dueDate),
          period: `skattekonto-${charge.dueDate}`,
          periodLabel: withChargeAmount('enligt skattekontot', charge),
        })
      }
      return instances
    },
  },

  // Kontrolluppgifter: annual income statements to Skatteverket, due 31
  // January after the income year (SFL 24 kap. 1 §). Accounted makes KU31
  // and KU20 for an aktiebolag; the others a form may owe are named, with
  // Skatteverket's sentence on when, by kontrolluppgifterOutsideAccounted
  // (lib/tax/kontrolluppgifter-outside-accounted.ts).
  // KU31 (utdelning) is never covered by the monthly AGI, so a fåmansbolag
  // paying utdelning must file it separately even when all salaries are
  // AGI-reported. Opt-in: the user confirms the flag in tax settings, where
  // a ledger-derived signal (2898 utdelning, 2393/2893 ägarlån) suggests it.
  {
    type: 'kontrolluppgifter',
    titleTemplate: 'Kontrolluppgifter {periodLabel}',
    description: 'Kontrolluppgifter till Skatteverket (KU31, KU20 och de övriga typer företaget kan vara skyldigt att lämna)',
    condition: (s) => s.kontrolluppgifter_enabled,
    priority: 'important',
    linkedReportType: null,
    generateDates: (year) => {
      // Due 31 January for the previous income year (always calendar year:
      // kontrolluppgifter follow the income year, not the räkenskapsår).
      return [
        { day: 31, month: 0, year, period: `${year - 1}`, periodLabel: `${year - 1}` },
      ]
    },
  },

  // Begäran om utbetalning (ROT/RUT and grön teknik): the payout request for
  // deductions given during year Y must reach Skatteverket by 31 January of
  // year Y+1 (Lag 2009:194 8 § for ROT/RUT; for grön teknik Skatteverket:
  // "senast den 31 januari året efter att din kund betalade för
  // installationen"). Missing the date forfeits the payout on account 1513,
  // so this is the one deadline where lateness costs the principal, not a
  // fee. Keyed on PAYMENT years (buyer paid), never invoice dates: rows only
  // exist for years present in rot_rut_payment_years, which counts every
  // deduction kind. The type keeps its name (identity is
  // tax_deadline_type:tax_period, so the title can change safely).
  {
    type: 'rot_rut_begaran',
    titleTemplate: 'Begäran om utbetalning ROT/RUT och grön teknik {periodLabel}',
    description: 'Begäran om utbetalning för ROT/RUT-avdrag och skattereduktion för grön teknik till Skatteverket',
    condition: (s) => s.rot_rut_enabled,
    priority: 'critical',
    linkedReportType: null,
    generateDates: (year, settings) => {
      if (!(settings.rot_rut_payment_years ?? []).includes(year - 1)) {
        return []
      }
      return [
        { day: 31, month: 0, year, period: `${year - 1}`, periodLabel: `${year - 1}` },
      ]
    },
  },

  // Inkomstdeklaration (EF) - 2 maj
  {
    type: 'inkomstdeklaration_ef',
    titleTemplate: 'Inkomstdeklaration + NE-bilaga {periodLabel}',
    description: 'Inkomstdeklaration för enskild firma',
    condition: (s) => isEntityType(s.entity_type) && filesIncomeReturn(s.entity_type) === 'NE',
    priority: 'critical',
    linkedReportType: 'ne-declaration',
    generateDates: (year, settings) => {
      // The beskattningsår for the näringsverksamhet is the räkenskapsår
      // (IL 1 kap. 13 § andra stycket), declared by 2 May the year after it
      // ends (SFL 32 kap. 1 §): none is due for a calendar year in which no
      // räkenskapsår ends, such as the start of an extended first year.
      if (fiscalYearsEndingIn([year - 1], settings).length === 0) return []
      return [
        { day: 2, month: 4, year, period: `${year - 1}`, periodLabel: `${year - 1}` },
      ]
    },
  },

  // Inkomstdeklaration (AB): digital filing deadlines per Skatteverket lookup table
  {
    type: 'inkomstdeklaration_ab',
    titleTemplate: 'Inkomstdeklaration AB {periodLabel}',
    description: 'Inkomstdeklaration för aktiebolag',
    condition: underAktiebolagLaw,
    priority: 'critical',
    linkedReportType: null,
    generateDates: ink2DigitalFilingDates,
  },

  // Årsredovisning (AB): 7 months after fiscal year end, the förseningsavgift limit of ÅRL 8 kap. 6 §
  {
    type: 'arsredovisning',
    titleTemplate: 'Årsredovisning till Bolagsverket {periodLabel}',
    description: 'Årsredovisning för aktiebolag',
    condition: underAktiebolagLaw,
    priority: 'critical',
    linkedReportType: null,
    generateDates: bolagsverketFilingDates,
  },

  // Årsstämma (AB): within 6 months of FY end per ABL 7 kap. 10 §. Replaces
  // the former non-statutory 'bokslut' milestone (3 months had no legal
  // basis). The stämma gates the årsredovisning chain: the AR is presented
  // and adopted there, and the Bolagsverket filing (arsredovisning row,
  // 7 months) requires the adopted AR.
  {
    type: 'arsstamma',
    titleTemplate: 'Årsstämma räkenskapsår {periodLabel}',
    description: 'Årsstämma för aktiebolag (senast sex månader efter räkenskapsårets utgång)',
    condition: underAktiebolagLaw,
    priority: 'important',
    linkedReportType: null,
    generateDates: annualMeetingDates,
  },

  // Förenklat årsbokslut (ideell förening, BFNAR 2010:1): upprättat så snart
  // det kan ske, senast sex månader efter räkenskapsårets utgång (BFL 6 kap.
  // 7 §). Nothing is filed: the document is kept with the books. The date is
  // the årsstämma's last day of the month six months on.
  {
    type: 'forenklat_arsbokslut',
    titleTemplate: 'Förenklat årsbokslut räkenskapsår {periodLabel}',
    description:
      'Det förenklade årsbokslutet ska vara upprättat och undertecknat av styrelsen senast sex månader efter räkenskapsårets utgång (BFL 6 kap. 7 §)',
    condition: (s) => isEntityType(s.entity_type) && preparesForenklatArsbokslut(s.entity_type) !== null,
    priority: 'important',
    linkedReportType: null,
    generateDates: annualMeetingDates,
  },

  // Inkomstdeklaration 2 (ekonomisk förening): every ekonomisk förening
  // files whatever its income (SFL 30 kap. 4 § 1, IL 65 kap. 10 §), on the
  // aktiebolag's digital filing schedule (32 kap. 2 §). Separate rule so the
  // deadline carries the association's own wording.
  {
    type: 'inkomstdeklaration_ekonomisk_forening',
    titleTemplate: 'Inkomstdeklaration 2 {periodLabel}',
    description: 'Inkomstdeklaration 2 (INK2) för ekonomisk förening',
    condition: (s) => underEkonomiskForeningLaw(s) && filesIncomeReturn(s.entity_type) === 'INK2',
    priority: 'critical',
    linkedReportType: null,
    generateDates: ink2DigitalFilingDates,
  },

  // Inkomstdeklaration 2 for an ekonomisk förening whose return the product
  // does not prepare: a bostadsrättsförening (the profile's incomeReturn is
  // null until the äkta/oäkta split is modelled). The duty does not wait for
  // the product: "Alla bostadsrättsföreningar ska lämna in Inkomstdeklaration
  // 2" (Skatteverket, Deklarera åt en bostadsrättsförening), on the same
  // dates. The title says the return is prepared outside Accounted, and the
  // row links no report. It keeps the ekonomisk förening type on purpose:
  // redate_fiscal_period, delete_empty_fiscal_period, the årsredovisning
  // flow's INK2 lookup and the calendar export name that type. The two
  // conditions exclude each other, so no company gets both (pinned in
  // deadline-config.test.ts).
  {
    type: 'inkomstdeklaration_ekonomisk_forening',
    titleTemplate: 'Inkomstdeklaration 2 {periodLabel} (upprättas utanför Accounted)',
    description:
      'Inkomstdeklaration 2 (INK2): alla bostadsrättsföreningar ska lämna den. Accounted tar inte fram deklarationen för en bostadsrättsförening; den upprättas utanför Accounted och lämnas till Skatteverket.',
    condition: (s) => underEkonomiskForeningLaw(s) && filesIncomeReturn(s.entity_type) === null,
    priority: 'critical',
    linkedReportType: null,
    generateDates: ink2DigitalFilingDates,
  },

  // Inkomstdeklaration 3 for the form whose return the product prepares as
  // INK3 (ideell förening, lib/reports/ink3). Read from the profile, not the
  // form name, so another INK3 form gets the deadline with its profile.
  // While Skatteverket's befrielse from särskild uppgift lasts
  // (ink3_exempt_through, SFL 33 kap. 4 §) the räkenskapsår it covers get no
  // row: "Föreningen får ingen deklaration på fem år om Skatteverket godkänner
  // ansökan." (Skatteverket's deklarationsguide). A förening that owes an
  // inkomstdeklaration under SFL 30 kap. 4 § (taxable income over the
  // grundavdrag, punkt 2, or underlag for fastighetsskatt, fastighetsavgift,
  // särskild löneskatt or avkastningsskatt, punkt 4) must still file: its
  // answer (income_return_required true) keeps the row through the
  // befrielse. One that has answered that it files no inkomstdeklaration
  // gets the särskild uppgift row below instead; the two conditions exclude
  // each other (pinned in deadline-config-ink3.test.ts).
  {
    type: 'inkomstdeklaration_ideell_forening',
    titleTemplate: 'Inkomstdeklaration 3 {periodLabel}',
    description: 'Inkomstdeklaration 3 (INK3) för ideell förening',
    condition: (s) =>
      isEntityType(s.entity_type) && filesIncomeReturn(s.entity_type) === 'INK3' && answeredIncomeReturn(s) !== false,
    priority: 'critical',
    linkedReportType: 'ink3-declaration',
    generateDates: ink3FilingDates,
  },

  // The särskild uppgift of a förening that has answered that it files no
  // inkomstdeklaration. An allmännyttig förening, undantagen från
  // skattskyldighet, still files it, by the inkomstdeklaration's last day:
  // "Stiftelser, ideella föreningar och registrerade trossamfund som är
  // undantagna från skattskyldighet för inkomst ska lämna särskilda
  // uppgifter" (SFL 33 kap. 3 §), which "ska ha kommit in till Skatteverket
  // senast den sista dagen för inkomstdeklaration enligt 32 kap. 2 §" (33
  // kap. 10 §), late at a förseningsavgift (48 kap. 1 §). Skatteverket:
  // "Om föreningen eller trossamfundet uppfyller kraven för att vara
  // allmännyttig och bara har skattefri verksamhet ska du bara lämna in
  // bilagan särskild uppgift tillsammans med deklarationens första sida."
  // Whether the förening is allmännyttig is its own statement per
  // räkenskapsår in the INK3 underlag, not a setting, so the title says whom
  // the row concerns; a befrielse removes it as before. Same type: the
  // uppgift is filed on Inkomstdeklaration 3, which the linked report
  // prepares (INK3SUF and the first page).
  {
    type: 'inkomstdeklaration_ideell_forening',
    titleTemplate: 'Särskild uppgift {periodLabel} (allmännyttig förening)',
    description:
      'Särskild uppgift med Inkomstdeklaration 3:s första sida, för en allmännyttig förening som inte ska lämna inkomstdeklaration (33 kap. 3 och 10 §§ skatteförfarandelagen)',
    condition: (s) =>
      isEntityType(s.entity_type) && filesIncomeReturn(s.entity_type) === 'INK3' && answeredIncomeReturn(s) === false,
    priority: 'critical',
    linkedReportType: 'ink3-declaration',
    generateDates: ink3FilingDates,
  },

  // Årsredovisning och revisionsberättelse (ekonomisk förening): within a
  // month of the föreningsstämma and seven months of the fiscal year end
  // (ÅRL 8 kap. 3 and 6 §§; mandatory for every
  // ekonomisk förening for financial years beginning 1 January 2025 or
  // later). The revisionsberättelse is always part of the filing because the
  // association must have a revisor (EFL 8 kap. 1 §). A bostadsrättsförening
  // is an ekonomisk förening (BRL 1 kap. 1 §) and files alike.
  {
    type: 'arsredovisning_ekonomisk_forening',
    titleTemplate: 'Årsredovisning och revisionsberättelse till Bolagsverket {periodLabel}',
    description:
      'Ekonomisk förening: årsredovisning och revisionsberättelse ska ha kommit in till Bolagsverket senast en månad efter att föreningsstämman fastställt balans- och resultaträkningen, och senast sju månader efter räkenskapsårets utgång (ÅRL 8 kap. 3 och 6 §§)',
    condition: underEkonomiskForeningLaw,
    priority: 'critical',
    linkedReportType: null,
    generateDates: bolagsverketFilingDatesEkonomiskForening,
  },

  // Ordinarie föreningsstämma: within six months of the fiscal year end (EFL
  // 6 kap. 9 §). The stämma adopts the balance and income statements and
  // decides the result disposition (EFL 6 kap. 10 §); årsredovisning and
  // revisionsberättelse must be available to members at least two weeks
  // before it (EFL 6 kap. 23 §) and the revisor must deliver the report to
  // the board at least three weeks before it (EFL 8 kap. 32 §). A
  // bostadsrättsförening holds it under the same rules (BRL 9 kap. 14 §).
  {
    type: 'foreningsstamma',
    titleTemplate: 'Ordinarie föreningsstämma räkenskapsår {periodLabel}',
    description:
      'Ekonomisk förening: ordinarie föreningsstämma hålls senast sex månader efter räkenskapsårets utgång (EFL 6 kap. 9 §); årsredovisning och revisionsberättelse ska finnas tillgängliga för medlemmarna minst två veckor före stämman (EFL 6 kap. 23 §)',
    condition: underEkonomiskForeningLaw,
    priority: 'important',
    linkedReportType: null,
    generateDates: annualMeetingDates,
  },
]

/**
 * The deadline types above that date an income return, by the blankett the
 * legal form files (filings.incomeReturn): an INK2 is dated for an aktiebolag
 * and for an ekonomisk förening, an INK3 for an ideell förening. Read when
 * Skatteverket reports a return as filed, to tick off the year's row.
 */
export const INCOME_RETURN_DEADLINE_TYPES: Readonly<Record<'INK2' | 'INK3', readonly TaxDeadlineType[]>> = {
  INK2: ['inkomstdeklaration_ab', 'inkomstdeklaration_ekonomisk_forening'],
  INK3: ['inkomstdeklaration_ideell_forening'],
}

/**
 * The general filing duty for an ekonomisk förening applies to financial
 * years beginning on or after 1 January 2025 (ÅRL 8 kap. 3 § as amended;
 * Bolagsverket, "Årsredovisning för ekonomisk förening"). Earlier years only
 * had to be filed by större föreningar, which the deadline settings cannot
 * tell apart, so no instance is generated for them: a räkenskapsår that
 * started before that date gets no filing deadline.
 */
const EKONOMISK_FORENING_FILING_DUTY_FROM = '2025-01-01'

function bolagsverketFilingDatesEkonomiskForening(
  year: number,
  settings: CompanySettingsForDeadlines,
): DeadlineInstance[] {
  return monthsAfterFiscalYearEnd(
    7,
    year,
    fiscalYearsEndingIn([year - 1, year], settings)
      .filter((fy) => fy.start >= EKONOMISK_FORENING_FILING_DUTY_FROM),
  )
}

/**
 * The raw statutory day the tax and employer contributions declared in one
 * month's AGI must be on the skattekonto (62 kap. 3 § SFL): the AGI deadline
 * itself, the 12th of the following month (17th in January and August), or,
 * for an employer above the SEK 40M VAT taxable base who files on the 26th,
 * the skatteinbetalning day (the 12th, 17th in January). Read from the two
 * configs above, so the payment day and the deadline list never disagree.
 * Banking-day adjustment is left to callers, as for getVatDeadlineForPeriod.
 */
export function getAgiPaymentDeadlineForPeriod(
  year: number,
  month: number,
  settings: { vat_registered: boolean; vat_taxable_base_over_40m: boolean },
): DeadlineInstance | null {
  const storforetag = settings.vat_registered && settings.vat_taxable_base_over_40m
  return agiPeriodInstance(storforetag ? 'skatteinbetalning' : 'arbetsgivardeklaration', year, month, storforetag)
}

/** One AGI period's row of one of the two configs above, before it is moved to a banking day. */
function agiPeriodInstance(
  type: 'skatteinbetalning' | 'arbetsgivardeklaration',
  year: number,
  month: number,
  storforetag: boolean,
): DeadlineInstance | null {
  if (month < 1 || month > 12) return null
  const config = TAX_DEADLINE_CONFIGS.find((c) => c.type === type)
  if (!config) return null
  // Both generators read only these fields. The payment month exists whether
  // or not the employer is säsongsregistrerad, so that filter stays off.
  const generatorSettings = {
    vat_registered: storforetag,
    vat_taxable_base_over_40m: storforetag,
    employer_seasonal: false,
  } as CompanySettingsForDeadlines
  const period = `${year}-${String(month).padStart(2, '0')}`
  return config.generateDates(year, generatorSettings).find((instance) => instance.period === period) ?? null
}

/**
 * The day (YYYY-MM-DD) one AGI period's tax and employer contributions must be
 * on the skattekonto: getAgiPaymentDeadlineForPeriod moved to the first
 * banking day on or after it, as a förfallodag on a weekend or holiday moves
 * to the next banking day. The one answer for every surface that shows or
 * pays it (the run page's tax payment panel, Betala via banken).
 */
export function getAgiPaymentDueDate(
  year: number,
  month: number,
  settings: { vat_registered: boolean; vat_taxable_base_over_40m: boolean },
): string | null {
  const instance = getAgiPaymentDeadlineForPeriod(year, month, settings)
  if (!instance) return null
  // Local noon: the day never shifts whatever the process time zone is.
  const due = getNextBankingDay(new Date(instance.year, instance.month, instance.day, 12))
  return `${due.getFullYear()}-${String(due.getMonth() + 1).padStart(2, '0')}-${String(due.getDate()).padStart(2, '0')}`
}

/**
 * The last day (YYYY-MM-DD) to file one period's AGI: the
 * arbetsgivardeklaration row's own date (the 26th above the SEK 40M VAT
 * taxable base, where the tax is paid earlier). For a period the deadline
 * list has no row for.
 */
export function getAgiFilingDueDate(
  year: number,
  month: number,
  settings: { vat_registered: boolean; vat_taxable_base_over_40m: boolean },
): string | null {
  const storforetag = settings.vat_registered && settings.vat_taxable_base_over_40m
  const instance = agiPeriodInstance('arbetsgivardeklaration', year, month, storforetag)
  return instance && bankingDayIso(instance)
}

/**
 * The last day (YYYY-MM-DD) a begäran om utbetalning for ROT, RUT or grön
 * teknik may reach Skatteverket for work the buyer paid in `paymentYear`: the
 * rot_rut_begaran row's date, 31 January the year after ("senast den 31
 * januari året efter det beskattningsår då arbetet betalades", lag 2009:194
 * 8 §; lag 2020:1066 8 §), moved to the next banking day as the row is ("får
 * åtgärden vidtas nästa vardag", lag 1930:173 2 §). Read from the config
 * above, so the file warning and the deadline list never disagree: 31 January
 * 2027 is a Sunday, so 2026 payments may be requested on Monday 1 February.
 */
export function getRotRutBegaranLastDay(paymentYear: number): string | null {
  const config = TAX_DEADLINE_CONFIGS.find((c) => c.type === 'rot_rut_begaran')
  if (!config) return null
  // The generator reads only these fields.
  const generatorSettings = {
    rot_rut_enabled: true,
    rot_rut_payment_years: [paymentYear],
  } as CompanySettingsForDeadlines
  const instance = config.generateDates(paymentYear + 1, generatorSettings)[0]
  if (!instance) return null
  // Local noon: the day never shifts whatever the process time zone is.
  const due = getNextBankingDay(new Date(instance.year, instance.month, instance.day, 12))
  return `${due.getFullYear()}-${String(due.getMonth() + 1).padStart(2, '0')}-${String(due.getDate()).padStart(2, '0')}`
}

/** A day as a deadline instance places it: 0-indexed month. */
export interface DeadlineDay {
  day: number
  month: number
  year: number
}

/**
 * The month (1-12, in the räkenskapsår's end year) the beskattningsår of a
 * räkenskapsår ending in `fyEndMonth` ends in, for the dates SFL 3 kap. 5 §
 * groups: the grouped one for a juridisk person
 * (groupedBeskattningsarEndMonth); a form bound to the calendar year
 * (enskild firma, a fysisk person) keeps its own.
 */
function taxYearEndMonthOf(fyEndMonth: number, settings: { entity_type?: EntityType | string | null }): number {
  return boundToCalendarYear(settings) ? fyEndMonth : groupedBeskattningsarEndMonth(fyEndMonth)
}

/** Day `day` of the month `monthsAfter` months after month `month1` (1-12) of `year`. */
function dayMonthsAfter(day: number, month1: number, year: number, monthsAfter: number): DeadlineDay {
  const index = month1 - 1 + monthsAfter
  return { day, month: ((index % 12) + 12) % 12, year: year + Math.floor(index / 12) }
}

/**
 * The two fyllnadsinbetalning days of the räkenskapsår ending in `fyEndMonth`
 * (1-12) of `fyEndYear`, before the banking-day move. No kostnadsränta runs
 * on a kvarskatt paid in by the 12th of the second month after the
 * beskattningsår, and none on up to 30 000 kr of it paid in by the 3rd of the
 * fifth month (SFL 65 kap. 4 § andra stycket and 6 §): the part over
 * 30 000 kr by `over30k`, the rest by `rest`. For a juridisk person the
 * months count from the grouped beskattningsår of SFL 3 kap. 5 §, which
 * names 65 kap. 6 §: a räkenskapsår ending in October has the calendar year's
 * 12 February and 3 May, as Skatteverket's tables publish them.
 */
export function fyllnadsinbetalningDays(
  fyEndMonth: number,
  fyEndYear: number,
  settings: { entity_type?: EntityType | string | null },
): { over30k: DeadlineDay; rest: DeadlineDay } {
  const taxYearEndMonth = taxYearEndMonthOf(fyEndMonth, settings)
  return {
    over30k: dayMonthsAfter(12, taxYearEndMonth, fyEndYear, 2),
    rest: dayMonthsAfter(3, taxYearEndMonth, fyEndYear, 5),
  }
}

/**
 * The first and last day (YYYY-MM-DD) of the months the debiterad F-skatt of
 * the räkenskapsår ending in `fyEndMonth` of `fyEndYear` is paid in: "från och
 * med beskattningsårets andra månad till och med månaden efter
 * beskattningsårets utgång" (SFL 62 kap. 4 § första stycket), counted for a
 * juridisk person from the grouped beskattningsår of SFL 3 kap. 5 §, which
 * names that paragraph. A beskattningsår of twelve months.
 */
export function fSkattPaymentWindow(
  fyEndMonth: number,
  fyEndYear: number,
  settings: { entity_type?: EntityType | string | null },
): { from: string; to: string } {
  const taxYearEndMonth = taxYearEndMonthOf(fyEndMonth, settings)
  const first = dayMonthsAfter(1, taxYearEndMonth, fyEndYear, -10)
  const last = dayMonthsAfter(1, taxYearEndMonth, fyEndYear, 1)
  return {
    from: isoDate(first.year, first.month + 1, 1),
    to: isoDate(last.year, last.month + 1, lastDayOfMonth(last.year, last.month + 1)),
  }
}

/**
 * The F-skatt förfallodagar of `year` from the debitering the company states
 * (preliminary_tax_monthly, preliminary_tax_first_due_date), one per month
 * (SFL 62 kap. 4 §), before the banking-day move. The cash forecast places
 * the stated amount on the same days (lib/forecast/adapters/tax.ts).
 */
export function statedFSkattInstances(
  year: number,
  settings: Pick<CompanySettingsForDeadlines, 'vat_registered' | 'vat_taxable_base_over_40m' | 'preliminary_tax_first_due_date'>,
): DeadlineInstance[] {
  // Small-company förfallodagar are the 12th, with the 17th in January
  // and August; storföretag (VAT taxable base over SEK 40M) keep the
  // 12th in August, January-only 17th (62 kap. 3-4 §§ SFL and
  // Skatteverket's published storföretag calendar).
  const storforetag = settings.vat_registered && settings.vat_taxable_base_over_40m
  // A company whose first debitering comes later (F-skatt approved during
  // the year) owes nothing before the first förfallodag of Skatteverket's
  // decision. Compared by month: each month has one förfallodag, so the
  // date's month is the first row whatever day was typed.
  const firstMonth = settings.preliminary_tax_first_due_date?.slice(0, 7) ?? null
  const instances: DeadlineInstance[] = []
  for (let month = 0; month < 12; month++) {
    const period = `${year}-${String(month + 1).padStart(2, '0')}`
    if (firstMonth !== null && period < firstMonth) continue
    instances.push({
      day: month === 0 || (month === 7 && !storforetag) ? 17 : 12,
      month,
      year,
      period,
      periodLabel: getMonthLabel(month, year),
    })
  }
  return instances
}

/** A YYYY-MM-DD date as a deadline instance places it (0-indexed month). */
function isoDateParts(iso: string): { day: number; month: number; year: number } {
  return { day: Number(iso.slice(8, 10)), month: Number(iso.slice(5, 7)) - 1, year: Number(iso.slice(0, 4)) }
}

/** A period label with the amount Skatteverket's charge states, when it states one. */
function withChargeAmount(label: string, charge: SkattekontoDecidedCharge | undefined): string {
  return charge?.amount != null ? `${label}: ${formatKronor(charge.amount)}` : label
}

/**
 * Helper to get month label in Swedish
 */
function getMonthLabel(month: number, year: number): string {
  const months = [
    'januari', 'februari', 'mars', 'april', 'maj', 'juni',
    'juli', 'augusti', 'september', 'oktober', 'november', 'december'
  ]
  return `${months[month]} ${year}`
}

/**
 * The last day (YYYY-MM-DD) kontrolluppgifter (KU10, KU20, KU31) for
 * `incomeYear` may reach Skatteverket: the kontrolluppgifter row's date, 31
 * January the year after ("senast den 31 januari närmast följande
 * kalenderår", SFL 24 kap. 1 §), moved to the next banking day as the row is
 * ("får åtgärden vidtas nästa vardag", lag 1930:173 2 §). Read from the
 * config above, so the Bolaget KU31 reminder, the KU31 and KU20 status and
 * the deadline list never disagree: 31 January 2027 is a Sunday, so
 * inkomstår 2026 is due Monday 1 February 2027.
 */
export function getKontrolluppgifterLastDay(incomeYear: number): string {
  const config = TAX_DEADLINE_CONFIGS.find((c) => c.type === 'kontrolluppgifter')!
  // The generator reads no settings: kontrolluppgifter follow the income year.
  const instance = config
    .generateDates(incomeYear + 1, {} as CompanySettingsForDeadlines)
    .find((i) => i.period === `${incomeYear}`)!
  // Local noon: the day never shifts whatever the process time zone is.
  const due = getNextBankingDay(new Date(instance.year, instance.month, instance.day, 12))
  return `${due.getFullYear()}-${String(due.getMonth() + 1).padStart(2, '0')}-${String(due.getDate()).padStart(2, '0')}`
}

/**
 * Get all applicable deadline configs for given company settings.
 *
 * When the recorded fiscal periods prove when the company's bookkeeping
 * began (bookkeepingStartFor), no monthly or quarterly declaration is due for
 * a period that ended before it: a company registered mid-quarter has no
 * momsdeklaration for the quarter before. Applied here, the one source both
 * the generator and the backfill detection read: if only one side dropped
 * those periods, the nightly repair would regenerate the company forever.
 */
export function getApplicableDeadlineConfigs(
  settings: CompanySettingsForDeadlines
): TaxDeadlineConfig[] {
  const configs = TAX_DEADLINE_CONFIGS.filter((config) => config.condition(settings))
  const bookkeepingStart = bookkeepingStartFor(settings)
  if (bookkeepingStart === null) return configs

  return configs.map((config) => ({
    ...config,
    generateDates: (year: number, s: CompanySettingsForDeadlines) =>
      config.generateDates(year, s).filter((instance) => {
        const periodEnd = reportingPeriodEnd(instance.period)
        return periodEnd === null || periodEnd >= bookkeepingStart
      }),
  }))
}
