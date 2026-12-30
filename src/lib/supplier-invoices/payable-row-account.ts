import { isSupplierDebtAccount } from '@/lib/bookkeeping/supplier-debt-lines'

/** The code of a supplier invoice row on a leverantörsskulder account. */
export const PAYABLE_ROW_ACCOUNT_CODE = 'SI_ITEM_ACCOUNT_PAYABLE'

/**
 * The refusal of a supplier invoice row on a leverantörsskulder account
 * (244x), or null. The registration writes the payable itself, so a row there
 * would book the debt against itself. The database refuses such a row as well
 * (supplier_invoice_items_not_payable_account), but only once the invoice is
 * written and with nothing that says which row or why, so every door that
 * takes a row's account asks here first.
 */
export function payableRowAccountRefusal(
  items: ReadonlyArray<{ account_number: string }>,
): { ok: false; code: typeof PAYABLE_ROW_ACCOUNT_CODE; details: { field: string; account_number: string } } | null {
  const index = items.findIndex((item) => isSupplierDebtAccount(item.account_number))
  if (index === -1) return null
  return {
    ok: false,
    code: PAYABLE_ROW_ACCOUNT_CODE,
    details: { field: `items[${index}].account_number`, account_number: items[index].account_number },
  }
}
