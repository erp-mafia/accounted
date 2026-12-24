export default {
  rule: 'avgifter-to-pay',
  says: 'What a company pays in arbetsgivaravgifter for a run is the declared avgift less the FoU-avdrag and regionalt stöd (FK487).',
  home: 'src/lib/salary/avgifter-to-pay.ts: avgifterToPayForRun',
  why: 'The run page and the Lönesammanställning named the avgift before the avdrag as the declared amount, and the cash forecast counted it, while the AGI declared and Skatteverket drew the lower one.',
  match: [/\b(?:totalAmount|total_avgifter)\)?\s*-\s*\(?\s*(?:rd|fou|regional)/i],
  sanctioned: ['lib/salary/avgifter-to-pay.ts'],
}
