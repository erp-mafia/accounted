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

/**
 * The figure the årsredovisning discloses: a manual override from
 * arsredovisning_narratives when the user has set one, otherwise the FTE
 * average above. One resolver so the PDF note, the iXBRL fact, and any
 * other reader cannot disagree about which number wins.
 */
export function resolveMedelantalAnstallda(
  override: number | null | undefined,
  employees: EmployeePeriodInput[],
  periodStartIso: string,
  periodEndIso: string,
): number {
  if (hasMedelantalOverride(override)) {
    return Math.round(override)
  }
  return computeMedelantalAnstallda(employees, periodStartIso, periodEndIso)
}

/**
 * The figure for the year before the one reported, or null when Accounted
 * does not know it: the year paid salaries, but nobody in the register was
 * employed in it and no figure is typed for it. So it is for a year imported
 * from another system. The iXBRL note then leaves its cell empty: 0 would say
 * that nobody was employed, and a mindre företag, the only size the document
 * is built for, owes no comparison figure in that note (BFNAR 2016:10 punkt
 * 3.10 and BFNAR 2012:1 punkt 3.5, with their comments).
 */
export function previousMedelantalAnstallda(
  override: number | null | undefined,
  employees: EmployeePeriodInput[],
  periodStartIso: string,
  periodEndIso: string,
  salaries: number | null | undefined,
): number | null {
  if (salaries && !hasMedelantalOverride(override) && !hadEmployeeInPeriod(employees, periodStartIso, periodEndIso)) {
    return null
  }
  return resolveMedelantalAnstallda(override, employees, periodStartIso, periodEndIso)
}

/**
 * Whether a manual medelantal figure is set (0 included: "no employees" as
 * a deliberate statement). The one predicate the resolver and the note
 * builder share, so "override wins" and "override is missing" agree.
 */
export function hasMedelantalOverride(override: number | null | undefined): override is number {
  return typeof override === 'number' && Number.isFinite(override) && override >= 0
}
