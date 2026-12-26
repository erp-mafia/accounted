export default {
  rule: 'accrual-remaining',
  says: 'What is left of a periodisering is its total minus the months already posted, and nothing once it is cancelled: what the months not yet posted share when it is re-planned, and what every view shows as left.',
  home: 'src/lib/bookkeeping/accruals/remaining.ts: accrualRemaining',
  why: 'The re-plan computed it on the server while the "Ändra periodisering" dialog read it only from the dry run, so the dialog said 0 kr left until a change was made.',
  match: [
    // A total with the posted (dissolved) months taken off it by hand, in kronor or in öre. How many are posted is another figure.
    /[tT]otal\w*\b[^;]*?\s-\s*[^;]*?(?:[pP]osted|[dD]issolved)(?!\w*(?:[cC]ount|\.length))/,
  ],
  sanctioned: ['lib/bookkeeping/accruals/remaining.ts'],
}
