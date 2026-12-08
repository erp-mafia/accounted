export default {
  rule: 'stated-period-accrual',
  says: 'An invoice that states a service period of two or more calendar months and is, its rows together, at or above the accrual limit of its fiscal year gets its periodisering suggested on each positive row but its öresavrundning, never under reverse charge or kontantmetoden, by one rule on every door: the supplier invoice editor, the Inkorg one click and the agent doors.',
  home: 'src/lib/bookkeeping/accruals/stated-period.ts: statedServicePeriod, statedPeriodAccrual',
  why: 'The rule lived inside the editor\'s prefill only, so one click booked such an invoice in one month and an agent registered it without the periodisering a person would have been offered.',
  match: [
    /countCalendarMonths\([^)]*\)\s*>=\s*2/,
    // A stated period put on a line by hand; a call of the home reads it.
    /^(?!.*statedServicePeriod\().*servicePeriod(?:Start|End).*accrual/,
    /^(?!.*statedServicePeriod\().*accrual.*servicePeriod(?:Start|End)/,
  ],
  sanctioned: ['lib/bookkeeping/accruals/stated-period.ts'],
}
