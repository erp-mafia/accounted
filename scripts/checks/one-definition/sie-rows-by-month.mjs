export default {
  rule: 'sie-rows-by-month',
  says: "A row of an SIE file dated in another month than its verifikation is booked on the verifikation's date, unless the importer has chosen options.splitVouchersByMonth; which rows move then, and into which verifikat, is what monthVouchersOf does and voucherMonthsTold says.",
  home: 'src/lib/import/sie-voucher-months.ts: monthVouchersOf',
  why: 'The review, the dry run, the import and an append all count the same rows: a second reading of them would promise one thing and book another, or take a verifikation booked in parts for a changed one.',
  match: [
    // line.date ?? voucher.date: the day a row counts on, read by hand.
    /\.date\s*(?:\?\?|\|\|)\s*(?:\w+\.)*voucher\.date\b/i,
  ],
  sanctioned: ['lib/import/sie-voucher-months.ts'],
}
