export default {
  rule: 'benefit-on-payday',
  says: 'A standing förmån is in the pay of every payday up to its last day, and a bilförmån in the whole calendar month it ends in unless another car of the employee goes on longer.',
  home: 'src/lib/salary/benefits.ts: benefitsOnPayday',
  why: 'IL 61 kap. 9 §: a car is lowered only for a whole calendar month without it, and the calculation compared its last day with the payday, so a car handed back before payday went untaxed for the month.',
  match: [
    // The register read up to the payday itself.
    /valid_to\.gte\.\$\{[^}]*payment_?[dD]ate\}/,
    // A benefit's last day held against a date by hand.
    /\bb(?:enefit\w*)?\??\.valid_to\b\)?\s*[<>]=?/i,
    /[<>]=?\s*\bb(?:enefit\w*)?\??\.valid_to\b/i,
  ],
  sanctioned: ['lib/salary/benefits.ts'],
}
