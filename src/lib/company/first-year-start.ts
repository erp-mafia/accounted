import type { SupabaseClient } from '@supabase/supabase-js'
import { isFirstFiscalPeriod } from '@/lib/bookkeeping/validate-period-duration'
import { companyLaw, resolveCompanyEntityType } from '@/lib/company/entity-type'
import { readCompanyOrgNumber } from '@/lib/company/org-number'
import { snapshotIsOfCompany } from '@/lib/company/registered-form'
import { isIsoDateShaped } from '@/lib/invariants'
import { createLogger } from '@/lib/logger'
import type { EntityType } from '@/types'

const log = createLogger('company/first-year-start')

/**
 * Whether the company's first räkenskapsår starts on another day than
 * Bolagsverket has it.
 *
 * A previous program often records the first year from the 1st of the month
 * or the 1st of January, and an import takes the file's year as it stands. The
 * start is easy to correct while the year is open. Once the year is closed it
 * only moves within its month (closedYearRefusal in
 * core/bookkeeping/fiscal-year-service.ts), and a year whose annual report is
 * registered cannot be reopened, so the wrong date then follows into the next
 * annual report as the previous year's dates. It is therefore said when the
 * year is imported and before it is closed.
 *
 * What the register says is read from the snapshot the company already has
 * (companies.tic_snapshot): no register call is made, and a company without a
 * snapshot gets no answer. The registered annual report for the year decides
 * when there is one. Otherwise the registration day is compared, for a form
 * that cannot acquire rights or take on obligations before it is registered
 * (ABL 2 kap. 25 §, EFL 2 kap. 4 §), when it falls inside the year. A
 * registration before the year says nothing: the company may have earlier
 * years that are not here.
 *
 * Advisory: BFL 3 kap. does not name the day a first year starts on, so the
 * text gives the two days and asks a person to check. Nothing is moved or
 * refused.
 */
export interface FirstYearStartDifference {
  /** The day the year starts on in Accounted. */
  recorded: string
  /** The day it starts on according to Bolagsverket. */
  registered: string
  /** What the register's day comes from. */
  source: 'annual_report' | 'registration'
}

interface YearDates {
  period_start: string
  period_end: string
}

/** The parts of the snapshot read here. Unvalidated registry JSON, so every field is checked. */
export interface FirstYearRegisterFacts {
  /** Milliseconds since the epoch (CompanyLookupResult and the full profile alike). */
  registrationDate: unknown
  /** The annual reports Bolagsverket holds; absent in a snapshot from the onboarding lookup. */
  financialReports: unknown
}

/** The day of a register timestamp ("2025-03-17T00:00:00"), or null. */
function dayOf(value: unknown): string | null {
  const day = typeof value === 'string' ? value.slice(0, 10) : null
  return isIsoDateShaped(day) ? day : null
}

function registrationDay(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10)
}

/** The start days of the registered annual reports whose year ends on `periodEnd`. */
function reportedStarts(reports: unknown, periodEnd: string): string[] {
  if (!Array.isArray(reports)) return []
  return reports.flatMap((raw: unknown) => {
    if (!raw || typeof raw !== 'object') return []
    const report = raw as { periodStart?: unknown; periodEnd?: unknown; isInterimReport?: unknown }
    const start = dayOf(report.periodStart)
    return report.isInterimReport !== true && start && dayOf(report.periodEnd) === periodEnd ? [start] : []
  })
}

/** The difference for the company's first year, or null when the register agrees or does not say. */
export function firstYearStartDifference(
  firstYear: YearDates,
  register: FirstYearRegisterFacts,
  entityType: EntityType,
): FirstYearStartDifference | null {
  const recorded = firstYear.period_start
  const reported = reportedStarts(register.financialReports, firstYear.period_end)
  if (reported.length > 0) {
    return reported.includes(recorded) ? null : { recorded, registered: reported[0], source: 'annual_report' }
  }
  if (companyLaw(entityType) === null) return null
  const registered = registrationDay(register.registrationDate)
  if (!registered || registered <= recorded || registered > firstYear.period_end) return null
  return { recorded, registered, source: 'registration' }
}

