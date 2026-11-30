export default {
  rule: 'booking-against-underlag',
  says: 'What a booking form is about to book is compared with the document (its total, VAT and date: from its reading, else its stored record; a bank row\'s date against the days the document may be paid on) in one place, to the öre.',
  home: 'src/lib/documents/extract/booking-checks.ts: bookingChecks (figures from booking-figures.ts readingFigures, underlagFigures and checkFigures)',
  why: 'A check shown before booking that reads the record its own way would disagree with the one shown beside it on another screen.',
  match: [
    // Reading the record's total or VAT straight off the payload instead of through underlagFigures.
    /\.(?:total_amount|vat_amount)\??\.normalized\b/,
    /\[['"](?:total_amount|vat_amount)['"]\]\??\.normalized\b/,
  ],
  sanctioned: ['lib/documents/extract/booking-figures.ts', 'lib/documents/extract/booking-checks.ts'],
}
