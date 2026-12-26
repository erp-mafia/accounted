export default {
  rule: 'invoices-own-voucher',
  says: "A verifikat books an invoice already when an invoice names it, or Accounted posted it for one (a source_id with invoice_created or supplier_invoice_registered), and so does a rättelse of such a verifikat, which names no invoice itself: it is neither offered nor linked as the verifikat of another invoice.",
  home: 'src/lib/bookkeeping/booked-voucher-candidates.ts: takenVouchers',
  why: 'The search behind "Koppla till verifikat" left such a verifikat out and the link itself did not ask, and neither asked what a rättelse corrects, so one invoice could be tied to the booking of another.',
  match: [
    /source_type === '(invoice_created|supplier_invoice_registered)' && !*\w*\.?source_id/,
  ],
  sanctioned: ['lib/bookkeeping/booked-voucher-candidates.ts'],
}
