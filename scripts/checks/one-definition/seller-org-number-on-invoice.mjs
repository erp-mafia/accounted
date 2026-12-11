export default {
  rule: 'seller-org-number-on-invoice',
  says: "The seller's org number an invoice document, mail or reminder shows its buyer is asked for, never read off the company row: an enskild firma may leave its personnummer off what it sends private persons.",
  home: 'src/lib/invoices/seller-org-number.ts: sellerOrgNumber',
  why: "The PDF footer, four mail footers, the reminder and the bank-app QR code each printed company.org_number on their own, so one that missed the owner's choice would put a personnummer on an invoice anyone may read.",
  match: [/\b(?:company|companySettings|settings|seller)\??\.org_number\b/],
  sanctioned: ['lib/invoices/seller-org-number.ts'],
  allowed: {
    'lib/invoices/payment-qr.ts': 'Tells a missing number from a hidden one, for the reason it gives; prints nothing.',
    'lib/invoices/bank-payment-qr.ts': 'Writes the code payment-qr.ts has already decided to print.',
    'lib/invoices/invoice-parties.ts': 'Whether the seller has any identity to show in the editor.',
    'lib/invoices/peppol-bis-billing.ts': 'The e-invoice states its seller: Peppol requires it.',
    'lib/invoices/peppol-identifiers.ts': "The company's own Peppol address.",
    'lib/invoices/peppol-registration.ts': "The company's own Peppol registration.",
    'lib/invoices/counterparty-setoff/book.ts': 'The verifikat of a set-off, kept in the books.',
  },
  scan: ['lib/email/', 'lib/invoices/', 'lib/reminders/'],
}
