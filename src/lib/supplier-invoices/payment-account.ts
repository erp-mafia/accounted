import { PINNED_JURISDICTION, resolveAccountRole } from '@/lib/bookkeeping/account-roles'
import { isBalanceSheetAccount } from '@/lib/bookkeeping/result-account-ranges'

/**
 * The one account a supplier payment credits (mark-paid's payment_account on
 * the dashboard and v1, and the dialog's remembered last-used account): where
 * the money came from, so a balance-sheet account, BAS class 1-2. That is
 * 19xx kassa och bank, 1630 skattekontot, or a debt when someone else paid
 * (2893, 2018, 2820). Never a resultatkonto, classes 3-8: crediting one books
 * the payment as income (3740 Öres- och kronutjämning) or as a negative cost.
 * Never the leverantörsskulder account either: crediting the debt the payment
 * clears leaves it open on an invoice marked paid. Anything else is booked
 * through edited rows (`lines`), which name their own accounts. Pure and safe
 * in the browser.
 */
export function isSupplierPaymentAccount(account: string): boolean {
  return isBalanceSheetAccount(account) && account !== resolveAccountRole(PINNED_JURISDICTION, 'accounts_payable')
}
