import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows, PAGE_SIZE } from '@/lib/supabase/fetch-all'

const INVOICE_COLUMN = { invoice_items: 'invoice_id', supplier_invoice_items: 'supplier_invoice_id' } as const

/**
 * The invoices, each with every row. A list of rows read inside its invoice
 * stops at PAGE_SIZE and says nothing of the rest, so a full one is read again
 * page by page, as withAllLines does for a verifikat. `columns` are the
 * list's own.
 */
export async function withAllItems<Item, Invoice extends { id: string; items: Item[] }>(
  supabase: SupabaseClient,
  table: keyof typeof INVOICE_COLUMN,
  columns: string,
  invoices: readonly Invoice[],
): Promise<Invoice[]> {
  return Promise.all(invoices.map(async (invoice) => {
    if (invoice.items.length < PAGE_SIZE) return invoice
    const items = await fetchAllRows<Item>(({ from, to }) =>
      supabase.from(table).select(columns).eq(INVOICE_COLUMN[table], invoice.id)
        .order('id', { ascending: true }).range(from, to).returns<Item[]>())
    return { ...invoice, items }
  }))
}
