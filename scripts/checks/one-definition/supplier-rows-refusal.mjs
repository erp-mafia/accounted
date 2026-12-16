export default {
  rule: 'supplier-rows-refusal',
  says: 'A supplier invoice with no rows is refused before a verifikat generated from its rows is planned, since that verifikat books the purchase from them and would have no amounts: the faktureringsmetoden registration (the Bokför step and every door that books it before a payment) with SI_BOOK_NO_ROWS, the kontantmetoden payment of a never-booked invoice with SI_CASH_NO_ROWS. Rows the person writes for a kontantmetoden payment are not refused.',
  home: 'src/lib/bookkeeping/booking-mode.ts: supplierRowsRefusal, asked by bookSupplierInvoice (registration), planSupplierBankMatch and planSupplierSettlement (kontantmetoden payment)',
  why: 'The Bokför step, its preview and the payment doors planned such a verifikat in full and the engine refused it only at posting, as an unbalanced verifikat with no amounts.',
  match: [
    // The refusal built by hand.
    /[cC]ode: 'SI_(?:CASH|BOOK)_NO_ROWS'/,
  ],
  sanctioned: ['lib/bookkeeping/booking-mode.ts'],
}
