export default {
  rule: 'affar-purpose-missing',
  says: "An affär lacks its purpose when it is unbooked, its reading names a restaurant, café or hotel (a possible representation) or it is money in that no invoice, match or transfer explains, and no saved fact or answered question speaks of it.",
  home: 'src/lib/operations/affar-context.ts: missingPieces, REPRESENTATION_RISK_CATEGORIES',
  why: 'The Inkorg focus view, the in-app categoriser and the MCP context read one bundle; a second reading of which purchases ask for their purpose would have one ask a question the other never asks.',
  match: [
    // A reading's merchant category compared to a representation kind by hand.
    /merchant_?[cC]ategory\s*===?\s*['"](?:restaurant|cafe|hotel)['"]/,
    // The representation kinds listed again.
    /\[\s*['"]restaurant['"],\s*['"]cafe['"],\s*['"]hotel['"]\s*\]/,
  ],
  sanctioned: ['lib/operations/affar-context.ts'],
}
