export default {
  rule: 'sie-booked-opening-difference',
  says: "The verifikat an SIE import booked for the difference between last year's closing balance and the file's #IB is part of what the year opens on for as long as it stands: whoever compares a file's #IB with the books, or books it, reads it with standingOpeningDifference.",
  home: 'src/lib/import/sie-continuity.ts: standingOpeningDifference',
  why: "The comparison counted that verifikat and the review after an undone import did not: it offered the file's whole #IB beside it, which would have booked the split twice.",
  match: [/job_result->details->openingBalanceBooked/],
  sanctioned: ['lib/import/sie-continuity.ts'],
}
