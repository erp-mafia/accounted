export default {
  rule: 'representation-merchant-categories',
  says: 'The merchant categories where a purchase may be representation, and so asks its purpose, are a restaurant, a café and a hotel; the affär context names a missing purpose from them in missingPieces.',
  home: 'src/lib/vat/representation-merchant.ts: REPRESENTATION_MERCHANT_CATEGORIES, isRepresentationMerchant (the affär purpose: src/lib/operations/affar-context.ts missingPieces)',
  why: 'The WhatsApp intake asked its representation question from its own list while the affär context kept another, so one could ask about a purchase the other let pass.',
  match: [
    // A reading's merchant category compared to a representation kind by hand.
    /merchant_?[cC]ategory\s*===?\s*['"](?:restaurant|cafe|hotel)['"]/,
    // The kinds listed again on one line.
    /\[\s*['"]restaurant['"],\s*['"]cafe['"],\s*['"]hotel['"]\s*\]/,
    // A set of representation (or meal, venue) categories declared again, on one line or over several.
    /\b[A-Z_]*(?:REPRESENTATION|MEAL|VENUE)[A-Z_]*CATEGOR[A-Z_]*\s*(?::[^=]+)?=\s*new Set\(/,
  ],
  sanctioned: ['lib/vat/representation-merchant.ts'],
}
