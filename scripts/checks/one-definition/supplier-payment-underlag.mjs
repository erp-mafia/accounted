export default {
  rule: 'supplier-payment-underlag',
  says: "What backs a supplier invoice's verifikat by hänvisning (BFL 5 kap 7 §) has one answer: the invoice's own document when it is anchored, and for a payment, else the first current document on the invoice's registration verifikat.",
  home: 'src/lib/core/documents/payment-underlag.ts: paymentUnderlagDocuments (SQL mirror: verifikat_without_documents, list_verifikat_missing_underlag, transactions_without_documents)',
  why: "Three TS copies read only the invoice's document_id, so a payment whose invoice kept its contract on the registration verifikat (where the invoice page's underlag list puts it) warned Underlag saknas on the verifikat list and the bank rows while nothing else could clear it.",
  match: [
    // Reading a supplier invoice's document together with its anchor: the check by hand.
    /document:document_attachments\(journal_entry_id\)/,
  ],
  sanctioned: [
    'lib/core/documents/payment-underlag.ts',
    'lib/core/documents/underlag-counts.ts',
    'lib/core/bookkeeping/journal-entry-references.ts',
  ],
}
