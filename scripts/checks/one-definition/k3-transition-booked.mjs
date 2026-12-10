export default {
  rule: 'k3-transition-booked',
  says: "A first K3 year after K2 has its transition to K3 when the transition is made on that year and booked (its voucher posted and dated the transition date, the year's first day, or nothing to book); otherwise the årsredovisning refuses the year (AR-K3-TRANSITION-MISSING, or AR-K3-FIRST-YEAR-UNSUPPORTED for one made on an earlier year) and the bokslut warns before the close.",
  home: 'src/lib/bokslut/arsredovisning/eligibility.ts: k3TransitionIssue, read before the close through src/lib/bokslut/arsredovisning/k3-first-year.ts: loadK3FirstYearTransition',
  why: 'The bokslut could close a first K3 year after K2 without its transition, which the årsredovisning then refused.',
  match: [
    // The transition judged booked by hand from its fields.
    /this_year\s*&&\s*[\w.?]+\.committed/,
    /committed\s*&&\s*[\w.?]+\.this_year/,
  ],
  sanctioned: ['lib/bokslut/arsredovisning/eligibility.ts'],
}
