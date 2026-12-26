import { truncateToWholeKronor } from '@/lib/money'
import {
  computeDeclaredAvgifter,
  declaredAvgifterRowsForRun,
  reportingCategory,
  resolveDeclaredAvgifterParams,
  type DeclaredAvgifterHybridRow,
  type DeclaredAvgifterRunRow,
} from './declared-avgifter'

/**
 * FoU-avdrag (forskningsavdrag): the särskilt avdrag from arbetsgivaravgifter
 * and allmän löneavgift for a person who works with research or development.
 *
 * Law: lagen (2023:747) om särskilt avdrag vid beräkning av
 * arbetsgivaravgifter och allmän löneavgift för personer som arbetar med
 * forskning eller utveckling.
 *  - 6 §: the avdrag is made on avgiftspliktig ersättning to such a person,
 *    never on pay with only ålderspensionsavgift (2 kap. 27 § SAL: 67 or
 *    older at the start of the year).
 *  - 7 §: only when the person worked with FoU at least half, and at least 15
 *    hours, of their actual working time in the calendar month. When they did
 *    not, the avdrag may still be made if they did in each of the four calendar
 *    months before (a holiday, say; never two months in a row), but not when
 *    the reason is changed duties. Nothing in the books knows this, so the
 *    employer answers it per person and month (rd-month.ts, RdMonthAnswer).
 *  - 8 §: 20 % of the avgiftsunderlag, per person ("ersättning till en
 *    person"), never below the ålderspensionsavgift (10,21 %), and at most
 *    3 000 000 kr per calendar month for all of them together. Companies in
 *    one koncern share the 3 000 000 kr.
 *  - lag (2001:1170) 7 §: with regionalt stöd too, this avdrag comes first and
 *    regionalt stöd takes what is left above the floor (regional-support.ts).
 *
 * The month is the payout month, like the avgifter themselves
 * (agi/reporting-period.ts). Skatteverket asks for the hours per
 * redovisningsperiod: ruta 470 is filled in "varje månad som anställda har
 * arbetat minst 50 procent med forskning eller utveckling" (Forskningsavdrag),
 * and the avdrag is claimed "månaden efter att FoU-arbetet har utförts" (SOU
 * 2025:3, 8.4.1), which is when the payout month is declared. No source says
 * it in words for pay in arrears.
 *
 * AGI (Skatteverket, Teknisk beskrivning 1.1.18: Kontroller, Summering och
 * beräkningsregler): HU fields UlagFoU FK470 and AvdragFoU FK475, both or
 * neither (S_102, S_104); FK475 at most 20 % of FK470 and at most 3 000 000
 * kr (S_194); the computed avgift IK587 subtracts FK475 and the filed FK487
 * must equal it (B_006), so FK487, the booked 2731 and the payment are the
 * avgift AFTER the avdrag.
 *
 * Who counts, and the rule of the payment date, are frozen into the run's
 * calculation_params at :calculate, so the booking, the AGI and the reports of
 * one run always read the same answer.
 *
 * Not covered: a lower cap for a company sharing the 3 000 000 kr inside a
 * koncern; the 8,59 % of an employer without a fast driftställe in Sweden
 * (FK302, which the AGI here never declares); and several runs in one month
 * whose avdrag together pass 3 000 000 kr (15 000 000 kr of FoU pay): the
 * month's AGI and payment take the one cap, but each run books its own, so
 * 2731 is left short by what passes it.
 */

/** What the law says from a payment date on. A new rule is a new row, never an edit. */
interface RdDeductionRule {
  /** First payment date the rule applies to. */
  from: string
  /** Avdrag in percent of the underlag (Skatteverket procentnyckel P_070). */
  percent: number
  /** Highest avdrag per calendar month, whole kronor (S_194). */
  maxPerMonth: number
}

/** Newest first. Pay before 2024 had another rate and cap, and no run here is that old. */
const RD_DEDUCTION_RULES: readonly RdDeductionRule[] = [{ from: '2024-01-01', percent: 20, maxPerMonth: 3_000_000 }]

/** The key the run's calculation_params snapshot carries the avdrag under; absent when nobody counts. */
export const RD_DEDUCTION_PARAM = 'salary_rd_deduction'

interface RdDeductionSnapshot {
  /** The employees whose month was confirmed when the run was calculated. */
  employee_ids: string[]
  percent: number
  max_per_month: number
}

export interface RdDeduction {
  /** FK470 UlagFoU, whole kronor. */
  underlag: number
  /** FK475 AvdragFoU, whole kronor. */
  deduction: number
  /** Whole kronor per employee, adding up to `deduction`: the booking follows each person's dimensions. */
  byEmployee: Map<string, number>
}

/** The part of a run's snapshot this module reads back: nothing when nobody counts or no rule covers the date. */
export function rdDeductionSnapshot(paymentDate: string, employeeIds: string[]): Record<string, unknown> {
  const rule = RD_DEDUCTION_RULES.find(({ from }) => paymentDate >= from)
  if (!rule || employeeIds.length === 0) return {}
  const snapshot: RdDeductionSnapshot = {
    employee_ids: employeeIds,
    percent: rule.percent,
    max_per_month: rule.maxPerMonth,
  }
  return { [RD_DEDUCTION_PARAM]: snapshot }
}

function snapshotOf(calculationParams: Record<string, unknown> | null | undefined): RdDeductionSnapshot | null {
  const stored = calculationParams?.[RD_DEDUCTION_PARAM] as Partial<RdDeductionSnapshot> | undefined
  if (!stored || !Array.isArray(stored.employee_ids)) return null
  if (typeof stored.percent !== 'number' || typeof stored.max_per_month !== 'number') return null
  return { employee_ids: stored.employee_ids, percent: stored.percent, max_per_month: stored.max_per_month }
}

