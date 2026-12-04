/**
 * Archiving a customer card: it leaves the customer list and the pickers and
 * keeps its invoices and history (archived_at is set; the row is never
 * deleted). One rule for every door, the v1 DELETE and Arkivera on the
 * customer card: a customer who still owes on an invoice is not archived,
 * since the open invoice is reminded and reissued from the card, which holds
 * the buyer's name and address (ML 17 kap 24 §). What counts as owed is
 * filterOwedInvoices: a fully credited invoice or a credit note never does.
 *
 * Restoring is updateCustomer with archived_at null (lib/customers/customer-commands.ts).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { filterOwedInvoices } from '@/lib/invoices/overdue'

export type ArchiveCustomerOutcome =
  | { ok: true; dryRun: true }
  | { ok: true; dryRun: false; archivedAt: string }
  | { ok: false; code: 'CUSTOMER_HAS_INVOICES'; openInvoiceCount: number }
  | { ok: false; code: 'CUSTOMER_NOT_FOUND' }
  | { ok: false; code: 'DB_ERROR'; error: unknown }

/**
 * Archive the customer, or with `dryRun` only check that it may be archived
 * (the caller reads the customer for its preview). Archiving an archived
 * customer again moves its archived_at and is otherwise a no-op.
 */
export async function archiveCustomer(
  supabase: SupabaseClient,
  companyId: string,
  customerId: string,
  options: { dryRun?: boolean } = {},
): Promise<ArchiveCustomerOutcome> {
  const { count, error: owedError } = await filterOwedInvoices(
    supabase
      .from('invoices')
      .select('id', { count: 'exact', head: true })
      .eq('company_id', companyId)
      .eq('customer_id', customerId),
  )
  if (owedError) return { ok: false, code: 'DB_ERROR', error: owedError }
  if ((count ?? 0) > 0) return { ok: false, code: 'CUSTOMER_HAS_INVOICES', openInvoiceCount: count ?? 0 }
  if (options.dryRun) return { ok: true, dryRun: true }

  const archivedAt = new Date().toISOString()
  const { data, error } = await supabase
    .from('customers')
    .update({ archived_at: archivedAt })
    .eq('company_id', companyId)
    .eq('id', customerId)
    .select('id')
    .maybeSingle()
  if (error) return { ok: false, code: 'DB_ERROR', error }
  if (!data) return { ok: false, code: 'CUSTOMER_NOT_FOUND' }
  return { ok: true, dryRun: false, archivedAt }
}
