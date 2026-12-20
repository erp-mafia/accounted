import type { SupabaseClient } from '@supabase/supabase-js'
import type { InvoiceDocumentType, SalesOrder, SalesOrderItem } from '@/types'
import { maskEmbeddedCustomer } from '@/lib/customers/protect-personal-number'
import { deliveryProgress, invoicingProgress, withInvoicedQuantities } from './progress'
import { fail, failDb, type ServiceResult } from './result'

/**
 * Invoiced quantity per order line for a set of orders, from the
 * SECURITY INVOKER RPC (RLS applies). Returns an empty map for no ids.
 */
export async function fetchInvoicedQuantities(
  supabase: SupabaseClient,
  orderIds: string[],
): Promise<{ ok: true; byItem: Map<string, number> } | { ok: false; dbError: unknown }> {
  if (orderIds.length === 0) return { ok: true, byItem: new Map() }
  const { data, error } = await supabase.rpc('sales_order_invoiced_quantities', {
    p_order_ids: orderIds,
  })
  if (error) return { ok: false, dbError: error }
  const byItem = new Map<string, number>()
  for (const row of (data ?? []) as Array<{ sales_order_item_id: string; invoiced_qty: number | string }>) {
    byItem.set(row.sales_order_item_id, Number(row.invoiced_qty))
  }
  return { ok: true, byItem }
}

/**
 * One order with its customer (masked), its lines in sort order, the
 * derived invoiced/remaining quantities and both progress axes.
 */
export async function loadSalesOrder(
  supabase: SupabaseClient,
  companyId: string,
  orderId: string,
): Promise<ServiceResult<{ order: SalesOrder }>> {
  const { data, error } = await supabase
    .from('sales_orders')
    // source_vat: what the document the order was made of states about its VAT (vat-statement.ts).
    .select('*, customer:customers(*), items:sales_order_items!sales_order_items_sales_order_id_fkey(*), source_vat:invoices!sales_orders_source_invoice_id_fkey(customer_id, vat_treatment_override, delivery_country)')
    .eq('id', orderId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) return failDb(error)
  if (!data) return fail('SALES_ORDER_NOT_FOUND')

  const invoiced = await fetchInvoicedQuantities(supabase, [orderId])
  if (!invoiced.ok) return failDb(invoiced.dbError)

  return { ok: true, order: decorate(maskEmbeddedCustomer(data as SalesOrder), invoiced.byItem) }
}

/** The proforma or offert an order was created from: what its "Skapad från" row names. */
export interface SalesOrderSourceDocument {
  document_type: InvoiceDocumentType
  invoice_number: string | null
}

/**
 * The order's source document, read in the company like the order itself.
 * The order page asked GET /api/invoices/{id} for it, which the invoice
 * route never answered (405), so the row never showed; the order's GET now
 * carries it. Null when the order has none or the document is gone; a read
 * error is returned for the caller to log, never to fail the order.
 */
export async function loadSalesOrderSourceDocument(
  supabase: SupabaseClient,
  companyId: string,
  sourceInvoiceId: string | null,
): Promise<{ document: SalesOrderSourceDocument | null; error: unknown }> {
  if (!sourceInvoiceId) return { document: null, error: null }
  const { data, error } = await supabase
    .from('invoices')
    .select('document_type, invoice_number')
    .eq('id', sourceInvoiceId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) return { document: null, error }
  const row = data as { document_type?: InvoiceDocumentType | null; invoice_number?: string | null } | null
  return {
    document: row?.document_type ? { document_type: row.document_type, invoice_number: row.invoice_number ?? null } : null,
    error: null,
  }
}

export function decorate(order: SalesOrder, invoiced: Map<string, number>): SalesOrder {
  const items = withInvoicedQuantities(
    [...((order.items ?? []) as SalesOrderItem[])].sort((a, b) => a.sort_order - b.sort_order),
    invoiced,
  )
  return {
    ...order,
    items,
    delivery_progress: deliveryProgress(items),
    invoicing_progress: invoicingProgress(items),
  }
}
