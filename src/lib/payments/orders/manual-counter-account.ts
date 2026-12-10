/**
 * The account a manual payment (purpose manual) may be booked against: the
 * one definition, read by the Ny betalning dialog to list the accounts and by
 * prepareManualPaymentOrder to refuse any other. Client-safe.
 *
 * A manual payment settles something the books already hold (a loan, a
 * dividend decided, an expense claim booked as a debt), so its counter
 * account is a balance-sheet account and the debit is booked gross, without
 * VAT. Refused, each because another flow owns it and an automatic booking
 * beside that flow would leave its books out of step:
 *   - the company's own bank accounts: a transfer, not a payment to someone;
 *   - the receivables and payables control accounts: the customer and
 *     supplier ledgers, paid through an invoice;
 *   - the VAT accounts and the VAT settlement account: moms is declared and
 *     paid through the skattekonto;
 *   - the skattekonto and the tax liabilities it clears: a payment to
 *     Skatteverket has its own payment type, and a bank line never clears
 *     those itself (lib/transactions/skattekonto-tax-accounts.ts);
 *   - the årets resultat accounts (2099, 2069): they hold only the year's
 *     result, which the year-end closing books there (ARETS_RESULTAT_ACCOUNTS),
 *     and a payment on one leaves the booked result short of the
 *     resultaträkning, which stops the INK2 file. A decided dividend is paid
 *     from 2898.
 *
 * create_manual_payment_order (migration 20261208210000) checks the
 * balance-sheet class, the chart and the bank accounts again; the rest is
 * held here, since only the service calls it.
 */

import { PINNED_JURISDICTION, resolveAccountRole, type AccountRole } from '@/lib/bookkeeping/account-roles'
import { ARETS_RESULTAT_ACCOUNTS } from '@/lib/company/entity-type'
import { SKATTEKONTO_LEDGER_ACCOUNT_SET, SKATTEKONTO_TAX_ACCOUNTS } from '@/lib/transactions/skattekonto-tax-accounts'
import { isVatBoxAccount } from '@/lib/vat/account-vat-box'

export type ManualCounterAccountProblem = 'not_balance_sheet' | 'not_in_chart' | 'bank_account_ledger' | 'owned_by_another_flow'

/** Assets (1) and equity and liabilities (2). */
const BALANCE_SHEET_CLASSES: ReadonlySet<number> = new Set([1, 2])

const OTHER_FLOW_ROLES: readonly AccountRole[] = ['accounts_receivable', 'accounts_payable', 'rot_rut_receivable', 'vat_settlement']
const OTHER_FLOW_ACCOUNTS: ReadonlySet<string> = new Set([
  ...OTHER_FLOW_ROLES.map((role) => resolveAccountRole(PINNED_JURISDICTION, role)),
  ...SKATTEKONTO_LEDGER_ACCOUNT_SET,
  ...SKATTEKONTO_TAX_ACCOUNTS,
  ...ARETS_RESULTAT_ACCOUNTS,
])

export interface ManualCounterAccountCandidate {
  account_number: string
  account_class: number
  is_active: boolean
}

/**
 * Why `account` cannot carry a manual payment, or null when it can.
 * `account` is the company's chart row (null when the chart has none);
 * `bankLedgers` holds the ledger account of every cash account the company has.
 */
export function manualCounterAccountProblem(
  account: ManualCounterAccountCandidate | null,
  bankLedgers: ReadonlySet<string>,
): ManualCounterAccountProblem | null {
  if (!account || !account.is_active) return 'not_in_chart'
  if (!BALANCE_SHEET_CLASSES.has(Number(account.account_class))) return 'not_balance_sheet'
  if (bankLedgers.has(account.account_number)) return 'bank_account_ledger'
  if (OTHER_FLOW_ACCOUNTS.has(account.account_number) || isVatBoxAccount(account.account_number)) return 'owned_by_another_flow'
  return null
}
