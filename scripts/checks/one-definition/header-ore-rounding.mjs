export default {
  rule: 'header-ore-rounding',
  says: 'A stated total is its rows\' total rounded to whole kronor when getDisplayTotal, asked to round the rows, gives that total (isWholeKronaRoundingOf); on a customer document the gap is öresavrundning, for 3740, only when the header\'s moms is the rows\' moms too (headerOreRounding).',
  home: 'src/lib/bookkeeping/invoice-rounding.ts: headerOreRounding',
  why: 'The kontantmetod payment wrote the rule out for itself, so an invoice imported at its rounded total could be paid under kontantmetoden but not issued under faktureringsmetoden, and its kreditfaktura took the rows\' total off 1510 where the header\'s had been booked.',
  match: [
    // getDisplayTotal({ total: rowsTotal, currency, ore_rounding: true }, null): a figure rounded to test another against.
    /getDisplayTotal\(\s*\{[^}]*\bore_rounding:\s*true\b/,
    // rounded.displayed === statedTotal
    /\.displayed\s*[!=]==?/,
  ],
  sanctioned: ['lib/bookkeeping/invoice-rounding.ts'],
}
