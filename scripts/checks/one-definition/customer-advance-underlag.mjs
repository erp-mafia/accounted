export default {
  rule: 'customer-advance-underlag',
  says: 'An advance from a customer (förskott, BAS 242x) booked with its moms is in ruta 05 at its price without moms in the period of that moms, and the delivery takes it back off the sales account: every reader of the verifikat behind the rutor follows the 242x accounts from the start of the books, and a sale without moms leaves ruta 05 only as far as an advance with moms put its price there.',
  home: 'src/lib/reports/vat-declaration.ts: followCustomerAdvances, fetchCustomerAdvanceHistory, fetchCustomerAdvancesOfPeriod',
  why: 'Ruta 05 read class 3 accounts alone, so the payment was declared with moms and no underlag, and the delivery with underlag and no moms.',
  match: [
    // `242${i}` or startsWith('242'): a second reader of the accounts an advance waits on.
    /`242\$\{/,
    /startsWith\(\s*['"]242['"]\s*\)/,
  ],
  sanctioned: ['lib/reports/vat-declaration.ts'],
}
