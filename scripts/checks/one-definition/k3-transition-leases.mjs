export default {
  rule: 'k3-transition-leases',
  says: 'The ingångsbalansräkning of a first K3 year misses a finansiellt leasingavtal when the company takes up its finansiella leasingavtal as asset and liability (the register switched on, the relief of K3 20.29 not kept) and the register holds one that began before the transition date, runs past it and has no booked start; the årsredovisning then refuses the year (AR-K3-TRANSITION-LEASES-UNSUPPORTED), and the bokslut and the transition warn of it first.',
  home: 'src/lib/bokslut/leasing/register.ts: financeLeasesMissingAtTransition, worded in src/lib/bokslut/arsredovisning/eligibility.ts: k3TransitionLeaseIssue',
  why: 'The transition to K3 books no lease and the register books one only at its own start, so a first K3 year left out the asset and the liability K3 35.9 a requires without saying so.',
  match: [
    // A lease's start compared with the transition date by hand.
    /start_?date\s*[<>]=?\s*[\w.?]*transition_?date\b/i,
  ],
  sanctioned: ['lib/bokslut/leasing/register.ts'],
  scan: ['lib/'],
}
