export default {
  rule: 'accrual-line-eligibility',
  says: 'Which invoice lines can carry a periodisering (not a text line, not a skattereduktion line, only a positive net) has one answer for the API item schemas and the editors.',
  home: 'src/lib/bookkeeping/accruals/line-eligibility.ts: invoiceLineAccrualRefusals, supplierLineAccrualRefusals',
  why: 'The rule lived only inside the two item schemas, so an editor copying one line\'s periodisering to the others could not tell which lines the API would refuse.',
  match: [
    /['"](?:Textrader|ROT\/RUT-rader|Rader med grön teknik) kan inte periodiseras['"]/,
    /['"]Endast rader med positivt belopp kan periodiseras['"]/,
  ],
  sanctioned: ['lib/bookkeeping/accruals/line-eligibility.ts'],
}
