export default {
  rule: 'k3-transition-voucher',
  says: 'A verifikat is one the transition to K3 booked, read as the adjustment of the opening balance, when it is dated the transition date and the transition records it or it carries what the transition writes on every voucher it books (source type system and the transition description): a voucher reversed before the transition was committed again is recorded nowhere else.',
  home: 'src/lib/bokslut/k3-transition/transition.ts: isK3TransitionVoucher',
  why: 'Only the latest transition voucher was read as the effect of the change of principle, so a transition reversed and booked again left the first voucher and its storno unclassified and blocked the year.',
  match: [
    // The transition voucher told by its description by hand.
    /[!=]==\s*TRANSITION_DESCRIPTION\b/,
    /\bTRANSITION_DESCRIPTION\s*[!=]==/,
  ],
  sanctioned: ['lib/bokslut/k3-transition/transition.ts'],
}
