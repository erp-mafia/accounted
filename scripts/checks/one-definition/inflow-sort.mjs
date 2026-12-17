export default {
  rule: 'inflow-sort',
  says: 'Where a document that came in belongs (Inkommande, linked to the supplier invoice it concerns, a task, the underlag of a bank row or Dokument), with its reason code and confidence, is decided by one pure sorter for every door, and so are whether the inbox reader saw a bill in it and whether Arkiv routing moves an open item to Dokument.',
  home: 'src/lib/intake/sorter.ts: sortReading, sortEnvelope, inboxSawABill, putInUnderlagByAPerson, leavesForDokument',
  why: 'Three rule sets decided where a document goes without knowing about each other (the envelope words, Arkiv routing and the Inkorg read-time questions), so the same document could be sorted differently by the door it came through.',
  match: [
    // The destinations listed again.
    /'link_invoice'[^\n]*'bank_pair'|'bank_pair'[^\n]*'link_invoice'/,
    // A reminder told from its lines outside the sorter.
    /\/påminnelse\|reminder\/|\/reminder\|påminnelse\//i,
    // inboxSawABill written again: an amount on a government letter or an Arkiv "other" as a bill.
    /=== 'government_letter' \|\| \w+ === 'other'/,
  ],
  sanctioned: ['lib/intake/sorter.ts'],
}
