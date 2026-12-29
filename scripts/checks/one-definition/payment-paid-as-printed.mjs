export default {
  rule: 'payment-paid-as-printed',
  says: 'A customer payment whose amount no bank row or payment service states is booked at the whole kronor Accounted prints, the öre on 3740, only for an invoice that went out from Accounted or is issued with the payment.',
  home: 'src/lib/invoices/paid-as-printed.ts: isPaidAsPrinted',
  why: 'An invoice brought over from another system asks for the exact total that system printed. Rounded by Accounted\'s setting, its payment would debit the bank account öre that nobody paid.',
  match: [
    // The öresavrundning a payment books, asked without asking whose invoice it is.
    /\b(?:statedOreRoundingOf|paymentOreRoundingOf)\(/,
  ],
  sanctioned: ['lib/bookkeeping/invoice-entries.ts'],
  allowed: {
    'extensions/general/mcp-server/invoice-stage-preview.ts':
      'The lines an approver is shown: isPaidAsPrinted is passed along for a payment, and a kontantfaktura is issued with its payment.',
  },
}
