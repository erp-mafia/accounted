export default {
  rule: 'invoice-rate-day',
  says: 'An invoice takes the exchange rate of its delivery date, else its invoice date (a received one always its invoice date); a day up to a week ahead takes the latest known one.',
  home: 'src/lib/invoices/invoice-rate-day.ts: invoiceRateDay',
  why: 'Four places each picked the day and none knew a day ahead, so over a long holiday an invoice dated three days ahead was saved without a rate or refused.',
  match: [/\bdelivery_?[dD]ate\s*(?:\|\||\?\?)\s*[\w.]*(?:invoice_date|invoiceDate)\b/],
  sanctioned: ['lib/invoices/invoice-rate-day.ts'],
}
