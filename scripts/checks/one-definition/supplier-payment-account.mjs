export default {
  rule: 'supplier-payment-account',
  says: "The one account a supplier payment credits is a balance-sheet account (BAS class 1-2), on the dashboard and v1 mark-paid and as the dialog's remembered default.",
  home: 'src/lib/invoices/supplier-payment-account.ts: isSupplierPaymentAccount',
  why: 'payment_account took any four digits and the dialog kept the last one picked, so a remembered 3740 was offered on every payment and booked it as income.',
  match: [
    // isBalanceSheetAccount(paymentAccount): the rule spelled out at a door.
    /\bisBalanceSheetAccount\([^)\n]*payment_?account/i,
    // /^[12]/.test(payment_account): the same, as a bare regex.
    /\/\^\[12\]\/\.test\([^)\n]*payment_?account/i,
  ],
  sanctioned: ['lib/invoices/supplier-payment-account.ts'],
}
