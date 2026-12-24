// The missing verifikat, and one of the two statuses, as a line writes them.
const UNLINKED = String.raw`(?:!\s*[\w.?]*\bjournal_entry_id\b(?!\s*[!=]=)|\bjournal_entry_id\s*===?\s*null)`
const SENT = String.raw`\bstatus\s*===?\s*['"](?:sent|overdue)['"]`

export default {
  rule: 'invoice-awaits-booking',
  says: 'A customer invoice waits for the Bokför step when it is an issued faktura (sent or the stored overdue, no payment yet, not a credit note) without a verifikat.',
  home: 'src/lib/invoices/awaits-booking.ts: invoiceAwaitsBooking',
  why: 'The invoice list and the invoice page each wrote the test beside their Bokför button; the mark "Ej bokförd" and its view would have been a third and a fourth copy, free to call an invoice unbooked that the button does not take.',
  match: [
    // The two statuses asked of a row. Alone on its line too: the invoice page wrote the test over several.
    /\[\s*['"](?:sent['"]\s*,\s*['"]overdue|overdue['"]\s*,\s*['"]sent)['"]\s*\]\.includes\(/,
    /(?<!\w)INVOICE_BOOKABLE_STATUSES\.includes\(/,
    // One of them compared, beside the missing verifikat, in either order.
    new RegExp(`${SENT}.*${UNLINKED}`),
    new RegExp(`${UNLINKED}.*${SENT}`),
  ],
  sanctioned: ['lib/invoices/awaits-booking.ts'],
  allowed: {
    'lib/invoices/book-service.ts': 'The Bokför step itself: it has looked for a verifikat in the books, not only for the link, and refuses by the status that is left.',
  },
}
