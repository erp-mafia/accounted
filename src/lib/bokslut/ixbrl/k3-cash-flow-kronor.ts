/**
 * The kassaflödesanalys in whole kronor, the figures the PDF, the iXBRL file
 * and the flow print: computed once, when the report is built, and carried
 * in the report so all three read the same numbers.
 *
 * Rounding every line on its own would leave the statement a krona or two
 * off its own sums, and preflight (ACC-K3-KFA-SUM, ACC-K3-KFA-TIE) refuses a
 * statement whose printed figures do not add up. So, per year:
 *
 *   - likvida medel at the start and the end and the kursdifferens are their
 *     own amounts rounded: the same balances the balance sheet holds;
 *   - in a year that reconciles, rörelseresultat is the resultaträkning's
 *     printed figure, the one the iXBRL tags on the line
 *     (K3_CASH_FLOW_RESULT_LINES), when it lies within
 *     RESULT_ANCHOR_TOLERANCE of the statement's own: a difference larger
 *     than rounding is a real one and stays for ACC-K3-KFA-RESULT;
 *   - in a year that reconciles, the rest of the difference to likvida
 *     medel goes a krona at a time to a movement with öre (a line or the
 *     kursdifferens), the one the krona brings closest to its exact amount
 *     first, and only where it still prints within a krona of it, as the
 *     equity specification rounds (equity-specification.ts). A movement
 *     booked in whole kronor keeps its amount, and the resultaträkning's
 *     figure stays as printed there. What no movement can take, such as the
 *     resultaträkning rounding its posts one by one, goes to Justeringar för
 *     poster som inte ingår i kassaflödet: a difference in the starting
 *     value that is not a cash flow. So the printed statement always ties.
 *     A year that does not reconcile, or whose difference is more than
 *     rounding can explain, is left unadjusted, so the difference shows;
 *   - subtotals and totals are the sums of the printed lines;
 *   - the parts of a line (KASSAFLODESANALYS_DETAILS) follow it: rounded, then
 *     brought to the line's printed figure by the same rule, so they add up
 *     to it. The line never moves for its parts.
 */

import { roundOre } from '@/lib/money'
import { KASSAFLODESANALYS_DETAILS, KASSAFLODESANALYS_LAYOUT } from '@/lib/reports/kassaflodesanalys-layout'
import { roundWhole } from './whole-kronor'

/** One year of a chapter 7 statement, as far as the rounding reads it. */
export interface CashFlowYearAmounts {
  amounts: Record<string, number>
  /** The parts of the lines that were split; absent in a statement stored before they existed. */
  details?: Partial<Record<string, number>>
  reconciliation: { is_reconciled: boolean }
}

/**
 * The whole-kronor statement, per line key (KASSAFLODESANALYS_LAYOUT) and per
 * part of a line that was split (KASSAFLODESANALYS_DETAILS).
 */
export interface CashFlowKronor {
  current: Record<string, number>
  previous: Record<string, number> | null
}

/**
 * How far the resultaträkning's printed rörelseresultat may lie from the
 * statement's own and still be taken as the same figure rounded: its posts
 * are rounded one by one (k2-mapper.ts), each by at most half a krona.
 */
export const RESULT_ANCHOR_TOLERANCE = 10

const LINE_KEYS = KASSAFLODESANALYS_LAYOUT.filter((row) => row.kind === 'line' && row.section !== 'likvida_medel').map(
  (row) => row.key as string,
)

/** The movements a rounding krona may go to: the lines and the kursdifferens. */
const MOVEMENT_KEYS = [...LINE_KEYS, 'kursdifferens_likvida_medel']

/** The line that takes what no movement can: a difference in the starting value, not a cash flow. */
const RESIDUAL_KEY = 'justeringar_ej_kassaflode'

/**
 * The most the rounding can move the lines off likvida medel: half a krona
 * per line and per balance (start, end, kursdifferens), and the result line's
 * tolerance.
 */
const ROUNDING_BOUND = (LINE_KEYS.length + 3) / 2 + RESULT_ANCHOR_TOLERANCE

/**
 * Move `diff` a krona at a time to the amounts with öre in `keys`, the one the
 * krona brings closest to its exact amount first, and only where it still
 * prints within a krona of it. Answers what none of them could take.
 */
