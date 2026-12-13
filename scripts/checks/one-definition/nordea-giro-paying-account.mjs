export default {
  rule: 'nordea-giro-paying-account',
  says: "Which of a company's accounts at Nordea a bankgiro or plusgiro number can be paid from through the bank API (its PlusGiro account, never the ordinary one) is told in one module, from the bank code of the IBAN.",
  home: 'src/lib/payments/nordea-giro.ts: needsPlusgiroAccount, nordeaPlusgiroAccount',
  why: 'Nothing asked it before the signing, so a payment was made from the ordinary account, approved, and refused by the bank; the app kept only a code that did not say why.',
  match: [
    // The account's kind read by hand from its IBAN's bank code: 300 ordinary, 950 PlusGiro.
    /\.slice\(\s*4\s*,\s*7\s*\)\s*[!=]==?\s*['"`](?:300|950)['"`]/,
    /\/\^SE\\d\{2\}(?:300|950)/,
    // The two bank codes named a second time.
    /\b(?:ORDINARY|PLUSGIRO)_BANK_CODE\s*=/,
  ],
  sanctioned: ['lib/payments/nordea-giro.ts'],
}
