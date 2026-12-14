export default {
  rule: 'voucher-dated-ahead',
  says: 'A typed verifikat dated after today in Sweden gets one warning the person confirms, never a refusal; a door asks voucherDatedAheadWarning through the voucher warnings guard.',
  home: 'src/lib/bookkeeping/voucher-dated-ahead.ts: voucherDatedAheadWarning',
  why: 'A verifikat dated a year ahead was proposed without a word, and a second copy of the check in one door would warn there and not in the others.',
  match: [/\bentry_?[dD]ate\s*(?:>|<=)\s*(?:today\b|todayIsoStockholm\(\))/],
  sanctioned: ['lib/bookkeeping/voucher-dated-ahead.ts'],
  allowed: {
    'lib/reports/vat-settlement.ts': 'The settlement reads balances through the later of its date and today: a date choice, not a warning about the date.',
  },
}
