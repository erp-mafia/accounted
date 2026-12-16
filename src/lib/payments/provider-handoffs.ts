/**
 * Which supplier invoices a payment provider holds to be paid there
 * (supplier_invoice_provider_handoffs), as every other payment channel asks
 * it: an invoice with an open hand-over is in no payment file, no bank
 * payment and no set-off, and it is not waiting to be paid. The database
 * refuses a file line and a bank payment for one as well
 * (refuse_payment_for_handed_over_invoice); reading it here turns that into a
 * named reason instead of a failed create.
 *
 * Handing an invoice over and taking it back is the payment feed
 * connection's own business: lib/webshop-orders/payment-feeds/handoffs.ts.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { chunk } from '@/lib/utils'

/** The statuses in which the provider may still pay the invoice: the database's own list. */
export const OPEN_PROVIDER_HANDOFF_STATUSES = ['sending', 'sent', 'ending'] as const

/** What PAYMENT_FEED_ACCEPTS of the Connect contract calls a provider that takes supplier invoices. */
export const ACCEPTS_SUPPLIER_INVOICES = 'supplier_invoices'

/**
 * The table is not in this database yet (42P01, or PostgREST's PGRST205):
 * code that runs before migration 20261216190000. Nothing can have been handed
 * over then, so it reads as none, and paying goes on as before.
 */
const MISSING_TABLE_CODES: ReadonlySet<string> = new Set(['42P01', 'PGRST205'])

export interface OpenProviderHandoff {
  id: string
  supplier_invoice_id: string
  connection_id: string
  provider_name: string
  status: (typeof OPEN_PROVIDER_HANDOFF_STATUSES)[number]
  /** Why the provider last did not let it be taken back; null otherwise. */
  refusal: string | null
  created_at: string
}

/**
 * The open hand-over of each of these invoices, by invoice id. Throws on a
 * failed read: "nothing holds it" read from an error would let the invoice be
 * paid a second time.
 */
export async function loadOpenProviderHandoffs(
  supabase: SupabaseClient,
  companyIds: string | readonly string[],
  invoiceIds: readonly string[],
): Promise<Map<string, OpenProviderHandoff>> {
  const companies = typeof companyIds === 'string' ? [companyIds] : [...companyIds]
  const out = new Map<string, OpenProviderHandoff>()
  for (const ids of chunk([...new Set(invoiceIds)], ID_READ_CHUNK)) {
    const { data, error } = await supabase
      .from('supplier_invoice_provider_handoffs')
      .select('id, supplier_invoice_id, connection_id, provider_name, status, refusal, created_at')
      .in('company_id', companies)
      .in('supplier_invoice_id', ids)
      .in('status', [...OPEN_PROVIDER_HANDOFF_STATUSES])
    if (error && MISSING_TABLE_CODES.has(error.code)) return new Map()
    if (error) throw error
    for (const row of (data ?? []) as OpenProviderHandoff[]) out.set(row.supplier_invoice_id, row)
  }
  return out
}

/**
 * Whether the invoice was ever handed over, whatever became of it: the row
 * documents a payment instruction, and the invoice stays with it. Throws on a
 * failed read.
 */
export async function wasHandedToProvider(supabase: SupabaseClient, companyId: string, invoiceId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('supplier_invoice_provider_handoffs')
    .select('id')
    .eq('company_id', companyId)
    .eq('supplier_invoice_id', invoiceId)
    .limit(1)
  if (error && MISSING_TABLE_CODES.has(error.code)) return false
  if (error) throw error
  return (data ?? []).length > 0
}

/** A connected payment provider the company can hand supplier invoices to. */
export interface InvoiceTakingProvider {
  connection_id: string
  name: string
}

/** The company's connected providers that take supplier invoices; none on most companies. */
export async function loadInvoiceTakingProviders(supabase: SupabaseClient, companyId: string): Promise<InvoiceTakingProvider[]> {
  const { data, error } = await supabase
    .from('payment_feed_connections')
    .select('id, provider_name')
    .eq('company_id', companyId)
    .eq('status', 'active')
    .contains('accepts', [ACCEPTS_SUPPLIER_INVOICES])
    .order('created_at', { ascending: true })
  if (error) throw error
  return ((data ?? []) as Array<{ id: string; provider_name: string }>).map((row) => ({ connection_id: row.id, name: row.provider_name }))
}
