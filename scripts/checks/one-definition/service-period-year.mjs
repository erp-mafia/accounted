export default {
  rule: 'service-period-year',
  says: 'A service period boundary the document prints without its year comes back from the reading as --MM-DD and gets its year in one place: from the boundary that prints one, else from the invoice date (the period starting within three months after it, else the one it lies in, else the one that ended within three months before it), else none.',
  home: 'src/lib/documents/inbox-extraction/service-period-years.ts: settleServicePeriodYears, SERVICE_PERIOD_RULE',
  why: 'The reading was told to write every date as YYYY-MM-DD and never to infer the period from the invoice date, so a period printed without a year ("1 mars - 30 juni") came back empty or with a year the model picked, and no accrual was suggested.',
  match: [
    // A day without a year read by hand: a regex anchored on the leading "--".
    /\/\^--(?:\(|\\d|\[)/,
    // A service period given the invoice date's year by hand.
    /servicePeriod(?:Start|End)[^;]*invoiceDate[^;]*slice\(\s*0\s*,\s*4\s*\)/,
    /invoiceDate[^;]*slice\(\s*0\s*,\s*4\s*\)[^;]*servicePeriod(?:Start|End)/,
  ],
  sanctioned: ['lib/documents/inbox-extraction/service-period-years.ts'],
}
