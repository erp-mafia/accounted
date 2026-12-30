export default {
  rule: 'company-card',
  says: "Which card numbers are the company's own (one registered on an account, or one the company's own bank rows print as a card) and the shapes a bank prints a card number in are read in one place; a purchase paid with such a card asks which bank row paid it, never who paid.",
  home: 'src/lib/documents/bank-match/known-cards.ts: readKnownCards (the shapes: card-token.ts cardTokensIn; the purchase: lib/inkorg/card-payment.ts)',
  why: "Receipts paid with the company's card asked 'Vem betalade?' while the company's own bank rows printed that card, and a second reading of the card token would call a card the company's where the matcher does not, or the other way round (2026-12).",
  match: [
    // A bank's card token written as a regex by hand: K and the four digits, or the padded twenty characters.
    /\\bK\(?\\d\{4\}/,
    /\.\{15\}\\s\(\\d\{4\}\)/,
    // The registered cards read by hand.
    /\.select\(\s*'card_last4'\s*\)/,
  ],
  sanctioned: ['lib/documents/bank-match/known-cards.ts', 'lib/documents/bank-match/card-token.ts'],
  allowed: {
    'lib/parties/resolver/preclean.ts': 'strips the card token off a bank text to find the counterparty name in it: no reading of which card paid.',
  },
}
