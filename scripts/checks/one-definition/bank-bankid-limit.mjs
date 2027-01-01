export default {
  rule: 'bank-bankid-limit',
  says: 'How much a bank takes with a BankID in our screen, and whether the payments of a signing are more, has one answer: passedBankIdLimit.',
  home: 'src/lib/payments/orders/bankid-limit.ts: passedBankIdLimit',
  why: "The bank stops the BankID of a larger signing without a word of why, so the server plans it on the bank's own page and the screen says the limit: a second number would send the person one way and explain another.",
  match: [
    // SEB's limit, written out again.
    /\b3_?000_?000\b/,
  ],
  sanctioned: ['lib/payments/orders/bankid-limit.ts'],
  scan: ['lib/payments', 'components/payments', 'app/api/payments', 'app/api/betala'],
}
