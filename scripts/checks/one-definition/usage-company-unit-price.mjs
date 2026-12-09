export default {
  rule: 'usage-company-unit-price',
  says: 'What a company pays per unit of a usage kind above the included amount is the kind\'s price for that company: a Peppol send costs 1 kr where the company\'s Peppol is part of its plan and 2 kr where it is the add-on.',
  home: 'src/lib/usage/kinds.ts: unitPriceOreFor',
  why: 'The gate, the request mail, the usage tab and the monthly close each read the registry price, so a price that depends on the company would be quoted, opened and billed at different prices behind different doors.',
  match: [
    /USAGE_PRICES\[[^\]]+\]\.unitPriceOre/,
    /\bprice\.unitPriceOre\b/,
  ],
  sanctioned: ['lib/usage/kinds.ts', 'lib/usage/peppol-addon.ts'],
  allowed: {},
  scan: ['lib/usage'],
}
