/**
 * What a customer paid, when a person says that an invoice is paid and no bank
 * row or payment service says with how much: what the invoice they hold asks
 * for. Accounted rounds a total with öre to whole kronor when it prints "Att
 * betala", so a payment of its own invoice is booked at that, the öre on 3740
 * (statedOreRoundingOf). An invoice brought over from another system, or
 * registered from the books, asked for what that document says, which is not
 * known to be rounded: its exact total is booked.
 */
import { dbError } from '@/lib/errors/db-error'
import { createServiceClient } from '@/lib/supabase/server'
import type { InvoiceDelivery } from '@/types'

/**
 * Whether the invoice was paid with the "Att betala" Accounted prints: it went
 * out from here, by email or marked as sent, and no other system's original is
 * among its deliveries. One that went out before deliveries were recorded
 * (INVOICE_DELIVERY_HISTORY_START) is not known to have.
 *
 * An invoice that is issued with its payment has no delivery yet: the caller
 * knows that it is Accounted's own.
 *
 * Read with the service client: the table's SELECT policy shows a member only
 * the deliveries they made. A failed read throws, so that no payment is booked
 * on a guess.
 */
export async function isPaidAsPrinted(companyId: string, invoiceId: string): Promise<boolean> {
  const { data, error } = await createServiceClient()
    .from('invoice_deliveries')
    .select('channel')
    .eq('company_id', companyId)
    .eq('invoice_id', invoiceId)
    .not('sent_at', 'is', null)
  if (error) throw dbError(error, null)
  const deliveries = (data ?? []) as Array<Pick<InvoiceDelivery, 'channel'>>
  return deliveries.length > 0 && deliveries.every((delivery) => delivery.channel !== 'import')
}
