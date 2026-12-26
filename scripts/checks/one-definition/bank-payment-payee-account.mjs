export default {
  rule: 'bank-payment-payee-account',
  says: 'Whether the bank a payment leaves would refuse the account it goes to (no account at all, more digits than the accounts at its bank have, or a Swedbank clearing number without the fifth digit that bank needs) has one answer, asked when the payment is prepared.',
  home: 'src/lib/payments/swedbank.ts: bankPaymentAccountProblem',
  why: 'The fifth digit was asked for at the signing alone, so a salary was prepared and approved, and the person met the refusal with BankID in hand on payday.',
  // The digit or the length asked for by itself: a door that forgets the rest of the rule, or asks too late.
  match: [/\bswedbankClearingMissesFifthDigit\b/, /\bpayeeAccountTooLong\b/, /\baccountLongerThanBankUses\b/],
  sanctioned: ['lib/payments/swedbank.ts', 'lib/bankgiro/account-number.ts'],
  allowed: {
    'lib/payments/orders/signing.ts': 'asks for both once more at the signing, for payments prepared before the preparation asked and for the payments whose preparation does not.',
  },
}
