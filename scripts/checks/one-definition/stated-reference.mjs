export default {
  rule: 'stated-reference',
  says: 'An order number, reference or article number that a document states is read with statedReference: what only says that there is none (NA, N/A, a lone hyphen, 0) is null.',
  home: 'src/lib/invariants/reference-number.ts: statedReference',
  why: 'An e-invoice without a purchase order says NA in its place, as BIS Billing 3 asks, so NA would be answered as the order number to match the invoice to a purchase on.',
  match: [
    // value === 'NA', case 'n/a': the word itself, compared by hand.
    /(?:[!=]==?|case)\s*['"`]n\/?a['"`]/i,
    // /^n\/?a$/i, /^(?:NA|none)$/: the word in a pattern for the whole text.
    /\/\^(?:\((?:\?:)?)?n(?:\\?\/\??|\[[^\]]*\][*?]?)?a(?:\\\.\??)?(?=[$|)])/i,
  ],
  sanctioned: ['lib/invariants/reference-number.ts'],
  allowed: {
    'lib/documents/extract/merge.ts': 'What a model writes for null in any field of a document (Not printed in document, saknas). An amount can be one of them, so 0 is a value there.',
  },
}
