export default {
  rule: 'voucher-date-notice',
  says: "A new verifikat's date is held against the räkenskapsår picked in the sidebar, and against the month of the verifikat booked before it, in one place: a notice, never a refusal, and silent on a date stated by what is being booked.",
  home: 'src/lib/bookkeeping/voucher-date-notice.ts: voucherDateNotice',
  why: "With last year picked, a new verifikat opened on today's date and was booked in this year without a word, and the notice about another month was dead for half a year because the form that held the month closes after each booking.",
  match: [
    // entryMonth !== lastPostedMonth, previousMonth !== month: the month by hand.
    /\b(?:entry|voucher)Month\s*!==\s*\w*[mM]onth\b/,
    /\b\w*(?:[pP]osted|[pP]revious)Month\s*!==\s*\w*[mM]onth\b/,
    // periodForDate.id !== workingPeriod.id, scope.periodId !== datePeriod.id: the year by hand, in either order.
    /\b(?:periodForDate|datePeriod|selectedPeriodObj)\??\.id\s*!==\s*(?:workingPeriod|fiscalScope|scope)\b/,
    /\b(?:workingPeriod|fiscalScope|scope)(?:\??\.\w+)+\s*!==\s*(?:periodForDate|datePeriod|selectedPeriodObj)\b/,
  ],
  sanctioned: ['lib/bookkeeping/voucher-date-notice.ts'],
}