/**
 * {@link firstYearStartDifference} for one of the company's years, read from
 * the database; null for a year that is closed or not its first. A failed read
 * throws.
 */
export async function readFirstYearStartDifference(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<FirstYearStartDifference | null> {
  const { data: periods, error: periodsError } = await supabase
    .from('fiscal_periods')
    .select('id, period_start, period_end, is_closed')
    .eq('company_id', companyId)
  if (periodsError) throw new Error(`fiscal_periods read failed: ${periodsError.message}`)
  const years = (periods ?? []) as (YearDates & { id: string; is_closed: boolean })[]
  const year = years.find((p) => p.id === fiscalPeriodId)
  if (!year || year.is_closed || !isFirstFiscalPeriod(year.period_start, years.map((p) => p.period_start))) return null

  const [{ data, error }, orgNumber] = await Promise.all([
    supabase
      .from('companies')
      .select(
        'entity_type, snapshot_org_number:tic_snapshot->>orgNumber, registration_date:tic_snapshot->registrationDate, financial_reports:tic_snapshot->financialReports',
      )
      .eq('id', companyId)
      .maybeSingle(),
    readCompanyOrgNumber(supabase, companyId),
  ])
  if (error) throw new Error(`companies read failed: ${error.message}`)
  const row = data as {
    entity_type?: unknown
    snapshot_org_number?: string | null
    registration_date?: unknown
    financial_reports?: unknown
  } | null
  if (!row || !snapshotIsOfCompany(row.snapshot_org_number, orgNumber)) return null
  return firstYearStartDifference(
    year,
    { registrationDate: row.registration_date, financialReports: row.financial_reports },
    await resolveCompanyEntityType(supabase, companyId, row.entity_type),
  )
}

/**
 * Swedish, user-facing: the bokslut's warning and the import result's.
 *
 * "När allt för året är importerat": a file, or the nightly Fortnox top-up,
 * whose year starts before the corrected day no longer finds the year. The
 * last sentence is for a move redate_fiscal_period refuses, such as one that
 * would leave a verifikat outside the year.
 */
export function firstYearStartSentence({ recorded, registered, source }: FirstYearStartDifference): string {
  const register =
    source === 'annual_report'
      ? `årsredovisningen som är registrerad hos Bolagsverket för året börjar ${registered}`
      : `företaget registrerades hos Bolagsverket ${registered}`
  return (
    `Räkenskapsåret börjar ${recorded} i Accounted, men ${register}. ` +
    'Kontrollera startdatumet. Är det fel rättar du det under Inställningar > Bokföring och skatt > Räkenskapsår när allt för året är importerat, ' +
    'men innan året stängs: sedan går det bara att ändra inom samma månad. Går det inte att ändra, kontakta supporten så hjälper vi dig.'
  )
}

/** Swedish, user-facing: said where the difference would have been, when it could not be read. */
export const FIRST_YEAR_START_NOT_CHECKED =
  'Räkenskapsårets startdatum kunde inte jämföras med Bolagsverkets uppgifter. ' +
  'Är det företagets första räkenskapsår, kontrollera startdatumet innan året stängs.'

/**
 * The bokslut readiness' warning for the year: none, or the sentence above.
 * Advisory, so a failed read refuses nothing, but the warning then says that
 * the start was not checked: silence would read as a start that agrees.
 */
export async function firstYearStartWarnings(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<string[]> {
  try {
    const difference = await readFirstYearStartDifference(supabase, companyId, fiscalPeriodId)
    return difference ? [firstYearStartSentence(difference)] : []
  } catch (err) {
    log.warn('first-year start check failed; the readiness says it was not made', {
      companyId,
      fiscalPeriodId,
      message: err instanceof Error ? err.message : String(err),
    })
    return [FIRST_YEAR_START_NOT_CHECKED]
  }
}
