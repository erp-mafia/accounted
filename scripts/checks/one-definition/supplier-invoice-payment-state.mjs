const rule = {
  rule: 'supplier-invoice-payment-state',
  says: 'Whether a supplier invoice is paid, and what is known beside it, has one answer, supplierInvoicePaymentState, one wording, supplierInvoicePaymentStateText, and one way to show it, supplierInvoicePaymentDisplay: the invoice list, the invoice page, the supplier card, the invoice picker, Alla inköp, the Inkorg and gnubok_list_supplier_invoices all show it.',
  home: 'src/lib/supplier-invoices/payment-state.ts: supplierInvoicePaymentState',
  why: 'Each surface built its own from the stored status and side signals: one payment order nobody had signed read Att godkänna, Väntar på signering and I betalning on three pages, and a paid invoice looked like an unpaid one.',
  match: [
    // supplierInvoiceStatusDisplay(inv.status): the stored status shown as the state.
    /\bsupplierInvoiceStatusDisplay\(/,
    // invoice.auto_debit ? t('..._badge'): a side signal shown as a chip of its own.
    /\bauto_debit_badge\b|\bin_batch_chip\b|\bbank_payment_unsigned_chip\b/,
    // { bank_payment: 'label', ... }: a label per open payment marker.
    /\bOPEN_PAYMENT_MARKER_LABEL\w*/,
  ],
  sanctioned: [
    'lib/supplier-invoices/payment-state.ts',
    'lib/supplier-invoices/payment-state-text.ts',
    'lib/supplier-invoices/payment-state-display.ts',
    'lib/supplier-invoices/status-display.ts',
  ],
}

export default rule
