export default {
  rule: 'begaran-answers-from',
  says: 'A begäran om utbetalning made on or after 2027-01-01 is Begaran.xsd V1.1 and carries the underentreprenör and bemanningsföretag answers: begaranRequiresAnswers decides it from the day the file is made.',
  home: 'src/lib/invoices/begaran-version.ts: begaranRequiresAnswers',
  why: 'The dialog, the route, the MCP tool and the two file writers must switch on the same day, or a file would ask for answers it cannot carry, or carry a schema the e-tjänst does not take yet.',
  match: [
    // '2027-01-01' spelled out by a door instead of asking the definition.
    /['"`]2027-01-01['"`]/,
  ],
  sanctioned: ['lib/invoices/begaran-version.ts'],
  allowed: {
    'lib/invoices/late-payment-interest.ts': "The first day of a half-year in Riksbanken's referensränta: a row of a rate table, not the day the begäran changes version.",
  },
  scan: ['lib/invoices', 'app/api/rot-rut', 'components/invoices', 'extensions/general/mcp-server'],
}
