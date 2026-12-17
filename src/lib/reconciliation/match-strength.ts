/**
 * The bar a bank row's verifikat proposal clears to be offered as the match,
 * picked for the person: exact amount with the same date (auto_exact 0.95),
 * an OCR reference (auto_reference 0.90) or a date a few days off
 * (auto_date_range 0.85). A fuzzy amount (auto_fuzzy 0.75) is below it and
 * waits for the person to pick it. Pure, so the matcher dialog, the
 * verifikat picker's label and Att bokföra's ready-made matches read the
 * same number.
 */
export const STRONG_MATCH_CONFIDENCE = 0.85

/**
 * The lowest confidence a bank account's proposals are linked at in bulk when
 * the caller names no threshold (use_proposals, lib/reconciliation/actions.ts):
 * a fuzzy amount on the same date (auto_fuzzy 0.75). An exact amount 4-5 days
 * off (auto_date_range 0.7) is below it: only ever a suggestion, so it takes a
 * person, its pair by name, or a threshold that asks for it.
 */
export const BULK_PROPOSAL_CONFIDENCE_FLOOR = 0.75

/** Whether a proposal's confidence clears the bar. No confidence, or one that is no number, does not. */
export function isStrongMatch(confidence: number | string | null | undefined): boolean {
  if (confidence === null || confidence === undefined || confidence === '') return false
  const value = Number(confidence)
  return Number.isFinite(value) && value >= STRONG_MATCH_CONFIDENCE
}
