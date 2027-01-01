export default {
  rule: 'balance-year-on-date',
  says: 'A booked balance on a date is read in the recorded year that holds the date, else in the last one before it: until the next year is opened, its closing balance is what the books hold.',
  home: 'src/lib/bookkeeping/suggest-fiscal-period.ts: balanceYearOn, balanceDayIn (from the database: src/lib/measures/params.ts: balancePeriodOn)',
  why: 'A year is opened by its first booking, so asking for the year that contains today left every company without a booked balance from New Year\'s Day until then: the forecast started at 0 and no check could compare the books with the bank.',
  match: [
    /\b(?:require)?[fF]iscalPeriodContaining\(/,
    /\bperiod_start\s*<=\s*\w+\s*&&\s*\w+\s*<=\s*\w+\.period_end\b/,
    /\.gte\(\s*'period_end'/,
  ],
  scan: [
    'lib/unexplained/',
    'lib/reconciliation/bank-balance-check.ts',
    'lib/reconciliation/manual-reconciliation.ts',
    'lib/forecast/',
  ],
}
