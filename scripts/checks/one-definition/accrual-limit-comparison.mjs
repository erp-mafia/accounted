export default {
  rule: 'accrual-limit-comparison',
  says: 'Whether an invoice may be left out of periodisering is one comparison: its amount in kronor below the accrual limit (K2 2.4, K1), never without a limit (K3) and never for kronor that are not known. The amount is the invoice\'s, all its rows together, never a row\'s.',
  home: 'src/lib/bookkeeping/accruals/stated-period.ts: belowAccrualLimit, invoiceAmountOfRows',
  why: 'Year-end held the invoice against the limit while the suggestion at registration held each row against it, so an invoice of rows each below the limit got no periodisering suggested when it was registered and one at closing.',
  match: [
    // An amount held against the limit by hand, either way round.
    /(?:<|>=)\s*\(?\s*(?:[\w$]+\.)*(?:limitSek|thresholdSek)\b/,
    /\b(?:limitSek|thresholdSek)\s*(?:>|<=)\s*[\w(]/,
  ],
  sanctioned: ['lib/bookkeeping/accruals/stated-period.ts'],
  // Where an accrual limit is read; a limitSek elsewhere (an attest limit, a booking review limit) is another rule.
  scan: [
    'components/bookkeeping',
    'components/invoices',
    'components/supplier-invoices',
    'extensions/general/mcp-server',
    'lib/bokslut',
    'lib/bookkeeping/accruals',
    'lib/invoices',
    'lib/operations',
    'lib/supplier-invoices',
  ],
}
