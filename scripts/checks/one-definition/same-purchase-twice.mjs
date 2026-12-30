export default {
  rule: 'same-purchase-twice',
  says: 'Whether two inbox items are one purchase that came in twice has one answer: the same total to the öre in one currency, no read dates that disagree, and the same supplier and number, or the same mail subject naming something of its own, or (likely only) the same supplier and OCR number on two documents of one kind, or the same supplier, on the same day. A likely copy is asked about, never taken out.',
  home: 'src/lib/documents/same-purchase-reading.ts: samePurchaseBasis',
  why: 'A receipt forwarded to the inbox address and read again from a connected mailbox was asked about as a new purchase, and a second reading of "the same purchase" would let the list call a row a copy while the sorter left it, or the other way round.',
  match: [
    // purchaseSubjectKey(a) === purchaseSubjectKey(b): the subject proof compared by hand.
    /purchaseSubjectKey\([^)]*\)\s*===\s*purchaseSubjectKey\(/,
    // a fingerprint's number and supplier compared by hand.
    /\.supplier\s*===\s*\w+\.supplier\s*&&[^;]*\.number\s*===/,
  ],
  sanctioned: ['lib/documents/same-purchase-reading.ts'],
}
