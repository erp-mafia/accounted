export default {
  rule: 'invoice-awaits-booking',
  says: 'A customer invoice waits for the Bokför step when it is an issued faktura (sent or the stored overdue, no payment yet, not a credit note) without a verifikat.',
  home: 'src/lib/invoices/awaits-booking.ts: invoiceAwaitsBooking',
  why: 'The invoice list and the invoice page each wrote the test beside their Bokför button; the mark "Ej bokförd" and its view would have been a third and a fourth copy, free to call an invoice unbooked that the button does not take.',
  match: [
    // The bookable statuses and the missing link on one line, in either order.
    /\[\s*['"]sent['"]\s*,\s*['"]overdue['"]\s*\]\.includes\([^)]*\)\s*&&\s*!\s*[\w.?]*journal_entry_id/,
    /!\s*[\w.?]*journal_entry_id\s*&&\s*\[\s*['"]sent['"]\s*,\s*['"]overdue['"]\s*\]\.includes\(/,
    // INVOICE_BOOKABLE_STATUSES asked of a row a screen already holds.
    /!\s*[\w.?]*journal_entry_id\s*&&\s*INVOICE_BOOKABLE_STATUSES\.includes\(/,
    /INVOICE_BOOKABLE_STATUSES\.includes\([^)]*\)\s*&&\s*!\s*[\w.?]*journal_entry_id/,
  ],
  sanctioned: ['lib/invoices/awaits-booking.ts'],
}
