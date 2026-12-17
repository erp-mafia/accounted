export default {
  rule: 'skattekonto-debt-standing',
  says: 'A skattekonto below zero is money to pay in once it has stood so for three banking days on a fresh saldo, less the payments on their way.',
  home: 'src/lib/payments/orders/skattekonto-debt.ts: skattekontoDebtWindow, standingSkattekontoDebt; asked for by listSkattekontoPaymentDue (src/lib/worklist/categories.ts)',
  why: 'Hem and the skattekonto page each worked out what to pay in from the upcoming charges alone, so the reminder left both the day an unpaid charge was drawn.',
  match: [
    // A saldo below zero judged by hand.
    /saldoSkatteverket\s*<=?\s*-?\d/,
  ],
  sanctioned: ['lib/payments/orders/skattekonto-debt.ts'],
  allowed: {
    'app/(dashboard)/skattekonto/page.tsx': 'the colour of the saldo itself; what to pay in is the server\'s payment_due.',
    'extensions/general/skatteverket/lib/agi-tax-settlement.ts': 'whether a drawn payroll tax counts as paid, which no saldo below zero may say.',
  },
}
