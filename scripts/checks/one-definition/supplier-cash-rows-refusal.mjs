export default {
  rule: 'supplier-cash-rows-refusal',
  says: 'Under kontantmetoden a never-booked supplier invoice with no rows is refused with SI_CASH_NO_ROWS before its generated payment verifikat is planned: that verifikat books the purchase from the rows, so it would have no amounts. Rows the person writes for the payment are not refused.',
  home: 'src/lib/bookkeeping/booking-mode.ts: supplierCashRowsRefusal, asked by planSupplierBankMatch and planSupplierSettlement',
  why: 'The bank match and mark-paid doors planned such a payment in full and the engine refused it only at posting, as an unbalanced verifikat with no amounts.',
  match: [
    // The refusal built by hand.
    /[cC]ode: 'SI_CASH_NO_ROWS'/,
  ],
  sanctioned: ['lib/bookkeeping/booking-mode.ts'],
}
