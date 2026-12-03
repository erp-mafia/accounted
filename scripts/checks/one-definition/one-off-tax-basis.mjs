export default {
  rule: 'one-off-tax-basis',
  says: 'A payslip\'s taxable income splits into the part the monthly table taxes and the engångsbelopp per percentage, and deductions the regular part cannot absorb come off the engångsbelopp, never left out of the tax base.',
  home: 'src/lib/salary/one-off-tax.ts: splitTaxableIncome',
  why: 'The engine subtracted the engångsbelopp from the taxable income and floored the rest at zero, so a bruttolöneavdrag larger than the other pay vanished and engångsskatt was taken on more than the taxable income.',
  match: [/[Tt]axable\w*\s*-\s*oneOff/, /oneOff\w*\s*-\s*[Tt]axable/],
  sanctioned: ['lib/salary/one-off-tax.ts'],
}
