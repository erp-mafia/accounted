export default {
  rule: 'booking-deadline',
  says: 'An affärshändelse is booked at the latest 50 days after the end of its month (BFNAR 2013:2 p. 3.6).',
  home: 'src/lib/core/bookkeeping/booking-deadline.ts: bookingDeadline',
  why: 'The check of unbooked bank rows and the question whether a fiscal year is still being worked on count the same days.',
  match: [
    // addDaysIso(monthEnd, 50): the last day counted by hand.
    /\baddDays(?:Iso)?\((?:\s*[\w.?!]*month_?end\s*,\s*50|.*,\s*BOOKING_DEADLINE_DAYS_AFTER_MONTH)\s*\)/i,
    // daysBetweenIso(monthEnd, today) > 50: the days passed, compared by hand.
    /\bdaysBetweenIso\((?:\s*[\w.?!]*month_?end\s*,.*\)\s*[<>]=?\s*50\b|.*\)\s*[<>]=?\s*BOOKING_DEADLINE_DAYS_AFTER_MONTH\b)/i,
  ],
  sanctioned: ['lib/core/bookkeeping/booking-deadline.ts'],
}
