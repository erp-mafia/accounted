export default {
  rule: 'client-click-decides',
  says: 'Which proposals a person\'s click on the card in an AI client may decide, on a connection that may not approve itself, is asked of decidableByClientClick: when the card is drawn, and again at the click.',
  home: 'src/lib/pending-operations/client-click.ts: decidableByClientClick',
  why: 'The card and its door ask the same question at different times: a second copy would show a button the door refuses, or let the door take a proposal the card leaves to Accounted.',
  match: [
    // Web-only and what cannot be taken back, weighed together by hand.
    /requiresWebApproval\([^\n]*\)\s*(?:\|\||&&)\s*!?(?:cannotBeUndone|approvalConsequence|approvesInReview)\(/,
    /(?:cannotBeUndone|approvesInReview)\([^\n]*\)\s*(?:\|\||&&)\s*!?requiresWebApproval\(/,
  ],
  sanctioned: ['lib/pending-operations/client-click.ts'],
}
