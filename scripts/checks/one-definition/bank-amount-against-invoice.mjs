export default {
  rule: 'bank-amount-against-invoice',
  says: 'A bank amount that may pay a customer invoice is held against what the invoice asks for (öresavrundning applied) when it is exactly that, else against its open amount to the öre.',
  home: 'src/lib/invoices/amount-due.ts: amountHeldAgainst',
  why: 'Every matcher compared with remaining_amount, so 1 481 kr paid on an invoice that asks for 1 481 kr (1 480,72 to the öre) was a near amount: no exact hit, no invoice for its part of a Bankgirot deposit, and a split that did not add up.',
  match: [
    // const invoiceAmount = invoice.remaining_amount ?? invoice.total: the figure a matcher compares with.
    /\b(?:invoiceAmount|remainingOf)\b[^=\n]*=\s*(?:\(invoice: MatchableInvoice\): number =>\s*)?(?:Number\()?invoice\.remaining_amount\s*\?\?/,
    // const remaining = Number(invoice.remaining_amount ?? invoice.total ?? 0): the same, before a comparison with a part.
    /\bconst remaining\s*=\s*Number\(invoice\.remaining_amount\s*\?\?\s*invoice\.total\s*\?\?\s*0\)/,
  ],
  sanctioned: ['lib/invoices/amount-due.ts'],
}
