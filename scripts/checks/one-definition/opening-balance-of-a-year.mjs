export default {
  rule: 'opening-balance-of-a-year',
  says: 'A fiscal year opens on the closing balance of the year before it (ÅRL 2 kap. 4 §): on the IB verifikat it points at, otherwise on what compute_prior_opening_balances carries into it. A reader calls getOpeningBalances and leaves its obEntryId out of the year.',
  home: 'src/lib/reports/opening-balances.ts: getOpeningBalances',
  why: 'The derived opening balance added up every earlier year in the app, so a year opened on figures last year did not close with wherever the older years did not add up to the opening balance that came after them.',
  match: [
    // supabase.rpc('compute_prior_opening_balances', ...): the derived half alone.
    /\.rpc\(\s*'compute_prior_opening_balances'/,
  ],
  sanctioned: ['lib/reports/opening-balances.ts'],
  allowed: {
    'lib/reports/kpi-report.ts': 'Reads it beside the other KPI aggregates in one round trip. An IB verifikat the year does not point at counts as a movement there.',
    'lib/byra/kpi-overview.ts': 'The same read as kpi-report.ts, for each client of a byrå.',
  },
}
