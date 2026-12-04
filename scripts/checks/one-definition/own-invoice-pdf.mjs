export default {
  rule: 'own-invoice-pdf',
  says: "Accounted's own render is the invoice only for a document issued here: not a self-billed invoice, not one registered from the books.",
  home: 'src/lib/invoices/own-invoice-pdf.ts: hasOwnInvoicePdf',
  why: 'The invoice page withheld the generated PDF of a self-billed or registered invoice while the email copy read only its status, so the copy could mail a render that is not the invoice.',
  match: [
    /!\s*isSelfBilled\s*&&\s*!\s*registeredFromBooks\b/,
    /!\s*[\w.?]*is_self_billed\s*&&\s*!\s*isRegisteredFromBooks\(/,
  ],
  sanctioned: ['lib/invoices/own-invoice-pdf.ts'],
  allowed: {},
}
