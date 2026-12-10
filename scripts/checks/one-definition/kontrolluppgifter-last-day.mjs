export default {
  rule: 'kontrolluppgifter-last-day',
  says: 'The last day of the kontrolluppgifter (KU20, KU31) for an inkomstår is the kontrolluppgifter deadline: 31 January the year after, moved to the next banking day. No door spells out 31 January itself.',
  home: 'src/lib/tax/deadline-config.ts: getKontrolluppgifterLastDay',
  why: 'The Bolaget KU31 reminder and the KU31 and KU20 status said 31 January while the kontrolluppgifter row moved to Monday 1 February 2027, so the same company saw two last days and the reminder went overdue on the real last day.',
  match: [
    // `${year + 1}-01-31`: the statutory day glued onto a year.
    /\}-01-31\b/,
  ],
  sanctioned: ['lib/tax/deadline-config.ts'],
  // The ROT, RUT and grön teknik begäran also falls on 31 January: a
  // different rule with its own home, so only the kontrolluppgifter doors
  // are read.
  scan: ['lib/bolaget', 'app/api/bolaget', 'components/bolaget'],
}
