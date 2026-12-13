export default {
  rule: 'k3-transition-recorded-voucher',
  says: 'Whether a verifikat is the one a booked transition to K3 was posted with (k3_transitions.journal_entry_id names it), whose lines and date the database keeps and which it never deletes, is asked of k3TransitionRecordsVoucher, or k3TransitionVoucherAmong for a page of verifikat: the rättelse previews refuse from it, the storno track refuses Rätta rader and Rätta datum from it while its year is open (own-correction-flow.ts), and the verifikat page and list offer no Stryk rader, Rätta rader, Rätta datum, new date or Radera from it.',
  home: 'src/lib/core/bookkeeping/k3-transition-voucher.ts: k3TransitionRecordsVoucher, k3TransitionVoucherAmong',
  why: "The verifikat page offered Stryk rader, a new date and Radera on the transition's verifikat, which the database refuses, because only the rättelse previews read the pointer.",
  match: [
    // The pointer read by hand on one line.
    /from\(\s*['"]k3_transitions['"]\s*\).*['"]journal_entry_id['"]/,
    // A verifikat compared with the transition's pointer by hand.
    /[Tt]ransition\w*\??\.journal_entry_id\s*[!=]==\s*(?!null\b|undefined\b)[\w?.]+/,
    /[!=]==\s*[\w?.]*[Tt]ransition\w*\??\.journal_entry_id\b/,
  ],
  sanctioned: ['lib/core/bookkeeping/k3-transition-voucher.ts'],
  allowed: {
    'lib/bokslut/k3-transition/transition.ts':
      'isK3TransitionVoucher, the home of k3-transition-voucher: a verifikat read as the adjustment of the opening balance on the transition date, a reversed one included; not whether the database refuses changing the one the transition records now.',
  },
}
