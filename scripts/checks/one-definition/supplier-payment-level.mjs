const rule = {
  rule: 'supplier-payment-level',
  says: 'How sure a bank row is a supplier invoice\'s payment (exakt, stark, trolig) is read off the supplier invoice matcher\'s own pass, in one place.',
  home: 'src/lib/invoices/supplier-invoice-matching.ts: supplierInvoiceMatchLevel',
  why: 'The payment state, the MCP answer and the bank row\'s match each show how sure a proposed supplier payment is; a level mapped from the matcher\'s pass by hand on one of them would call the same pair exakt on one page and trolig on the next.',
  match: [
    // A matcher pass named beside a level word: { payment_reference: 'exakt' }, method === 'amount_date' ? 'trolig'.
    /\b(payment_reference|amount_bankgiro|amount_date|fuzzy_name)\b[^\n]*['"](exakt|stark|trolig)['"]/,
  ],
  sanctioned: ['lib/invoices/supplier-invoice-matching.ts'],
}

export default rule
