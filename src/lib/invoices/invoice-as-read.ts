import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'
import type { InvoiceCashLinesSource } from '@/lib/bookkeeping/invoice-lines'

/**
 * Whether the invoice still has the lines that were read. A save in the
 * editor, and every change of the lines over the API, replaces them all
 * (replaceInvoiceItems), so other ids mean it was saved in between, also when
 * nothing but a text or an account changed. Throws when they cannot be read
 * again.
 */
export async function invoiceLinesAsRead(
  supabase: SupabaseClient,
  invoiceId: string,
  read: ReadonlyArray<{ id: string }>,
): Promise<boolean> {
  const { data, error } = await supabase.from('invoice_items').select('id').eq('invoice_id', invoiceId)
  if (error) throw dbError(error, 'invoice lines')
  const now = new Set((data ?? []).map((line) => line.id))
  return read.length === now.size && read.every((line) => now.has(line.id))
}

/**
 * What the booking rows of an invoice are made from
 * (buildInvoiceRegistrationLines), as one string to compare: its lines by
 * their ids, and the header, which a VIES check of the customer or the API
 * changes without them. Left out are the number and the öresavrundning: a
 * send that was refused can have set both.
 */
export function bookingRowsMadeFrom(
  invoice: Omit<InvoiceCashLinesSource, 'id' | 'invoice_number' | 'items'> & { items?: ReadonlyArray<{ id: string }> | null },
): string {
  return JSON.stringify([
    (invoice.items ?? []).map((line) => line.id).sort(),
    invoice.currency,
    invoice.exchange_rate ?? null,
    invoice.subtotal,
    invoice.vat_amount,
    invoice.total,
    invoice.vat_treatment,
    invoice.delivery_country ?? null,
    Object.entries(invoice.default_dimensions ?? {}).sort(),
  ])
}
