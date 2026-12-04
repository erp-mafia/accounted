export default {
  rule: 'services-supplied-abroad',
  says: "A customer's services are supplied abroad under ML 6 kap. 58-59 §§ only when the card states it, the customer is a private person and the country is outside the EU as ML 2 kap. 21 § draws it (Monaco and the Isle of Man inside).",
  home: 'src/lib/vat/services-supplied-abroad.ts: servicesSuppliedAbroadApply',
  why: 'The invoice builder, the editor, the recurring run, the order and the forecast each decide the rate: a copy that tests only the flag, or a plain EU member list, would give 0 % to a card whose country moved into the EU or to the Isle of Man, which the act counts as the EU.',
  match: [
    // The flag read next to a hand-made test of the person or the country.
    /\bservices_supplied_abroad\b[^\n]*(?:isEuMemberCountry|isEuVatAreaCountry|isOtherEuCountry|['"]individual['"])/,
    /(?:isEuMemberCountry|isEuVatAreaCountry|isOtherEuCountry|['"]individual['"])[^\n]*\bservices_supplied_abroad\b/,
  ],
  sanctioned: ['lib/vat/services-supplied-abroad.ts'],
}
