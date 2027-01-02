export default {
  rule: 'fiscal-year-of-a-booking',
  says: "A door that books asks fiscalPeriodForBooking for the verifikat's räkenskapsår, its preview fiscalPeriodForPreview and its lock check checkBookingPeriod: a person's booking in the year after the latest one opens that year. findFiscalPeriod only looks a year up.",
  home: 'src/lib/bookkeeping/booking-period.ts: fiscalPeriodForBooking, fiscalPeriodForPreview, checkBookingPeriod',
  why: 'Each door that only looked the year up refused every booking dated after New Year until somebody had created the year by hand; the doors were converted in two rounds (#5259 and the one after New Year 2027).',
  match: [/\bfindFiscalPeriod\(/],
  sanctioned: ['lib/bookkeeping/engine.ts', 'lib/bookkeeping/booking-period.ts'],
  allowed: {
    'lib/bolaget/capital/dividends.ts': 'no booking: reads which equity account holds the result in the year of the decision.',
    'lib/bolaget/capital/postings.ts': "a dividend or capital event waits for the year: a dividend's equity account is read from the books of the decision's year, which a year opened by the booking would change.",
    'lib/bookkeeping/accruals/service.ts': 'the accruals run, which "Bokför förfallna" starts too: a month in a year nobody has opened waits for it. "Lös upp nu" opens the year.',
    'lib/bookkeeping/transaction-entries.ts': 'a bank row: the door that books it opens the year first (ensureFiscalPeriod), and the automatic booking at ingest opens none.',
    'lib/invoices/settle-invoice-payment.ts': 'names the cause once the booking, which opens the year itself, has answered none.',
    'lib/reports/vat-settlement-booking.ts': 'dated on the last day of its VAT period, in the year that holds what it settles. When that day is locked it is dated the first day after the lock, and is still refused if nobody has opened that year.',
    'lib/salary/salary-entries.ts': 'book-run.ts opens the year before it builds the entries.',
    'lib/salary/vacation-liability-reconcile.ts': 'computed from what the year of its date has booked: that read refuses a missing year before the booking is reached.',
    'lib/webshop-orders/service.ts': 'no booking: the suggestion an order that is only read comes with.',
  },
}
