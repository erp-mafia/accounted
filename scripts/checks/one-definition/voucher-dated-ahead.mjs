export default {
  rule: 'voucher-dated-ahead',
  says: 'A typed verifikat dated after today in Sweden gets one warning the person confirms, never a refusal; a door asks voucherDatedAheadWarning through the voucher warnings guard (confirmVoucherWarnings where it has no typed lines: a bank row booked by category, a samlingsverifikat, a date moved by a rättelse), and a staged proposal carries it as a note.',
  home: 'src/lib/bookkeeping/voucher-dated-ahead.ts: voucherDatedAheadWarning',
  why: 'A verifikat dated a year ahead was proposed without a word: no door asked about a date after today.',
  match: [
    // entryDate > today, voucher_date > todayIsoStockholm(): the check by
    // hand. A call with an argument is another day (imported-voucher-dated-ahead),
    // and <= today is an as-of filter.
    /\b(?:entry|voucher)_?[dD]ate\s*>\s*(?:today\w*\b(?!\()|todayIsoStockholm\(\))/,
    // today < entryDate: the same, operands turned.
    /(?:\btoday\w*\b(?!\()|todayIsoStockholm\(\))\s*<\s*[\w?.]*\b(?:entry|voucher)_?[dD]ate\b/,
  ],
  sanctioned: ['lib/bookkeeping/voucher-dated-ahead.ts'],
  allowed: {
    'lib/reports/vat-settlement.ts': 'The settlement reads balances through the later of its date and today: a date choice, not a warning about the date.',
  },
}
