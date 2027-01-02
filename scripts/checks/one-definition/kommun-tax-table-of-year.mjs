export default {
  rule: 'kommun-tax-table-of-year',
  says: "Which skattetabell a kommun's tax rate gives is asked for one year at a time and read once per year and process.",
  home: 'src/lib/salary/kommun-tables.ts: kommunTableNumbers, normalizeKommunName',
  why: 'The employee import kept a map of its own, and the payroll run had none, so a table number picked in one year was withheld by in the next without a word when the kommun had got another table.',
  match: [/\bfetchKommunTaxRates\(/],
  sanctioned: ['lib/salary/tax-tables.ts', 'lib/salary/kommun-tables.ts'],
  allowed: {
    'app/api/salary/tax-tables/kommuner/route.ts': 'The list the kommun picker shows: the names as Skatteverket writes them, with the rate beside the table.',
  },
}
