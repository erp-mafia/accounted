export default {
  rule: 'bulk-book-row-set',
  says: 'Bank rows a list offers to book as one samlingsverifikat are at least two, all of one date and all of one direction (in, or everything else), and the next such set is the oldest day, its incoming rows first.',
  home: 'src/lib/transactions/book-per-day.ts: bulkBookable, nextBookingDay',
  why: "Bankrader kept the test inline beside its Bokför i klump button, so the button that selects the next day to book per day would have been a second copy that could offer a set the first refuses.",
  match: [
    // "same date and same direction" written again over the selected rows.
    /\.date\s*===\s*\w+\.date\s*&&\s*\(\s*\w+\.amount\s*>\s*0\s*\)\s*===\s*\(\s*\w+\.amount\s*>\s*0\s*\)/,
  ],
  sanctioned: ['lib/transactions/book-per-day.ts'],
}
