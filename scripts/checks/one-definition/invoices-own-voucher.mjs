export default {
  rule: 'invoices-own-voucher',
  says: "A verifikat that Accounted posted for an invoice (invoice_created or supplier_invoice_registered, with a source_id) is that invoice's own, also where the invoice names none: it is neither offered nor linked as the verifikat of another.",
  home: 'src/lib/bookkeeping/booked-voucher-candidates.ts: isAnInvoicesOwnVoucher',
  why: 'The search behind "Koppla till verifikat" left such a verifikat out and the link itself did not ask, so a request could tie one invoice to the booking of another.',
  match: [
    /source_type === '(invoice_created|supplier_invoice_registered)' && !*\w*\.?source_id/,
  ],
  sanctioned: ['lib/bookkeeping/booked-voucher-candidates.ts'],
}
