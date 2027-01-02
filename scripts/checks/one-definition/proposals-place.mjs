export default {
  rule: 'proposals-place',
  says: 'Where a person approves or rejects agent proposals (the menu path) is written as PROPOSALS_PLACE, PROPOSALS_PLACE_SV or PROPOSALS_PLACE_EN, never by hand.',
  home: 'src/lib/pending-operations/proposals-place.ts: PROPOSALS_PLACE, PROPOSALS_PLACE_SV, PROPOSALS_PLACE_EN',
  why: 'The queue was called Rutin, then Att godkänna, and then moved into the Inkorg for companies with the decision inbox. Each text held its own copy of the path, so agents sent people to a menu row they did not have.',
  match: [
    // "Att göra › Att godkänna", "Att göra > Rutin", "Att göra › Inkorg › Att godkänna", also escaped in a widget.
    /Att g(?:ö|\\+u00f6)ra\s*(?:›|>|&rsaquo;|\\+u203a)\s*(?:Att godk(?:ä|\\+u00e4)nna|Rutin|Inkorg\s*(?:›|>|&rsaquo;|\\+u203a)\s*(?:Att g|G)odk(?:ä|\\+u00e4)nn)/,
    /To do\s*[›>]\s*(?:To approve|Inbox\s*[›>]\s*(?:To a|A)pprove)/,
  ],
  sanctioned: ['lib/pending-operations/proposals-place.ts'],
}
