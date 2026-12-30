export default {
  rule: 'paid-by-customer',
  says: 'What a customer has paid on an invoice is what the payments took off it and the öre their verifikat hold. What was paid back on a credit note is read the same way.',
  home: 'src/lib/invoices/paid-by-customer.ts: paidByCustomer',
  why: 'The PDF and the betalningsbekräftelse each stated paid_amount, so a customer who had paid 688 kr was told 687,50 kr.',
  match: [
    // paid_amount with "Att betala" standing in for it: what was paid, worked out in place.
    /paid_amount\s*\?\?\s*(?:\(\s*\w+\.status\b|\(?\s*getAmountToPay\(|\(?\s*(?:amountToPay|toPay)\b)/,
    // paid_amount shown as it is, with 0 standing in for it.
    /formatCurrency\(\s*\w+\.paid_amount\s*\?\?\s*0\b/,
  ],
}
