/**
 * The invoice editor's field for an own ROT or RUT amount: pure functions,
 * since the repo renders no components in tests. Which amounts can be used is
 * ownDeductionIssue's rule (lib/bookkeeping/rot-rut-rules.ts).
 */

/**
 * The amount as typed: null when the field is empty (the full deduction), NaN
 * when it is not whole kronor. Only whole kronor are an answer, so a comma or
 * a dot before three digits groups thousands in both languages: "12 000",
 * "12,000" and "12.000" are all twelve thousand.
 */
export function typedOwnDeduction(text: string | null | undefined): number | null {
  const trimmed = text?.trim() ?? ''
  if (!trimmed) return null
  const kronor = /^(\d+|\d{1,3}(?:[\s.,]\d{3})+)(?:[.,]0{1,2})?(?:\s*kr)?$/i.exec(trimmed)?.[1]
  return kronor ? Number(kronor.replace(/\D/g, '')) : NaN
}

/** The field for a saved draft: the amount stated for it, or empty when it has the full deduction. */
export function ownDeductionField(draft: { deduction_own_amount?: number | null }): string {
  return String(draft.deduction_own_amount ?? '')
}

/**
 * The amount to save. One that is not whole kronor goes as 0, which the server
 * refuses: NaN turns into null on the way, and null is the full deduction.
 */
export function ownDeductionPayload(text: string): number | null {
  const typed = typedOwnDeduction(text)
  return Number.isNaN(typed) ? 0 : typed
}

/**
 * Whether a typed amount goes when the invoice's customer changes: it was about
 * what the first buyer had left. The first customer picked takes nothing off,
 * since the amount may have been typed before it.
 */
export function dropsOwnDeduction(previousCustomerId: string | null, customerId: string | null | undefined): boolean {
  return previousCustomerId !== null && previousCustomerId !== (customerId || null)
}
