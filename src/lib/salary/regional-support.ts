import { truncateToWholeKronor } from '@/lib/money'
import { declaredAvgifterRowsForRun, type DeclaredAvgifterHybridRow, type DeclaredAvgifterRunRow } from './declared-avgifter'
import { carriesReducibleAvgift, roomAfterRdDeduction } from './rd-deduction'

/**
 * Regionalt stöd: the särskilt avdrag from arbetsgivaravgifterna for work at
 * a fast driftställe in a stödområde (PH 208).
 *
 * Law: lagen (2001:1170) om särskilda avdrag i vissa fall vid
 * avgiftsberäkningen (stödområdeslagen), 2 § as amended from 2026-01-01
 * (prop. 2025/26:24). The avdrag is 10 % of the avgiftsunderlag for
 * avgiftspliktig ersättning for work performed in näringsverksamhet at a
 * fast driftställe in stödområdet, at most 7 100 kr per month. Ersättning on
 * which only ålderspensionsavgift is paid (2 kap. 27 § socialavgiftslagen:
 * employees 67 or older at the start of the year) is no avgiftspliktig
 * ersättning under the lag. From 2026 the avdrag is a regionalt driftstöd
 * under GBER, and 4 § excludes stål, brunkol och kol, transport och
 * tillhörande infrastruktur, and a main activity in finans och försäkring or
 * koncernintern verksamhet.
 *
 * Two answers, both the employer's. company_settings.salary_regional_support:
 * the company has such a driftställe and no exclusion applies.
 * employees.regional_support (migration 20261213114634): this employee works
 * there. 5 § second paragraph: "I avgiftsunderlaget [...] ska endast ingå
 * sådan avgiftspliktig ersättning som avses i 2 § första stycket", pay for
 * work at that driftställe, so a company with employees both inside and
 * outside the stödområde declares the ones inside.
 * Both are frozen into the run's calculation_params at :calculate, so the
 * booking and the AGI of one run always read the same answer.
 *
 * AGI (Skatteverket, Teknisk beskrivning 1.1.18: Bilaga Fältlista, Kontroller,
 * Summering och beräkningsregler): HU fields UlagRegionaltStod FK471 and
 * AvdragRegionaltStod FK476, both or neither (S_106, S_108); FK476 at most
 * 10 % of FK471 and at most 7 100 kr (S_109, P_032: per koncern and
 * redovisningsperiod); FK471 at most the full-rate plus youth underlag
 * (B_002). Skatteverket's computed avgift IK587 subtracts FK476 and the filed
 * FK487 must equal it (B_006), so FK487, the booked 2731 and the payment are
 * the avgift AFTER the avdrag.
 *
 * The swedish-payroll skill does not cover regionalt stöd; the rules above
 * come from Skatteverket's pages (Regionalt stöd; Så här fyller du i
 * arbetsgivardeklarationen), the Teknisk beskrivning 1.1.18 files and the
 * proposition.
 *
 * Not covered (follow-up): FK463 Annat driftstöd, the driftstöd received
 * earlier in the year (the avdrag of its earlier months included, says
 * Skatteverket's page Regionalt stöd), which the settings text tells the
 * employer to fill in; a lower cap for a company sharing the 7 100 kr inside
 * a koncern; and an employee who works at driftställen both inside and
 * outside the stödområde, where only the pay for the work inside counts
 * (prop. 2001/02:45, commentary on 5 §). A ticked employee counts with all
 * their pay, so the form says to leave such an employee unticked.
 */

/** Avdrag in percent of the underlag (Skatteverket procentnyckel P_032). */
export const REGIONAL_SUPPORT_PERCENT = 10

/** Highest avdrag per redovisningsperiod, whole kronor (kontroll S_109). */
export const REGIONAL_SUPPORT_MAX_PER_PERIOD = 7100

/** The key the run's calculation_params snapshot carries the setting under. */
export const REGIONAL_SUPPORT_PARAM = 'salary_regional_support'

/**
 * The key beside it: the ids of the employees who worked in the stödområde
 * when the run was calculated. A run without the key was calculated when the
 * company answered for all its employees at once, and counts them all.
 */
export const REGIONAL_SUPPORT_EMPLOYEES_PARAM = 'salary_regional_support_employee_ids'

export interface RegionalSupport {
  /** FK471 UlagRegionaltStod, whole kronor. */
  underlag: number
  /** FK476 AvdragRegionaltStod, whole kronor, at most REGIONAL_SUPPORT_MAX_PER_PERIOD. */
  deduction: number
}

/** True when the run was calculated with regionalt stöd on (its frozen snapshot). */
export function regionalSupportEnabled(calculationParams: Record<string, unknown> | null | undefined): boolean {
  return calculationParams?.[REGIONAL_SUPPORT_PARAM] === true
}

/**
 * Whether an employee counts for a company with the setting on. Undefined is
 * a row read before the column's migration, when the company answered for
 * every employee.
 */
