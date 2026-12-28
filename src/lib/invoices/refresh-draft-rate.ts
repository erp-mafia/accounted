import type { SupabaseClient } from '@supabase/supabase-js'
import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import { isKronorCurrency, sekOfForeign } from '@/lib/bookkeeping/currency-utils'
import { fetchExchangeRate } from '@/lib/currency/riksbanken'
import { invoiceRateDay } from '@/lib/invoices/invoice-rate-day'
import { unlinkedVerifikatRefusal } from '@/lib/invoices/unlinked-verifikat'
import { createLogger } from '@/lib/logger'
import type { Invoice } from '@/types'

const log = createLogger('invoices/draft-rate')

/** What a draft's rate is read for, and what it sets. */
export type DraftRateFields = Pick<
  Invoice,
  | 'id'
  | 'status'
  | 'document_type'
  | 'credited_invoice_id'
  | 'currency'
  | 'invoice_date'
  | 'delivery_date'
  | 'subtotal'
  | 'vat_amount'
  | 'total'
  | 'exchange_rate'
  | 'exchange_rate_date'
  | 'subtotal_sek'
  | 'vat_amount_sek'
  | 'total_sek'
>

/**
 * Reads a foreign draft's exchange rate again and stores it. A draft holds
 * the rate of the day it was saved: none when none could be had, and the
 * latest known one when its own day was ahead or not published yet. The
 * invoice states its VAT in kronor at the rate of the day of the supply
 * (ML (2023:200) 17 kap. 29 §, 8 kap. 21 §), so the rate is read once more
 * when it is issued, before the PDF is made and the verifikat posted, as the
 * editor says ("Kursen låses när fakturan skickas"). Also for a save that does
 * not go through buildInvoiceWriteData, which reads the rate itself.
 *
 * Only a draft: what an issued invoice states in kronor is what the seller
 * declares (7 kap. 28 §), and a credit note keeps its original's rate. When no
 * rate can be read the draft keeps the one it holds, and the issue step decides
 * as before. The invoice passed in is changed too, so the caller goes on with
 * the row as stored.
 */
export async function refreshDraftRate(
  supabase: SupabaseClient,
  companyId: string,
  invoice: DraftRateFields,
  opts: {
    /** false: change the invoice passed in, write nothing (previews, prices). */
    persist?: boolean
    /** The customer may have the invoice, delivered outside Accounted: a rate it holds is the one it states, and stays. */
    alreadyDelivered?: boolean
    /** The save moved the invoice to another day: the old day's rate goes when none can be read, as on a save in the editor. */
    dayMoved?: boolean
  } = {},
): Promise<void> {
  if (invoice.status !== 'draft' || (invoice.document_type ?? 'invoice') !== 'invoice') return
  if (isKronorCurrency(invoice.currency) || isCreditNoteDocument(invoice)) return
  if (opts.alreadyDelivered && invoice.exchange_rate) return

  const day = invoiceRateDay(invoice)
  const held = invoice.exchange_rate ? invoice.exchange_rate_date : null
  // The day's own rate is final.
  if (held === day) return

  const found = await fetchExchangeRate(invoice.currency, new Date(day), supabase)
  if (!found && !opts.dayMoved) return
  // Read by this server some minutes ago, before the one the draft holds.
  if (found && held && held > found.date && held < day) return

  const inKronor = (amount: number) => (found ? sekOfForeign(amount, found.rate) : null)
  const rated = {
    exchange_rate: found?.rate ?? null,
    exchange_rate_date: found?.date ?? null,
    subtotal_sek: inKronor(invoice.subtotal),
    vat_amount_sek: inKronor(invoice.vat_amount),
    total_sek: inKronor(invoice.total),
  }
  if (invoice.exchange_rate === rated.exchange_rate && held === rated.exchange_rate_date) return

  // A verifikat whose answer was lost can stand for a draft. It is booked at
  // the rate the draft holds and Bokför links it, so that rate stays; also
  // when the books cannot be read.
  try {
    if (await unlinkedVerifikatRefusal(supabase, companyId, [invoice.id], 'payment_with_sale')) return
  } catch (err) {
    log.warn('draft rate kept: a verifikat already posted could not be ruled out', {
      invoiceId: invoice.id,
      error: err instanceof Error ? err.message : String(err),
    })
    return
  }

  if (opts.persist !== false) {
    // Only the draft the kronor were worked out from. One saved again or
    // issued since matches no row, and the issue step's own compare-and-set
    // refuses it.
    let draftAsRead = supabase
      .from('invoices')
      .update(rated)
      .eq('id', invoice.id)
      .eq('company_id', companyId)
      .eq('status', 'draft')
      .is('journal_entry_id', null)
      .match({
        currency: invoice.currency,
        invoice_date: invoice.invoice_date,
        subtotal: invoice.subtotal,
        vat_amount: invoice.vat_amount,
        total: invoice.total,
      })
    draftAsRead = invoice.delivery_date
      ? draftAsRead.eq('delivery_date', invoice.delivery_date)
      : draftAsRead.is('delivery_date', null)
    const { data, error } = await draftAsRead.select('id')
    if (error) {
      log.warn('draft rate not stored: the draft keeps the one it holds', { invoiceId: invoice.id, error: error.message })
      return
    }
    if (!data || data.length === 0) return
  }
  Object.assign(invoice, rated)
}
