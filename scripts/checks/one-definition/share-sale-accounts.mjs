export default {
  rule: 'share-sale-accounts',
  says: 'A booked result on BAS 802x, 812x, 822x or 835x is the result of a sale of andelar or värdepapper: INK2S 4.7 asks the company what each such verifikat sold, and nothing else decides it.',
  home: 'src/lib/reports/ink2/share-sale-answers.ts: isShareSaleAccount',
  why: 'Sales of shares were not modelled (Skatteverket audit 2026-12-09, INK2-06): a tax-free vinst on näringsbetingade aktier flowed into 4.15 and was taxed, and a förlust that may not be deducted was deducted; a second list of the accounts leaves a sale out of the question.',
  match: [
    // The kontogrupper tested by hand: startsWith('822').
    /startsWith\(\s*['"`]8(?:02|12|22|35)['"`]/,
    // Or written as an alternation in a regex: 802|812.
    /8(?:02|12|22|35)\|8(?:02|12|22|35)/,
  ],
  sanctioned: ['lib/reports/ink2/share-sale-answers.ts'],
}
