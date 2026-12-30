/**
 * A supplier invoice's rows as the lines they book in the end, for a check
 * that reads lines (PERSONBIL_VAT_ABOVE_HALF, lib/bookkeeping/voucher-plausibility.ts)
 * where the verifikat cannot be asked: its cost is periodiserad, or there is
 * none before the payment under kontantmetoden. Read by the v1 registration
 * and by the move of a row to another account (./item-account.ts). Pure.
 */
import { PINNED_JURISDICTION, resolveAccountRole } from '@/lib/bookkeeping/account-roles'
import { isKronorCurrency, sekOfForeign } from '@/lib/bookkeeping/currency-utils'
import type { PlausibilityLine } from '@/lib/bookkeeping/voucher-plausibility'

/** What the rows book in the end, in kronor: each cost and its ingående moms. None under reverse charge or another country's registration. */
export function rowsAsLines(
  invoice: { currency?: string | null; exchange_rate?: number | null; reverse_charge?: boolean | null; vat_registration_id?: string | null },
  items: ReadonlyArray<{ account_number: string; line_total: number; vat_amount: number }>,
): PlausibilityLine[] {
  const rate = isKronorCurrency(invoice.currency) ? 1 : Number(invoice.exchange_rate) || 0
  if (invoice.reverse_charge || invoice.vat_registration_id || rate <= 0) return []
  const inputVatAccount = resolveAccountRole(PINNED_JURISDICTION, 'input_vat')
  return items.flatMap((item) => [
    { account_number: item.account_number, debit_amount: sekOfForeign(Number(item.line_total) || 0, rate), credit_amount: 0 },
    { account_number: inputVatAccount, debit_amount: sekOfForeign(Number(item.vat_amount) || 0, rate), credit_amount: 0 },
  ])
}
