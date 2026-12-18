export default {
  rule: 'reverse-charge-basis-pair-cost',
  says: 'Read per account from balances, a 44xx/45xx reverse-charge basis account costs only what its 4598 offset does not net away, and 4598 is never a cost.',
  home: 'src/lib/reports/kpi.ts: kpiExpenseAccounts',
  why: 'The KPI page ranked each cost account on its own and dropped the credit 4598, so every reverse-charge purchase showed its basis amount as a top cost beside the real one.',
  match: [
    // A basis leg read against trial-balance closing columns by hand.
    /isReverseChargeBasis(?:Leg|Account)\([^)]*\)[^;]*closing_(?:debit|credit)/,
    /closing_(?:debit|credit)[^;]*isReverseChargeBasis(?:Leg|Account)\(/,
    /(?:RC_BASIS_OFFSET_ACCOUNT|'4598')[^;]*closing_(?:debit|credit)/,
  ],
  sanctioned: ['lib/reports/kpi.ts'],
}
