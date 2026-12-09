export default {
  rule: 'grouped-beskattningsar',
  says: 'For the dates SFL 3 kap. 5 § lists, a juridisk person\'s räkenskapsår ending in another month than April, June, August or December counts as the one of those four beskattningsår that ends next after it; one function maps the end month.',
  home: 'src/lib/tax/deadline-config.ts: groupedBeskattningsarEndMonth',
  why: 'Helårsmoms and the inkomstdeklaration grouped the twelve year-ends into four, while the fyllnadsinbetalning dates counted from each räkenskapsår\'s own end month: one to three months early for eight of twelve year-ends.',
  match: [
    // fiscalYearEndMonth <= 4, endMonth >= 1 && endMonth <= 4: the first group written by hand.
    /[mM]onth\s*<=\s*4\b/,
  ],
  sanctioned: ['lib/tax/deadline-config.ts'],
  allowed: {
    'lib/reports/sru/envelope.ts': 'the SRU blankett period suffix (P1 to P4), the file-format code Skatteverket gives the same four periods',
  },
}
