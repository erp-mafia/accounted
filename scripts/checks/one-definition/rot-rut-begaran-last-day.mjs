export default {
  rule: 'rot-rut-begaran-last-day',
  says: 'The last day of a ROT, RUT or grön teknik begäran om utbetalning is the rot_rut_begaran deadline: 31 January after the payment year, moved to the next banking day. No door spells out 31 January itself.',
  home: 'src/lib/tax/deadline-config.ts: getRotRutBegaranLastDay',
  why: 'The begäran file, the grön teknik list and the Visma import compared with a literal 31 January while the deadline row moved to Monday 1 February 2027, so the last valid day warned that the deadline had passed.',
  match: [
    // `${paidYear + 1}-01-31`: the statutory day glued onto a year.
    /\}-01-31\b/,
  ],
  sanctioned: ['lib/tax/deadline-config.ts'],
  // Kontrolluppgifter (KU20, KU31) also fall on 31 January: a different rule
  // with its own homes under lib/bolaget, so only the begäran's doors are read.
  scan: ['lib/invoices', 'app/api/rot-rut', 'app/(dashboard)/invoices', 'components/invoices', 'extensions'],
}