export function worksInSupportArea(employee: { regional_support?: boolean | null }): boolean {
  return employee.regional_support === undefined || employee.regional_support === true
}

/** The part of a run's snapshot this module reads back: nothing when the company's setting is off. */
export function regionalSupportSnapshot(enabled: boolean, employeeIds: string[]): Record<string, unknown> {
  if (!enabled) return {}
  return { [REGIONAL_SUPPORT_PARAM]: true, [REGIONAL_SUPPORT_EMPLOYEES_PARAM]: employeeIds }
}

/**
 * The run's rows whose employee counts. A row that cannot say which employee
 * it is never counts in a run that names them: too low an avdrag can be
 * corrected, one nobody was entitled to is an incorrect declaration.
 */
function rowsInSupportArea<T extends { employee_id?: string | null }>(
  rows: T[],
  calculationParams: Record<string, unknown> | null | undefined,
): T[] {
  const ids = calculationParams?.[REGIONAL_SUPPORT_EMPLOYEES_PARAM]
  if (ids === undefined) return rows
  const named = new Set(Array.isArray(ids) ? ids : [])
  return rows.filter((row) => row.employee_id != null && named.has(row.employee_id))
}

/**
 * The employees a correction counts differently from the run it corrects. The
 * correction reads the answers as they are today, and the pay it corrects may
 * be for a month when somebody worked elsewhere (2 §: where the work was done).
 */
export function supportAreaChanges(
  corrected: { calculation_params: Record<string, unknown> | null; rows: Array<{ employee_id: string | null }> },
  correctionParams: Record<string, unknown>,
): string[] {
  const counted = (params: Record<string, unknown> | null) =>
    new Set(regionalSupportEnabled(params) ? rowsInSupportArea(corrected.rows, params).map((row) => row.employee_id) : [])
  const before = counted(corrected.calculation_params)
  const now = counted(correctionParams)
  return corrected.rows.flatMap(({ employee_id: id }) => (id != null && before.has(id) !== now.has(id) ? [id] : []))
}

/**
 * FK471 and FK476 for one run's rows, or null when nothing qualifies.
 *
 * A row forms underlag when it is computed by the engine at a sats above the
 * ålderspensionsavgift (carriesReducibleAvgift): full rate or the youth rate
 * (B_002 allows exactly those two underlag).
 * Underlag is whole kronor per row (the IU declares whole kronor), the
 * avdrag 10 % of it with öretal dropped, capped per period.
 *
 * On a row with FoU-avdrag that one comes first (7 §) and this one takes at
 * most what is left above the ålderspensionsavgift: `rdRoom`, in
 * ten-thousandths of a krona (roomAfterRdDeduction), read per person like the
 * FoU-avdrag's own floor. At the full rate that is 1,21 % instead of 10 %.
 */
export function computeRegionalSupport(
  rows: Array<DeclaredAvgifterHybridRow & { rdRoom?: number | null }>,
): RegionalSupport | null {
  let underlag = 0
  let avdrag = 0
  for (const row of rows) {
    if (!carriesReducibleAvgift(row)) continue
    const rowUnderlag = truncateToWholeKronor(row.basis)
    if (rowUnderlag <= 0) continue
    underlag += rowUnderlag
    const own = rowUnderlag * REGIONAL_SUPPORT_PERCENT * 100
    avdrag += row.rdRoom == null ? own : Math.min(own, row.rdRoom)
  }
  const deduction = Math.min(Math.trunc(avdrag / 10_000), REGIONAL_SUPPORT_MAX_PER_PERIOD)
  return deduction > 0 ? { underlag, deduction } : null
}

/** A run row that says whose it is: a read that leaves employee_id out would lose the avdrag. */
export type RegionalSupportRunRow = DeclaredAvgifterRunRow & { employee_id: string | null }

/**
 * The regionalt stöd a run's AGI declares: null unless the run was
 * calculated with the setting on. Reads the rows exactly as the declared
 * avgifter do (declaredAvgifterRowsForRun).
 */
export function regionalSupportForRun(
  rows: RegionalSupportRunRow[],
  calculationParams: Record<string, unknown> | null | undefined,
): RegionalSupport | null {
  return regionalSupportOf(rows, calculationParams, (row) => declaredAvgifterRowsForRun([row])[0] ?? null)
}

/**
 * The same figure from rows of another shape (the booking's roster): the
 * setting, then who counts, then the computation, in one place.
 */
export function regionalSupportOf<T extends { employee_id?: string | null }>(
  rows: T[],
  calculationParams: Record<string, unknown> | null | undefined,
  toDeclaredRow: (row: T) => DeclaredAvgifterHybridRow | null,
): RegionalSupport | null {
  if (!regionalSupportEnabled(calculationParams)) return null
  return computeRegionalSupport(
    rowsInSupportArea(rows, calculationParams).flatMap((row) => {
      const declared = toDeclaredRow(row)
      return declared ? [{ ...declared, rdRoom: roomAfterRdDeduction(row.employee_id, declared, calculationParams) }] : []
    }),
  )
}
