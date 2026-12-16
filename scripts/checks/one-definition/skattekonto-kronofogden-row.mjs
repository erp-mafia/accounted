export default {
  rule: 'skattekonto-kronofogden-row',
  says: 'A skattekonto row is Kronofogden-only when Skatteverket reports a carried-out event with an amount at Kronofogden and none at Skatteverket; it is stored with status kronofogden, and every reader of Skatteverket\'s side leaves it out.',
  home: 'src/lib/skatteverket/skattekonto-open-rows.ts: isKronofogdenOnlyTransaction, isKronofogdenOnlyRow, whereSkatteverketRow, KRONOFOGDEN_ROW_STATUS',
  why: 'The sync dropped these rows as incomplete, so the mirror missed every payment and kostnadsränta at Kronofogden; stored as 0 kr Skatteverket events they would have become open work in every list, count, booking and reconciliation that reads status booked.',
  match: [
    // The status tested or filtered by hand.
    /status['"]?\s*(?:[!=]==?|,)\s*['"]kronofogden['"]/,
    // Skatteverket's side read by hand: whereSkatteverketRow.
    /\.in\(\s*['"]status['"]\s*,\s*\[\s*['"]booked['"]\s*,\s*['"]upcoming['"]\s*\]/,
    // The incoming row classified by hand: no amount at Skatteverket, one at Kronofogden.
    /beloppKronofogden\s*!==?\s*(?:0|null|undefined)\b/,
  ],
  sanctioned: ['lib/skatteverket/skattekonto-open-rows.ts'],
}
