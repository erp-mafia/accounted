export default {
  rule: 'supplier-payment-account',
  says: "The one account a supplier payment credits is a balance-sheet account (BAS class 1-2) that no other flow keeps (not leverantörsskulder, kundfordringar, a momskonto or årets resultat), on the dashboard and v1 mark-paid and as the dialog's remembered default.",
  home: 'src/lib/invoices/supplier-payment-account.ts: isSupplierPaymentAccount',
  why: 'payment_account took any four digits and the dialog kept the last one picked, so a remembered 3740 was offered on every payment and booked it as income.',
  match: [
    // isBalanceSheetAccount(paymentAccount), or its inverse
    // isBasResultAccount(paymentAccount): the rule spelled out at a door.
    /\bis(?:BalanceSheet|BasResult)Account\([^)\n]*payment_?account/i,
    // /^[12]/.test(payment_account), /^[3-8]\d{3}$/.test(...): the same, as a bare regex.
    /\/\^\[(?:12|1-2|3-8|3-9)\][^/\n]*\/\.test\([^)\n]*payment_?account/i,
    // A class test followed by the 2440 exception, the home's own shape.
    /isBalanceSheetAccount\([^)\n]*\)[^\n]*['"]2440['"]/,
  ],
  sanctioned: ['lib/invoices/supplier-payment-account.ts'],
}
