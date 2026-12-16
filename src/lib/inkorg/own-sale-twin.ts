/**
 * A booking-time warning for "Bokför mot kundfordringar" (./own-sale.ts):
 * the company's own invoice the document shows is already in Försäljning,
 * issued here (its invoice_number) or registered as a självfaktura (the
 * number the document carries is then its external_invoice_number). Its
 * registration books the sale, so a verifikat from the Inkorg would book the
 * revenue and the moms a second time. The voucher's own duplicate check
 * (voucher-duplicate-check.ts) does not see it: the registration's text
 * names the customer and this one does not.
 *
 * Handed to the confirm-before-posting guard as one of its warnings
 * (runVoucherWarningsGuard options.extra), under the duplicate code it is,
 * and confirmed like every other. A warning, never a refusal: two invoicing
 * systems can share a number series. Asked only for a reading of the
 * company's own invoice that has a number; a failed read answers no
 * warning and never stops a booking.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { VoucherWarning } from '@/lib/bookkeeping/voucher-plausibility'
import { isOwnIssuedInvoice } from '@/lib/documents/inbox-kind'
import type { Logger } from '@/lib/logger'

/** An invoice in these states books nothing, or no longer does. */
const NOT_BOOKED = '(draft,cancelled)'

export async function ownInvoiceTwinWarnings(
  supabase: SupabaseClient,
  companyId: string,
  reading: unknown,
  log: Pick<Logger, 'warn'>,
): Promise<VoucherWarning[]> {
  if (!reading || typeof reading !== 'object' || !isOwnIssuedInvoice(reading as Record<string, unknown>)) return []
  const raw = (reading as { invoice?: { invoiceNumber?: unknown } | null }).invoice?.invoiceNumber
  const number = typeof raw === 'string' ? raw.trim() : ''
  if (!number) return []
  try {
    // Two literal queries, not one with the column passed in: the schema guard checks each column by name.
    const [issued, selfBilled] = await Promise.all([
      supabase
        .from('invoices')
        .select('id')
        .eq('company_id', companyId)
        .eq('invoice_number', number)
        .not('status', 'in', NOT_BOOKED)
        .limit(1),
      supabase
        .from('invoices')
        .select('id')
        .eq('company_id', companyId)
        .eq('external_invoice_number', number)
        .not('status', 'in', NOT_BOOKED)
        .limit(1),
    ])
    if (issued.error) throw new Error(issued.error.message)
    if (selfBilled.error) throw new Error(selfBilled.error.message)
    const twin = (issued.data ?? [])[0] ?? (selfBilled.data ?? [])[0]
    if (!twin) return []
    return [
      {
        code: 'POSSIBLE_DUPLICATE_VOUCHER',
        message_sv: `Faktura ${number} finns redan under Försäljning. Bokför inte samma försäljning två gånger: är den bokförd där, behövs ingen ny verifikation.`,
        message_en: `Invoice ${number} is already in Sales. Do not book the same sale twice: if it is booked there, no new voucher is needed.`,
        details: { invoice_id: (twin as { id: string }).id, invoice_number: number },
      },
    ]
  } catch (err) {
    log.warn('own invoice twin warning skipped: the invoices could not be read (continuing)', err as Error)
    return []
  }
}
