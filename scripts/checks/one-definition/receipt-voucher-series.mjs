export default {
  rule: 'receipt-voucher-series',
  says: "A voucher whose underlag is a receipt takes the company's receipts series, after an explicit pick and the bank account's own series and before the per-type map, decided in one place whatever the door.",
  home: 'src/lib/bookkeeping/receipt-voucher-series.ts: resolveReceiptVoucherSeries (the order in firstVoucherSeries)',
  why: 'Each door resolved the bank account series by hand and one door never did, so a receipt read the setting its own way would land in a different series depending on how it was booked.',
  match: [
    // A door reading the setting itself instead of asking the home.
    /\.select\([^)]*receipt_voucher_series/,
  ],
  sanctioned: ['lib/bookkeeping/receipt-voucher-series.ts'],
  allowed: {
    'lib/company/settings-service.ts': 'the settings read returns the stored setting to the settings doors; it decides no series.',
  },
}
