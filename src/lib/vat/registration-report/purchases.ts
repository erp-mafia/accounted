import type { SupabaseClient } from '@supabase/supabase-js'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import type { AccountLinesEntry } from '@/lib/bookkeeping/entry-lines'
import { splitGrossVat, statedVatFitsRate } from '@/lib/bookkeeping/gross-split'
import type { RegistrationPurchase } from '@/lib/bookkeeping/registration-purchases'
import { reverseChargeDeductionShareOf } from '@/lib/bookkeeping/supplier-invoice-registration-lines'
import { getSupplierInvoicesExplainingJournalEntries } from '@/lib/core/bookkeeping/journal-entry-references'
import { sumOre } from '@/lib/money'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { chunk } from '@/lib/utils'
import { isFixedAssetAccount } from '@/lib/vat/vat-registration-rules'
import type { PurchaseDocument } from './classify'
import { withAllItems } from './items'
import type { DatedInvoice } from './rate-days'

/** A supplier invoice or credit note behind a verifikat, as the register holds it. */
export interface PurchaseInvoice extends DatedInvoice {
  is_credit_note: boolean | null
  currency: string | null
  exchange_rate: number | string | null
  total: number | string | null
  registration_purchase: RegistrationPurchase
  items: Array<{
    account_number: string | null
    line_total: number | string | null
    vat_rate: number | string | null
    vat_amount: number | string | null
    reverse_charge_rate: number | string | null
    reverse_charge_deduction_share: number | null
  }>
}

const ITEM_COLUMNS = 'account_number, line_total, vat_rate, vat_amount, reverse_charge_rate, reverse_charge_deduction_share'

/**
 * What the supplier charged for a row. The VAT the company does not deduct is
 * booked as its cost and stands in the row's amount
 * (lib/supplier-invoices/limited-deduction.ts).
 */
function chargedNet(amount: number, vat: number, rate: number): number {
  const partlyDeducted = vat !== 0 && Math.abs(vat) < Math.abs(amount * rate) && !statedVatFitsRate(vat, amount, rate)
  return partlyDeducted ? splitGrossVat(amount + vat, rate).net : amount
}

/** What the supplier invoices behind one verifikat say of its amounts; null when they do not agree. */
export function purchaseDocument(invoices: readonly PurchaseInvoice[]): PurchaseDocument | null {
  const [first] = invoices
  if (!first) return null
  // Two invoices on one verifikat are one purchase only when they are of one kind and currency.
  const alike = invoices.every((invoice) =>
    invoice.registration_purchase === first.registration_purchase
    && invoice.is_credit_note === first.is_credit_note
    && invoice.currency === first.currency
    && Number(invoice.exchange_rate) === Number(first.exchange_rate))
  if (!alike) return null
  const currency = (first.currency || 'SEK').toUpperCase()
  return {
    purchase: first.registration_purchase,
    is_credit_note: first.is_credit_note === true,
    currency,
    exchange_rate: isLedgerCurrency(currency) ? null : Number(first.exchange_rate) || null,
    total: sumOre(invoices.map((invoice) => Number(invoice.total) || 0)),
    rows: invoices.flatMap((invoice) => invoice.items).map((item) => ({
      net: chargedNet(Number(item.line_total) || 0, Number(item.vat_amount) || 0, Number(item.vat_rate) || 0),
      vat: Number(item.vat_amount) || 0,
      // The rows hold fractions, a registration percent: 0.055 is 5.5.
      rate: Number(((Number(item.reverse_charge_rate) || Number(item.vat_rate) || 0) * 100).toPrecision(6)) || null,
      deduction_share: reverseChargeDeductionShareOf(item),
      fixed_asset: isFixedAssetAccount(item.account_number ?? ''),
    })),
  }
}

/** The supplier invoices behind each verifikat that were made under this registration. */
export async function purchaseInvoicesByEntry(
  supabase: SupabaseClient,
  companyId: string,
  registrationId: string,
  entries: readonly AccountLinesEntry[],
): Promise<Map<string, PurchaseInvoice[]>> {
  const invoicesOf = await getSupplierInvoicesExplainingJournalEntries(supabase, companyId, entries)
  const byId = new Map<string, PurchaseInvoice>()
  for (const ids of chunk([...new Set([...invoicesOf.values()].flat())], ID_READ_CHUNK)) {
    const invoices = await fetchAllRows<PurchaseInvoice>(({ from, to }) =>
      supabase
        .from('supplier_invoices')
        .select(`id, is_credit_note, currency, exchange_rate, total, registration_purchase, invoice_date, delivery_date, credited_invoice_id, items:supplier_invoice_items(${ITEM_COLUMNS})`)
        .eq('company_id', companyId)
        .eq('vat_registration_id', registrationId)
        .in('id', ids)
        .order('id', { ascending: true })
        .range(from, to),
    )
    for (const invoice of await withAllItems(supabase, 'supplier_invoice_items', ITEM_COLUMNS, invoices)) byId.set(invoice.id, invoice)
  }
  return new Map([...invoicesOf].map(([entryId, ids]) => [entryId, ids.flatMap((id) => byId.get(id) ?? [])]))
}
