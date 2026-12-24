import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'

/**
 * Whether two reads of an invoice have the same lines. Every save of a draft
 * replaces them all (replaceInvoiceItems), so other ids mean it was saved in
 * between, also when nothing but a text or an account changed.
 */
export function sameInvoiceLines(
  read: ReadonlyArray<{ id: string }>,
  now: ReadonlyArray<{ id: string }>,
): boolean {
  const ids = new Set(now.map((line) => line.id))
  return read.length === ids.size && read.every((line) => ids.has(line.id))
}

/** Whether the invoice still has the lines that were read. Throws when they cannot be read again. */
export async function invoiceLinesAsRead(
  supabase: SupabaseClient,
  invoiceId: string,
  read: ReadonlyArray<{ id: string }>,
): Promise<boolean> {
  const { data, error } = await supabase.from('invoice_items').select('id').eq('invoice_id', invoiceId)
  if (error) throw dbError(error, 'invoice lines')
  return sameInvoiceLines(read, data ?? [])
}
