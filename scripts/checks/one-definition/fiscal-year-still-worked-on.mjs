export default {
  rule: 'fiscal-year-still-worked-on',
  says: 'A fiscal year is still being worked on, so that a verifikat can be added inside it, while it is going on and until its last month should have been booked, 50 days after its last day, unless it is closed or locked here, lies behind the company lock date, or its annual report is out for signature, signed or registered.',
  home: 'src/lib/core/bookkeeping/year-still-worked-on.ts: isYearStillWorkedOn',
  why: 'A year is open here until somebody closes it, so a year finished long ago in another program reads as worked on the moment its file is imported.',
  match: [
    // addDaysIso(period.period_end, 50): the last day counted by hand.
    /\baddDays(?:Iso)?\(\s*[\w.?!]*(?:period_?[eE]nd|\bend|lastDay)\s*,\s*50\s*\)/,
    // daysBetweenIso(period.period_end, today) > 50: the days passed, compared by hand.
    /\bdaysBetweenIso\(\s*[\w.?!]*(?:period_?[eE]nd|\bend|lastDay)\s*,.*\)\s*[<>]=?\s*50\b/,
    // bookingDeadline(period.period_end): the deadline of the year's last month, taken as the whole answer.
    /\bbookingDeadline\(\s*[\w.?!]*(?:period_?[eE]nd|(?:fiscal)?_?[yY]ear_?[eE]nd|\bend|lastDay)\s*\)/,
  ],
  sanctioned: ['lib/core/bookkeeping/year-still-worked-on.ts'],
}
