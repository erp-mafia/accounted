/**
 * The K3 förvaltningsberättelse's fixed sentence on the kontrollbalansräkning,
 * and when it prints: in the K3 PDF and in the K3 iXBRL document alike.
 *
 * The sentence prints when a kontrollbalansräkning was required and the
 * disclosure matrix's item on it (fb.kontrollbalans, ABL 25 kap. 13 §,
 * K3 3.11) did not print the company's own text. When both printed, the
 * iXBRL document carried two Kontrollbalansrakning facts in one context with
 * different text: an inconsistent duplicate (Tillämpningsanvisning iXBRL
 * §2.7), and the electronic copy would no longer match the original.
 */

/** The K3 taxonomy concept of the statement (se-gen-base). */
export const KONTROLLBALANS_CONCEPT = 'Kontrollbalansrakning'

/** The sentence the K3 documents print when the company gave no text of its own. */
export const KONTROLLBALANS_FIXED_SENTENCE = 'Kontrollbalansräkning har upprättats under räkenskapsåret enligt ABL 25 kap.'

/**
 * Whether the fixed sentence prints: a kontrollbalansräkning was required,
 * and no printed förvaltningsberättelse item already speaks for it.
 */
export function printsFixedKontrollbalansSentence(
  required: boolean,
  printedItems: ReadonlyArray<{ concept?: string | null }> | null | undefined,
): boolean {
  return required && !(printedItems ?? []).some((item) => item.concept === KONTROLLBALANS_CONCEPT)
}
