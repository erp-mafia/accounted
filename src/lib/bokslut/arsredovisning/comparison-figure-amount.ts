/**
 * The amount a stated comparison figure takes (comparison-figures.ts): whole
 * kronor as the årsredovisning prints them. Its own module so the request
 * schemas, which the client imports, do not reach the K2 mapper.
 */

/** The largest amount a post takes, as the other stated amounts of the narrative. */
export const COMPARISON_FIGURE_LIMIT = 1_000_000_000_000

/** Why an amount cannot be a stated figure, or null when it can. */
export function comparisonFigureAmountIssue(amount: number): string | null {
  if (!Number.isInteger(amount)) return 'Jämförelsetalen anges i hela kronor.'
  if (Math.abs(amount) >= COMPARISON_FIGURE_LIMIT) return 'Beloppet är för stort.'
  return null
}
