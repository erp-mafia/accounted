export default {
  rule: 'reverse-charge-basis-pair-cost',
  says: 'Read per account from balances, the 44xx/45xx reverse-charge and import basis accounts and their offset (4598, or a chart\'s 4599) together cost what they net to, shown on the basis accounts by their own balances in whole öre; the offset shows only a debit no basis account can take back.',
  home: 'src/lib/reports/kpi.ts: kpiExpenseAccounts',
  why: 'The KPI page ranked each cost account on its own and dropped the credit 4598, so every reverse-charge purchase showed its basis amount as a top cost beside the real one.',
  match: [
    // A basis leg read against trial-balance closing columns by hand.
    /(?:isReverseChargeBasis(?:Leg|Account)|isBasisOffsetAccount)\([^)]*\)[^;]*closing_(?:debit|credit)/,
    /closing_(?:debit|credit)[^;]*(?:isReverseChargeBasis(?:Leg|Account)|isBasisOffsetAccount)\(/,
    /(?:RC_BASIS_OFFSET_ACCOUNT|'4598')[^;]*closing_(?:debit|credit)/,
  ],
  sanctioned: ['lib/reports/kpi.ts'],
}
