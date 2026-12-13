/**
 * The amount a stated comparison figure takes (comparison-figures.ts): whole
 * kronor as the årsredovisning prints them. Its own module so the request
 * schemas, which the client imports, do not reach the K2 mapper.
 */

import { parseDecimalInput } from '@/lib/money'

/** The largest amount a post takes, as the other stated amounts of the narrative. */
export const COMPARISON_FIGURE_LIMIT = 1_000_000_000_000

/** Why an amount cannot be a stated figure, or null when it can. */
export function comparisonFigureAmountIssue(amount: number): string | null {
  if (!Number.isInteger(amount)) return 'Jämförelsetalen anges i hela kronor.'
  if (Math.abs(amount) >= COMPARISON_FIGURE_LIMIT) return 'Beloppet är för stort.'
  return null
}

/**
 * A comparison figure as typed into a field: null for an empty field (the
 * books' figure prints again), undefined when it is not one that can be
 * stated. Read unrounded, so 1,001 is refused instead of saved as the krona
 * it rounds to.
 */
export function parseComparisonFigureInput(text: string): number | null | undefined {
  if (text.trim() === '') return null
  const amount = parseDecimalInput(text)
  return amount === null || comparisonFigureAmountIssue(amount) !== null ? undefined : amount
}