/** The employees a run was calculated with an avdrag for: their month was confirmed then. */
export function rdDeductionCounted(calculationParams: Record<string, unknown> | null | undefined): ReadonlySet<string> {
  return new Set(snapshotOf(calculationParams)?.employee_ids)
}

/**
 * One month's calculation_params when its AGI sums several runs
 * (extra-runs.ts): the first run's, with everybody the runs count. One
 * person is on one run a month, so the lists never overlap.
 */
export function monthCalculationParams(
  runs: ReadonlyArray<Record<string, unknown> | null | undefined>,
): Record<string, unknown> | null {
  const [first] = runs
  const snapshots = runs.flatMap((params) => snapshotOf(params) ?? [])
  if (snapshots.length === 0) return first ?? null
  return {
    ...first,
    [RD_DEDUCTION_PARAM]: { ...snapshots[0], employee_ids: snapshots.flatMap((snapshot) => snapshot.employee_ids) },
  }
}

/**
 * Whether an avdrag may be made on the row: it carries more than the
 * ålderspensionsavgift, computed by the engine. Left out:
 *  - 65+-reduced rows: only ålderspensionsavgift is paid on them;
 *  - rows with no avgift (born 1937 or earlier, F-skatt at basis 0);
 *  - rows with a manual avgifter_amount_override: the operator's number is
 *    filed as is and may already carry a reduction, so an avdrag on top could
 *    take it twice. Leaving them out can only under-claim.
 * Shared with regionalt stöd, whose 2 § leaves out the same ersättning.
 */
export function carriesReducibleAvgift(row: DeclaredAvgifterHybridRow): boolean {
  return row.overrideAmount == null && row.rate > 0 && reportingCategory(row) !== 'reduced65plus'
}

/**
 * The avgift on one row above the ålderspensionsavgift, in ten-thousandths of
 * a krona (underlag x hundredths of a percent, so no float decides a krona).
 */
function roomAboveFloor(row: DeclaredAvgifterHybridRow, calculationParams: Record<string, unknown> | null | undefined): number {
  const stored = calculationParams?.['avgifterAlderspension']
  const floorHundredths = Math.round((typeof stored === 'number' ? stored : 0.1021) * 10_000)
  return computeDeclaredAvgifter([row], resolveDeclaredAvgifterParams(calculationParams)).cells.reduce(
    (sum, cell) => sum + cell.underlag * Math.max(cell.rateHundredths - floorHundredths, 0),
    0,
  )
}

/** The avdrag on one row in ten-thousandths of a krona, before the monthly cap. */
function rowAvdrag(row: DeclaredAvgifterHybridRow, percent: number, room: number): number {
  return Math.min(truncateToWholeKronor(row.basis) * percent * 100, room)
}

/**
 * What regionalt stöd may still take on a row after the FoU-avdrag, in
 * ten-thousandths of a krona: null when the row's employee has none, so
 * nothing but regionalt stöd's own rate limits it.
 */
export function roomAfterRdDeduction(
  employeeId: string | null | undefined,
  row: DeclaredAvgifterHybridRow,
  calculationParams: Record<string, unknown> | null | undefined,
): number | null {
  const snapshot = snapshotOf(calculationParams)
  if (!snapshot || employeeId == null || !snapshot.employee_ids.includes(employeeId)) return null
  if (!carriesReducibleAvgift(row)) return null
  const room = roomAboveFloor(row, calculationParams)
  return room - rowAvdrag(row, snapshot.percent, room)
}

/** A run row that says whose it is: a read that leaves employee_id out would lose the avdrag. */
export type RdDeductionRunRow = DeclaredAvgifterRunRow & { employee_id: string | null }

/**
 * FK470 and FK475 for a run, or null when nothing qualifies. Reads the rows
 * exactly as the declared avgifter do (declaredAvgifterRowsForRun).
 */
export function rdDeductionForRun(
  rows: RdDeductionRunRow[],
  calculationParams: Record<string, unknown> | null | undefined,
): RdDeduction | null {
  return rdDeductionOf(rows, calculationParams, (row) => declaredAvgifterRowsForRun([row])[0] ?? null)
}

/**
 * The same figure from rows of another shape (the booking's roster). Per
 * person, öretal dropped: a sum of persons then never passes 20 % of FK470,
 * and a month's runs add up to its declaration. The monthly cap is taken in
 * roster order, so what is booked per person adds up to it.
 */
export function rdDeductionOf<T extends { employee_id?: string | null }>(
  rows: T[],
  calculationParams: Record<string, unknown> | null | undefined,
  toDeclaredRow: (row: T) => DeclaredAvgifterHybridRow | null,
): RdDeduction | null {
  const snapshot = snapshotOf(calculationParams)
  if (!snapshot) return null
  const counted = new Set(snapshot.employee_ids)
  const byEmployee = new Map<string, number>()
  let underlag = 0
  let deduction = 0
  for (const row of rows) {
    if (row.employee_id == null || !counted.has(row.employee_id)) continue
    const declared = toDeclaredRow(row)
    if (!declared || !carriesReducibleAvgift(declared)) continue
    const own = Math.trunc(rowAvdrag(declared, snapshot.percent, roomAboveFloor(declared, calculationParams)) / 10_000)
    if (own <= 0) continue
    underlag += truncateToWholeKronor(declared.basis)
    const taken = Math.min(own, snapshot.max_per_month - deduction)
    deduction += taken
    byEmployee.set(row.employee_id, (byEmployee.get(row.employee_id) ?? 0) + taken)
  }
  return deduction > 0 ? { underlag, deduction, byEmployee } : null
}
