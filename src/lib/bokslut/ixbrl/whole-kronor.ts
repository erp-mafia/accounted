/**
 * Whole kronor, a half away from zero: how the årsredovisning rounds every
 * figure it prints and tags, in the statements (k2-mapper.ts) and in the
 * notes (arsredovisning/k2-fixed-asset-note.ts), so a figure reads the same
 * wherever it appears and whatever its sign.
 *
 * Pure, and a module of its own: the note's model is read in the browser
 * (the save schema), which must not pull in the mapper's BAS reference data.
 */
import { roundOre } from '@/lib/money'

export function roundWhole(amount: number): number {
  const normalized = roundOre(amount)
  const rounded = Math.round(Math.abs(normalized))
  return rounded === 0 ? 0 : Math.sign(normalized) * rounded
}

/** Whether a booked amount has öre: only such an amount was rounded to print in whole kronor. */
export function hasOre(amount: number): boolean {
  return Math.abs(amount - roundWhole(amount)) > 0.000001
}

/**
 * Which of several parts, each printed in whole kronor, takes the rounding
 * difference that makes them add up to a printed total: the largest (by what
 * it prints) whose booked amount has öre, as only such a part was rounded,
 * and that still prints within a krona of its booked amount after taking it.
 * A part booked in whole kronor keeps its amount, as the balance sheet never
 * changes an exact whole-krona post (k2-mapper.ts, smoothBrResidual). Of two
 * as large, the earlier; undefined when no part qualifies. The equity
 * specification rounds its movements by it, and the K3 statements the posts
 * they carve out of a K2 post (arsredovisning/k3-presentation.ts).
 */
export function roundingDifferenceTaker<K>(
  parts: ReadonlyArray<{ key: K; exact: number; shown: number }>,
  difference: number,
): K | undefined {
  let taker: { key: K; shown: number } | undefined
  for (const part of parts) {
    if (!hasOre(part.exact) || Math.abs(part.exact - (part.shown + difference)) >= 1) continue
    if (taker === undefined || Math.abs(part.shown) > Math.abs(taker.shown)) taker = part
  }
  return taker?.key
}
