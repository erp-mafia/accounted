/**
 * What the salary payment panel asks for in place when the payment file
 * would be refused for lacking company bank details
 * (SALARY_RUN_PAYMENT_FILE_MISSING_BANK_DETAILS), and where each answer is
 * saved. The refusal itself stays: these only read what it already says.
 *
 *   - The paying account's IBAN or BIC (the payment-account view's
 *     `missing`, the resolution the file runs, lib/payments/paying-account.ts)
 *     is saved on that cash account, the same write as the account's form
 *     under Inställningar → Fakturor (PATCH /api/cash-accounts/[id]). Nothing
 *     is prefilled: the resolution already reads every source the account
 *     has (the IBAN its bank connection reports, the one entered, the saved
 *     or connection BIC, the BIC looked up from the IBAN, clearing number or
 *     bank name), so when it refuses there is nothing left to offer.
 *     A ledger account no cash account answers for has no row to save on:
 *     the account is added in settings, which the refusal's link leads to.
 *   - Swedbank's and Nordea's file ids (details.fields of the refusal,
 *     lib/payments/initiating-party.ts) are company settings
 *     (PUT /api/settings), as under Inställningar → Kopplingar → Betalningar via banken.
 *
 * Type imports only: the browser reads this file.
 */

import type { BankFileIdField } from '@/lib/payments/initiating-party'
import type { PayingAccountMissing, PayingAccountSummary } from '@/lib/payments/paying-account'

export type PaymentFileFix =
  | { target: 'cash_account'; cashAccountId: string; fields: PayingAccountMissing[] }
  | { target: 'settings'; fields: BankFileIdField[] }

/** The bank file id columns, in the order they are asked for. */
const BANK_FILE_ID_FIELDS: readonly BankFileIdField[] = [
  'swedbank_signer_id',
  'swedbank_corporate_pay_id',
  'nordea_signer_id',
  'nordea_agreement_id',
]

/** details.problem of a refusal for missing bank file ids (salaryPaymentFileRefusal lower-cases the builder code). */
const BANK_FILE_ID_PROBLEMS: readonly string[] = ['swedbank_ids_missing', 'nordea_signer_id_missing', 'nordea_agreement_id_missing']

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

/**
 * The IBAN or BIC the paying account lacks, as a fix on that account; null
 * when it lacks nothing, is not known yet, or no cash account answers for it.
 */
export function payingAccountFix(
  view: { missing: PayingAccountMissing | null; account: Pick<PayingAccountSummary, 'cash_account_id'> } | null | undefined,
): PaymentFileFix | null {
  if (!view?.missing || !view.account.cash_account_id) return null
  return { target: 'cash_account', cashAccountId: view.account.cash_account_id, fields: [view.missing] }
}

/**
 * The bank file ids a refused payment file or bank list names (the
 * envelope's error: code, details.problem, details.fields), as a fix in
 * settings; null for any other refusal.
 */
export function bankFileIdsFix(error: unknown): PaymentFileFix | null {
  const e = asRecord(error)
  if (!e || e.code !== 'SALARY_RUN_PAYMENT_FILE_MISSING_BANK_DETAILS') return null
  const details = asRecord(e.details)
  if (!details || typeof details.problem !== 'string' || !BANK_FILE_ID_PROBLEMS.includes(details.problem)) return null
  const named = Array.isArray(details.fields) ? (details.fields as unknown[]) : []
  const fields = BANK_FILE_ID_FIELDS.filter((field) => named.includes(field))
  return fields.length > 0 ? { target: 'settings', fields } : null
}
