import { PINNED_JURISDICTION, resolveAccountRole } from '@/lib/bookkeeping/account-roles'
import { isBalanceSheetAccount } from '@/lib/bookkeeping/result-account-ranges'
import { ARETS_RESULTAT_ACCOUNTS } from '@/lib/company/entity-type'
import { isVatBoxAccount } from '@/lib/vat/account-vat-box'

/**
 * Balance-sheet accounts that are never where a supplier payment's money
 * came from, each kept by another flow: leverantörsskulder (crediting the
 * debt the payment clears leaves it open on an invoice marked paid),
 * kundfordringar (a set-off leaves the customer invoice open in the
 * kundreskontra), the momsredovisningskonto (the credit changes the
 * momsdeklaration, as on the other 26xx momskonton) and årets resultat, 2099
 * and 2069 (the year-end closing books only the year's result there).
 */
const OTHER_FLOW_ACCOUNTS: ReadonlySet<string> = new Set([
  resolveAccountRole(PINNED_JURISDICTION, 'accounts_payable'),
  resolveAccountRole(PINNED_JURISDICTION, 'accounts_receivable'),
  resolveAccountRole(PINNED_JURISDICTION, 'vat_settlement'),
  ...ARETS_RESULTAT_ACCOUNTS,
])

/**
 * The one account a supplier payment credits (mark-paid's payment_account on
 * the dashboard and v1, and the dialog's remembered last-used account): where
 * the money came from, so a balance-sheet account, BAS class 1-2. That is
 * 19xx kassa och bank, 1630 skattekontot, or a debt when someone else paid
 * (2893, 2018, 2820). Never a resultatkonto, classes 3-8: crediting one books
 * the payment as income (3740 Öres- och kronutjämning) or as a negative cost.
 * Never an account another flow keeps (OTHER_FLOW_ACCOUNTS) or a 26xx
 * momskonto either. Anything else is booked through edited rows (`lines`),
 * which name their own accounts. Pure and safe in the browser.
 */
export function isSupplierPaymentAccount(account: string): boolean {
  return isBalanceSheetAccount(account) && !OTHER_FLOW_ACCOUNTS.has(account) && !isVatBoxAccount(account)
}
