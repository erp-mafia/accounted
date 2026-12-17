export default {
  rule: 'fiscal-period-not-found',
  says: 'A fiscal period id the company does not have is the coded refusal PERIOD_NOT_FOUND, and a period read that failed is an error of its own, never "not found".',
  home: 'src/lib/bookkeeping/fiscal-period-row.ts: requireFiscalPeriod (a read), fiscalPeriodOrNull (a read whose caller answers the absence itself), fiscalPeriodNotFound (a period looked up in a list)',
  why: 'The report and bokslut builders threw a plain Error, which most routes answered as a 500: a page still holding the previous company\'s year after a company switch read as a server fault.',
  match: [/new Error\(\s*['"`]Fiscal period not found\b/],
  sanctioned: [],
}
