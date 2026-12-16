export default {
  rule: 'skattekonto-bulk-bookable',
  says: 'A ticked skattekonto row is booked in bulk only when a rule matched it, it has no duplicate hint, no verifikat holds it, Skatteverket has carried it out and the ingående balans does not carry it.',
  home: 'src/lib/skatteverket/skattekonto-bulk-book.ts: splitSkattekontoBulk, skattekontoBulkHoldReason',
  why: 'Bankrader kept the rule and the chunked call in its page, so the skattekonto page could only book one row at a time, and a second copy would have missed that its list, unlike Bankrader\'s, also holds rows the ingående balans carries.',
  match: [
    // "has a proposal and no duplicate hint" written again.
    /\bbooking_suggestion\s*!={1,2}\s*null\s*&&/,
    /\bmatch_suggestion\s*={2,3}\s*null\b/,
  ],
  sanctioned: ['lib/skatteverket/skattekonto-bulk-book.ts'],
}