function placeKronor(diff: number, keys: readonly string[], out: Record<string, number>, exact: (key: string) => number): number {
  const withOre = keys.filter((key) => exact(key) !== roundWhole(exact(key)))
  while (diff !== 0) {
    const step = Math.sign(diff)
    // How far the krona's direction is from the printed figure to the
    // exact one: above zero, the movement was rounded the other way and
    // prints within a krona of its exact amount after taking it.
    const gap = (key: string) => roundOre(step * (exact(key) - out[key]))
    // The largest gap first; ties go to the larger movement, then to the
    // earlier one in the statement.
    let best: string | null = null
    for (const key of withOre) {
      if (gap(key) <= 0) continue
      if (best === null || gap(key) > gap(best) || (gap(key) === gap(best) && Math.abs(exact(key)) > Math.abs(exact(best)))) {
        best = key
      }
    }
    if (best === null) break
    out[best] += step
    diff -= step
  }
  return diff
}

function wholeYear(year: CashFlowYearAmounts, rorelseresultat: number | null): Record<string, number> {
  const exact = (key: string) => roundOre(year.amounts[key] ?? 0)
  const out: Record<string, number> = {}
  for (const key of MOVEMENT_KEYS) out[key] = roundWhole(exact(key))
  // A year that does not reconcile keeps its own figures, so the printed
  // statement shows the difference.
  const anchored =
    year.reconciliation.is_reconciled &&
    rorelseresultat !== null &&
    Math.abs(rorelseresultat - exact('rorelseresultat')) <= RESULT_ANCHOR_TOLERANCE
  if (anchored) out.rorelseresultat = roundWhole(rorelseresultat)
  const ib = roundWhole(exact('likvida_medel_ib'))
  const ub = roundWhole(exact('likvida_medel_ub'))

  const diff = ub - ib - MOVEMENT_KEYS.reduce((sum, key) => sum + out[key], 0)
  if (year.reconciliation.is_reconciled && Math.abs(diff) <= ROUNDING_BOUND) {
    const movements = MOVEMENT_KEYS.filter((key) => !(anchored && key === 'rorelseresultat'))
    const rest = placeKronor(diff, movements, out, exact)
    out[RESIDUAL_KEY] += rest
  }

  // Subtotals and totals from the printed lines: a subtotal carries on into
  // the lines after it, a total closes its section.
  const sectionTotals: number[] = []
  let running = 0
  for (const row of KASSAFLODESANALYS_LAYOUT) {
    if (row.section === 'likvida_medel') continue
    if (row.kind === 'line') {
      running += out[row.key]
    } else {
      out[row.key] = running
      if (row.kind === 'total') {
        sectionTotals.push(running)
        running = 0
      }
    }
  }
  out.arets_kassaflode = sectionTotals.reduce((sum, amount) => sum + amount, 0)
  out.likvida_medel_ib = ib
  out.likvida_medel_ub = ub
  // The parts, to the printed figure of the line they are parts of.
  const exactDetail = (key: string) => roundOre(year.details?.[key] ?? 0)
  for (const group of new Set(KASSAFLODESANALYS_DETAILS.map((row) => row.group))) {
    const parts = KASSAFLODESANALYS_DETAILS.filter((row) => row.group === group && year.details?.[row.key] !== undefined).map((row) => row.key)
    if (parts.length === 0) continue
    for (const key of parts) out[key] = roundWhole(exactDetail(key))
    placeKronor(out[group] - parts.reduce((sum, key) => sum + out[key], 0), parts, out, exactDetail)
  }
  // A negative zero prints as "-0".
  for (const key of Object.keys(out)) if (out[key] === 0) out[key] = 0
  return out
}

/**
 * Both years in whole kronor. `rorelseresultat` is the resultaträkning's
 * printed figure per year (the K2 mapping's total, whole kronor), or null
 * when there is none to follow.
 */
export function cashFlowKronor(
  statement: { current: CashFlowYearAmounts; previous: CashFlowYearAmounts | null },
  rorelseresultat: { current: number; previous: number | null } | null = null,
): CashFlowKronor {
  return {
    current: wholeYear(statement.current, rorelseresultat?.current ?? null),
    previous: statement.previous ? wholeYear(statement.previous, rorelseresultat?.previous ?? null) : null,
  }
}
