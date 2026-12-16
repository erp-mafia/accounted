/**
 * The merchant categories a reading names for a place where what was bought
 * may be representation: a restaurant, a café, a hotel. Whether such a
 * purchase is deductible, and how much of its VAT (./representation-cap.ts),
 * depends on who took part and why, so a document from one of them asks its
 * purpose: the WhatsApp intake's representation question
 * (extensions/general/whatsapp-inbox/lib/questions.ts) and the affär
 * context's missing purpose (lib/operations/affar-context.ts) read this one
 * list.
 *
 * Pure and client-safe.
 */
export const REPRESENTATION_MERCHANT_CATEGORIES: ReadonlySet<string> = new Set(['restaurant', 'cafe', 'hotel'])

/** Whether a reading's merchant category is a place where a purchase may be representation. */
export function isRepresentationMerchant(category: string | null | undefined): boolean {
  return category != null && REPRESENTATION_MERCHANT_CATEGORIES.has(category)
}
