export default {
  rule: 'self-billed-document-voucher',
  says: "A självfaktura's own document (a fresh upload under its Underlag, or the Inkorg document it is registered from) goes onto the verifikat its registration posted, and only where the invoice is self-billed, no credit note stands against it (in full or in part) and that verifikat exists; a document picked from the archive stays a reference. What sits on that verifikat is the invoice's underlag, linked or not (selfBilledRegistrationVoucherId).",
  home: 'src/lib/invoices/self-billed-document.ts: selfBilledDocumentVoucherId, selfBilledRegistrationVoucherId',
  why: 'The editor put the Inkorg document on the registration verifikat by a test of its own while the Underlag upload left the same file free, so Arkiv filed it in the Inkorg as a supplier invoice to book and people uploaded it onto the verifikat a second time.',
  match: [
    // invoice.is_self_billed && invoice.journal_entry_id: the rule written by hand.
    /\bis_self_billed\s*&&[^;]*\bjournal_?[eE]ntry_?[iI]d\b/,
    /\bjournal_?[eE]ntry_?[iI]d\b[^;]*&&[^;]*\bis_self_billed\b/,
    // The editor's own test of the same rule, before it read the home.
    /\bfromInbox\s*&&\s*[\w?.]+\.journal_entry_id\b/,
  ],
  sanctioned: ['lib/invoices/self-billed-document.ts'],
}
