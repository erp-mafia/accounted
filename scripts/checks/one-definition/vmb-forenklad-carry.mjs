export default {
  rule: 'vmb-forenklad-carry',
  says: "Under förenklad vinstmarginalbeskattning a period's VMB purchases above its sales are added to the next period's purchases, per momssats, and rolled on until a margin uses them (ML 20 kap. 15 §), only for a company whose own answer company_settings.vat_vmb_forenklad is true, read by one reader; not answered or no keeps a negative margin at 0 in ruta 07 with the amount shown and carried nowhere.",
  home: 'src/lib/reports/vat-vmb-forenklad.ts: carryVmbForward, declareForenkladVmb (the momssats groups: src/lib/reports/vat-revenue-accounts.ts: vmbMarginGroups; the read: src/lib/company/vat-vmb-forenklad.ts: readVmbForenklad; the periods: src/lib/reports/vat-declaration.ts: vmbForenkladOfPeriod)',
  why: 'Every door files ruta 07 from the one declaration (the API, the eSKD file, the manual record, the PDF): a second reading of the answer or of the carry would let one door take the excess off and another not, or carry it across momssatser, which 15 § does not allow.',
  match: [
    // The answer counted by hand.
    /vat_vmb_forenklad\s*(?:===|!==|==|!=)\s*(?:true|false)\b/,
    // An answer assumed.
    /vat_vmb_forenklad\s*\?\?\s*(?:true|false)\b/,
  ],
  sanctioned: ['lib/reports/vat-vmb-forenklad.ts', 'lib/company/vat-vmb-forenklad.ts'],
}
