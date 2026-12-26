export default {
  rule: 'recurring-interval-limit',
  says: 'A recurring invoice schedule runs at least every other year: interval_months is 1 to MAX_INTERVAL_MONTHS.',
  home: 'src/lib/invoices/recurring-run-date.ts: MAX_INTERVAL_MONTHS',
  why: 'The dialog, both request schemas and the cron each held the cap as a number of their own; one that lags behind refuses a schedule the others save, and the cron would then throw on it at every run.',
  match: [
    /interval_?[Mm]onths\s*:.*\.max\(\s*\d+/,
    /interval_?[Mm]onths\s*>=?\s*\d{2}/,
  ],
  sanctioned: [],
}
