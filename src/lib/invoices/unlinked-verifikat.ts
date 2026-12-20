import type { SupabaseClient } from '@supabase/supabase-js'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import { dbError } from '@/lib/errors/db-error'
import { PAYMENT_VOUCHER_SOURCE_TYPES } from '@/lib/invoices/payment-row-invariant'
import { ID_READ_CHUNK } from '@/lib/reconciliation/limits'
import { chunk } from '@/lib/utils'

export interface UnlinkedVerifikatRefusal {
  code: 'VOUCHER_POSTED_NOT_LINKED'
  details: { journal_entry_id: string; voucher: string; invoice_id: string }
}

/**
 * A verifikat already posted for a customer invoice that the invoice does not
 * know of, as the refusal of the door that was about to book the same thing;
 * null when there is none.
 *
 * The engine posts in one database call. When its answer is lost, or the
 * cancel of a payment that could not be saved fails, the verifikat stands
 * while the invoice reads unpaid and unbooked. Booked again, the money, and
 * under kontantmetoden or for a kontantfaktura also the sale and its utgående
 * moms, are in the books twice. A posted verifikat is never changed (BFL 5 kap
 * 5 §), so the door refuses and a person links it or reverses it (storno).
 *
 * `booking` is what the door is about to post:
 *   - 'payment': a payment of an invoice whose sale is or will be on 1510, or
 *     the refund of a credit note;
 *   - 'sale': the sale alone (Bokför, the issue step). Only a cash verifikat
 *     books the sale too: a standing invoice_created verifikat is linked, not
 *     refused (standingSaleOf), and a payment on 1510 needs its sale;
 *   - 'payment_with_sale': one verifikat for both.
 *
 * Throws when the books cannot be read: that is not "none".
 */
export async function unlinkedVerifikatRefusal(
  supabase: SupabaseClient,
  companyId: string,
  invoiceIds: readonly string[],
  booking: 'payment' | 'sale' | 'payment_with_sale',
): Promise<UnlinkedVerifikatRefusal | null> {
  const sourceTypes =
    booking === 'sale'
      ? ['invoice_cash_payment']
      : booking === 'payment'
        ? [...PAYMENT_VOUCHER_SOURCE_TYPES]
        : [...PAYMENT_VOUCHER_SOURCE_TYPES, 'invoice_created']

  for (const part of chunk([...invoiceIds], ID_READ_CHUNK)) {
    const { data: posted, error } = await supabase
      .from('journal_entries')
      .select('id, source_id, source_type, voucher_series, voucher_number')
      .eq('company_id', companyId)
      .in('source_id', part)
      .in('source_type', sourceTypes)
      .eq('status', 'posted')
    if (error) throw dbError(error, 'verifikat posted for the invoice')
    const entries = (posted ?? []) as { id: string; source_id: string; source_type: string; voucher_series: string | null; voucher_number: number | null }[]
    if (entries.length === 0) continue

    // An earlier part payment: its payment row names it.
    const { data: rows, error: rowsError } = await supabase
      .from('invoice_payments')
      .select('journal_entry_id')
      .eq('company_id', companyId)
      .in('invoice_id', part)
    if (rowsError) throw dbError(rowsError, 'payment rows of the invoice')
    const linked = new Set(((rows ?? []) as { journal_entry_id: string | null }[]).map((row) => row.journal_entry_id))
    let unlinked = entries.filter((entry) => !linked.has(entry.id))
    // The invoice itself names its sale verifikat, and a credit note the
    // verifikat that booked the credit, which can be posted as an invoice_paid.
    if (unlinked.length > 0) {
      const { data: invoices, error: invoicesError } = await supabase
        .from('invoices')
        .select('journal_entry_id, credited_invoice_id, total')
        .eq('company_id', companyId)
        .in('id', part)
      if (invoicesError) throw dbError(invoicesError, 'verifikat the invoice names')
      const owners = new Map(
        ((invoices ?? []) as { journal_entry_id: string | null; credited_invoice_id: string | null; total: number | null }[]).map(
          (invoice) => [invoice.journal_entry_id, invoice],
        ),
      )
      unlinked = unlinked.filter((entry) => {
        const owner = owners.get(entry.id)
        return !owner || !(entry.source_type === 'invoice_created' || isCreditNoteDocument(owner))
      })
    }
    const standing = unlinked[0]
    if (standing) {
      return {
        code: 'VOUCHER_POSTED_NOT_LINKED',
        details: { journal_entry_id: standing.id, voucher: formatVoucher(standing), invoice_id: standing.source_id },
      }
    }
  }
  return null
}
