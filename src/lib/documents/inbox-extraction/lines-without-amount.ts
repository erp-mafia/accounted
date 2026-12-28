import { roundOre } from '@/lib/money'

/** Rows converted from amounts including moms are each rounded, so their sum may miss the printed subtotal by this much. */
const SUBTOTAL_ROUNDING = 1

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * A model's answer without the rows it found no amount for (`lineTotal` null
 * or left out: a comment row, a heading, a row it could not read). The
 * reading's schema requires an amount on every row, and one such row refused
 * the whole answer: the supplier, the date and the total were lost with it.
 *
 * What is left is offered as the document's rows only when it still adds up
 * to the printed subtotal. Otherwise an amount is missing among them, and the
 * answer has no rows at all, as for a document that lists none: the total
 * stands, and nobody is shown a list with a hole in it. An amount of another
 * type is left for the schema to refuse.
 */
export function withoutAmountlessLines(answer: unknown): { answer: unknown; dropped: number } {
  if (!isRecord(answer) || !Array.isArray(answer.lineItems)) return { answer, dropped: 0 }
  const lines: unknown[] = answer.lineItems
  const kept = lines.filter((line) => !isRecord(line) || (line.lineTotal !== null && line.lineTotal !== undefined))
  if (kept.length === lines.length) return { answer, dropped: 0 }

  const subtotal = isRecord(answer.totals) ? answer.totals.subtotal : null
  const sum = kept.reduce<number>((total, line) => total + (isRecord(line) ? Number(line.lineTotal) : Number.NaN), 0)
  const addsUp = typeof subtotal === 'number' && Math.abs(roundOre(sum - subtotal)) <= SUBTOTAL_ROUNDING
  const lineItems = addsUp ? kept : []
  return { answer: { ...answer, lineItems }, dropped: lines.length - lineItems.length }
}
