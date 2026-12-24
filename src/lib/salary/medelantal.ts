/**
 * Medelantal anställda: time-weighted FTE average across a fiscal period.
 *
 * Per ÅRL 5:20 § the medelantal disclosure is the average number of
 * full-time-equivalent employees over the räkenskapsår, not a snapshot
 * headcount. An employee hired on July 1 of a calendar-year FY counts as
 * 0.5; an employee on 50 % degree employed all year counts as 0.5; an
 * employee hired Mar 1 at 80 % and terminated Aug 31 counts as
 *   (184 days / 365 days) × 0.80 ≈ 0.40.
 *
 * Inputs come from public.employees:
 *   - employment_start: required (DATE NOT NULL)
 *   - employment_end: optional (DATE), when null, employee is still active
 *     on the period end date
 *   - employment_degree: 0 < degree <= 100, default 100
 *
 * The result is rounded to the nearest whole employee per Swedish ÅR
 * disclosure convention (Skatteverket / FAR practice; ÅRL doesn't specify
 * a precision but whole numbers are universal in K2 ÅR for mindre företag).
 */

export interface EmployeePeriodInput {
  employment_start: string
  employment_end: string | null
  /** 0 < degree <= 100. 100 = full-time. */
  employment_degree: number
}

/** A row of the register as medelantalOfYear reads it. */
export interface RegisteredPerson extends EmployeePeriodInput {
  employment_type?: string | null
}

/** Inclusive day count between two ISO dates (UTC). 2025-01-01..2025-12-31 = 365. */
function inclusiveDays(startIso: string, endIso: string): number {
  const start = new Date(`${startIso}T00:00:00Z`)
  const end = new Date(`${endIso}T00:00:00Z`)
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return 0
  if (end < start) return 0
  return Math.floor((end.getTime() - start.getTime()) / 86400000) + 1
}

/**
 * Compute the FTE-weighted medelantal anställda for a fiscal period.
 *
 * @param employees rows with employment_start / employment_end / employment_degree
 * @param periodStartIso fiscal period start (inclusive), ISO YYYY-MM-DD
 * @param periodEndIso fiscal period end (inclusive), ISO YYYY-MM-DD
 * @returns rounded whole-number medelantal, or 0 if no qualifying overlap
 */
export function computeMedelantalAnstallda(
  employees: EmployeePeriodInput[],
  periodStartIso: string,
  periodEndIso: string,
): number {
  const periodDays = inclusiveDays(periodStartIso, periodEndIso)
  if (periodDays === 0) return 0

  let totalFteDays = 0
  for (const e of employees) {
    const overlapStart =
      e.employment_start > periodStartIso ? e.employment_start : periodStartIso
    const employmentEnd = e.employment_end ?? periodEndIso
    const overlapEnd =
      employmentEnd < periodEndIso ? employmentEnd : periodEndIso
    if (overlapStart > overlapEnd) continue
    const overlapDays = inclusiveDays(overlapStart, overlapEnd)
    const degreeFactor = Math.min(100, Math.max(0, e.employment_degree)) / 100
    totalFteDays += overlapDays * degreeFactor
  }

  return Math.round(totalFteDays / periodDays)
}

/**
 * Whether anyone in the register was employed on some day of the period. An
 * average that rounds to 0 does not say so: someone employed a few hours a
 * week is an employee all the same. An end date before the start date holds no
 * day, as in the average.
 */
export function hadEmployeeInPeriod(
  employees: ReadonlyArray<Pick<EmployeePeriodInput, 'employment_start' | 'employment_end'>>,
  periodStartIso: string,
  periodEndIso: string,
): boolean {
  return employees.some(
    (e) =>
      e.employment_start <= periodEndIso
      && (!e.employment_end || (e.employment_end >= periodStartIso && e.employment_end >= e.employment_start)),
  )
}

/** Medelantal anställda in one räkenskapsår, as far as Accounted knows it. */
export interface YearMedelantal {
  /** The figure, or null when Accounted does not know it. */
  figure: number | null
  /**
   * Somebody was employed in the year, or may have been: it paid for work,
   * or the register has somebody on some day of it. A figure of 0 does not
   * say that nobody was: someone employed for less than half a full-time year
   * rounds to 0.
   */
  employed: boolean
}

/**
 * What a year paid for work: nothing; all of its salaries through salary runs
 * in Löner; or something Löner cannot answer for, as a salary booked by hand
 * or imported, or a year whose books are not in Accounted.
 */
export type YearPay = 'none' | 'salary_runs' | 'unexplained'

/**
 * The year's figure: the one typed on its årsredovisning (a manual override
 * on arsredovisning_narratives) when there is one, otherwise the FTE average
 * above, as far as the register is known to have everyone. A salary run pays
 * only who is in the register; whoever was paid in another way may be missing
 * there, and the average would leave them out. Null then, and when the runs
 * paid somebody but the register has nobody in the year.
 *
 * Null too when the register has a board member in the year. "Anställda är
 * arbetstagare i företagets tjänst", which is "inte den som bara fått i
 * uppdrag att sitta i ett aktiebolags styrelse" (BFNAR 2006:11 with its
 * comment). One who works in the company besides is, and Accounted cannot
 * tell the two apart.
 *
 * One reading per year (buildArsredovisningReport), so the note, the iXBRL
 * document and the size limits cannot disagree about the number.
 */
export function medelantalOfYear(year: {
  override: number | null | undefined
  register: readonly RegisteredPerson[]
  periodStart: string
  periodEnd: string
  pay: YearPay
}): YearMedelantal {
  const { override, register, periodStart, periodEnd, pay } = year
  const registered = register.filter((person) => hadEmployeeInPeriod([person], periodStart, periodEnd))
  const employed = registered.length > 0 || pay !== 'none'
  if (hasMedelantalOverride(override)) return { figure: Math.round(override), employed }
  const known =
    !registered.some((person) => person.employment_type === 'board_member')
    && (pay === 'none' || (pay === 'salary_runs' && registered.length > 0))
  return { figure: known ? computeMedelantalAnstallda(registered, periodStart, periodEnd) : null, employed }
}

/** Why a year that has books gives no figure (medelantalOfYear), for the person who is asked for it. */
export const MEDELANTAL_UNKNOWN_REASON =
  'året har lön eller annan ersättning som inte kommer från lönekörningar för anställda i Löner, eller en styrelseledamot där som också kan ha arbetat'

/**
 * The note's text while the year's figure is not known. Versions locked
 * before the figure was asked for hold these words, and holdsMissingMedelantal
 * finds them there, so they stay as they are.
 */
export const MEDELANTAL_MISSING_NOTE =
  'Uppgift om medelantal anställda saknas: ange antalet under Årsredovisning (not Medelantal anställda).'

/**
 * Whether the notes say that the year's figure is missing. ÅRL 5 kap. 20 §
 * owes it, so such a report is not locked (AR-NOTE-EMPLOYEES-UNKNOWN) and
 * such a version not filed (ACC-MEDELANTAL).
 */
export function holdsMissingMedelantal(notes: ReadonlyArray<{ body: string }>): boolean {
  return notes.some((note) => note.body === MEDELANTAL_MISSING_NOTE)
}

/** Whether a figure is typed for the year (0 included: "no employees" as a deliberate statement). */
export function hasMedelantalOverride(override: number | null | undefined): override is number {
  return typeof override === 'number' && Number.isFinite(override) && override >= 0
}
