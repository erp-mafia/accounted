export default {
  rule: 'salary-looks-paid',
  says: 'Whether a salary that waits to be signed looks paid already (a bank row of its amount around payday, its run marked paid, a payment file made) has one answer, said at every door that signs it.',
  home: 'src/lib/payments/orders/salary-looks-paid.ts: salariesLookingPaid',
  why: 'A salary payment has no invoice that ends it, so one left unsigned after the salary went out another way stood ready to pay the employee again: asked for on Hem, and signed without a word.',
  // The days a payout may sit from its payday: what every reading of "has this salary left" starts from.
  match: [/\bSALARY_PAYOUT_WINDOW_DAYS\b/],
  sanctioned: [
    'lib/payments/orders/salary-looks-paid.ts',
    // The window's home.
    'lib/dates/debit-window.ts',
    // The same days read from the other side: which run an open bank row pays out.
    'lib/transactions/salary-run-payouts.ts',
  ],
  allowed: {
    'lib/worklist/paid-twice.ts': 'counts the salaries a bank row can be the debit of, to tell whether a payment left twice; it says of no salary that it has left.',
    'lib/salary/net-pay-booked-from-bank.ts': 'asks the ledger, not the bank: whether a verifikat already books the net pay of a run about to be booked.',
    'lib/operations/affar-context-load.ts': 'reads the open rows of one amount that salary-run-payouts.ts weighs one row against; what they pay is decided there.',
    'lib/payments/orders/failed-payments.ts': 'asks how long a salary whose payment stopped is listed: until no bank row can be read as its pay. Whether it has left is asked of salary-looks-paid.ts.',
  },
}
