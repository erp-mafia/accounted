import type { SupabaseClient } from '@supabase/supabase-js'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { getInvoicesExplainingJournalEntries, type ExplainableJournalEntry } from '@/lib/core/bookkeeping/journal-entry-references'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { chunk } from '@/lib/utils'
import type { SaleDocument } from './classify'
import { withAllItems } from './items'
import type { DatedInvoice } from './rate-days'

/** An invoice or credit note behind a verifikat, as the register holds it. */
export interface SaleInvoice extends DatedInvoice {
  customer_id: string | null
  currency: string | null
  exchange_rate: number | string | null
  items: Array<{ id: string }>
}

/** The invoices behind each verifikat, a storno and a rättelse included. */
export async function saleInvoicesByEntry(
  supabase: SupabaseClient,
  companyId: string,
  entries: readonly ExplainableJournalEntry[],
): Promise<Map<string, SaleInvoice[]>> {
  if (entries.length === 0) return new Map()
  const invoicesOf = await getInvoicesExplainingJournalEntries(supabase, companyId, entries)
  const byId = new Map<string, SaleInvoice>()
  for (const ids of chunk([...new Set([...invoicesOf.values()].flat())], ID_READ_CHUNK)) {
    const invoices = await fetchAllRows<SaleInvoice>(({ from, to }) =>
      supabase.from('invoices').select('id, customer_id, currency, exchange_rate, invoice_date, credited_invoice_id, items:invoice_items(id)')
        .eq('company_id', companyId).in('id', ids)
        .order('id', { ascending: true }).range(from, to),
    )
    for (const invoice of await withAllItems(supabase, 'invoice_items', 'id', invoices)) byId.set(invoice.id, invoice)
  }
  return new Map([...invoicesOf].map(([entryId, ids]) => [entryId, ids.flatMap((id) => byId.get(id) ?? [])]))
}

/**
 * What the invoices behind a verifikat say of its amounts. A credit note and
 * an invoice paid when it was issued are booked without a line in their
 * currency, so the rate is only here. Two invoices with a rate each say none.
 */
export function saleDocument(invoices: readonly SaleInvoice[]): SaleDocument | null {
  const [first] = invoices
  if (!first) return null
  const rows = invoices.reduce((sum, invoice) => sum + invoice.items.length, 0)
  const currency = (first.currency || 'SEK').toUpperCase()
  const alike = invoices.every((invoice) =>
    invoice.currency === first.currency && Number(invoice.exchange_rate) === Number(first.exchange_rate))
  return { currency, exchange_rate: isLedgerCurrency(currency) || !alike ? null : Number(first.exchange_rate) || null, rows }
}
