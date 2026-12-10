import type { EventPayload } from '@/lib/events/types'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import {
  loadInvoiceMatchPool,
  matchInvoiceCandidates,
  offeredInvoiceMatch,
  type MatchableInvoice,
} from '@/lib/invoices/invoice-matching'
import { logMatchEvent } from '@/lib/invoices/match-log'
import { MATCHABLE_INVOICE_STATUSES } from '@/lib/bookkeeping/matchable-statuses'
import { createLogger } from '@/lib/logger'
import type { Transaction } from '@/types'

const log = createLogger('customer-invoice-retro-match')

/** The lowest confidence the ingest matcher hints a row on (customer-invoice-ingest-matcher). */
const HINT_FLOOR = 0.5
/** How far before the invoice date a payment is looked for, as for supplier invoices. */
const LOOKBACK_DAYS = 90
/** Bank rows read per run. */
const CANDIDATE_LIMIT = 200

/**
 * Retroactive match, the customer side: when a customer invoice becomes
 * matchable (sent, or registered as sent like a received self-billing
 * invoice), the open income bank rows that arrived before it and that no
 * pass suggested anything for are matched against it.
 *
 * The forward direction (a new bank row scanning the open invoices) is the
 * ingest matcher (customer-invoice-ingest-matcher). It runs only when the
 * row arrives, so a payment that came in before its invoice was registered
 * (a self-billing invoice the customer sends after paying, an invoice entered
 * late) never got a suggestion. This is the mirror of the supplier side's
 * handleSupplierInvoiceRetroMatch, with the same rule: a row is suggested only
 * when the forward match, against every open invoice, answers this invoice
 * for it (offeredInvoiceMatch, the ingest floor), so the two directions can
 * never answer differently and a tie stays the person's call.
 *
 * Writes the suggestion (potential_invoice_id) only, never a booking: the
 * person confirms the match, as for a row the bank feed hinted.
 *
 * Reads and writes on the service-role client, scoped by companyId on every
 * query: the event fires from every door that issues an invoice (dashboard,
 * v1 API, an approved agent operation, the recurring run), and only a
 * dashboard request has a session cookie.
 */
export async function handleCustomerInvoiceRetroMatch(
  // invoice.created and invoice.sent share this payload shape.
  payload: EventPayload<'invoice.sent'>,
): Promise<void> {
  const { invoice: emitted, userId, companyId } = payload
  // A draft (most invoice.created events) is not matchable: nothing to read.
  if (!(MATCHABLE_INVOICE_STATUSES as readonly string[]).includes(emitted.status)) return

  try {
    const supabase = createServiceClientNoCookies()

    const { data: invoice, error: invoiceError } = await supabase
      .from('invoices')
      .select('*, customer:customers(*)')
      .eq('id', emitted.id)
      .eq('company_id', companyId)
      .maybeSingle()
    if (invoiceError) throw new Error(`invoice read failed: ${invoiceError.message}`)
    if (!invoice) return
    if (!(MATCHABLE_INVOICE_STATUSES as readonly string[]).includes(invoice.status)) return

    // Idempotency: a row already linked to or suggested for this invoice (an
    // earlier run, or the forward match) gets no competing suggestion.
    // Two literal reads, not one `.or()`: the schema guard checks their columns.
    const claimedReads = await Promise.all([
      supabase
        .from('transactions')
        .select('id', { count: 'exact', head: true })
        .eq('company_id', companyId)
        .eq('invoice_id', invoice.id),
      supabase
        .from('transactions')
        .select('id', { count: 'exact', head: true })
        .eq('company_id', companyId)
        .eq('potential_invoice_id', invoice.id),
    ])
    for (const { count: claimed, error: claimedError } of claimedReads) {
      if (claimedError) throw new Error(`claimed transaction count failed: ${claimedError.message}`)
      if (claimed && claimed > 0) return
    }

    const anchor = invoice.invoice_date || invoice.due_date
    if (!anchor) return
    const anchorMs = new Date(anchor).getTime()
    const lowDate = new Date(anchorMs - LOOKBACK_DAYS * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)

    // Open income rows nothing explains yet: no invoice, supplier invoice,
    // verifikat or ROT/RUT begäran suggested, no split. A row the ingest
    // matcher found tied carries no hint either; it is scored again below and
    // stays unsuggested while the tie holds.
    const { data: candidates, error: candidatesError } = await supabase
      .from('open_bank_rows')
      .select('*')
      .eq('company_id', companyId)
      .gt('amount', 0)
      .is('invoice_id', null)
      .is('potential_invoice_id', null)
      .is('potential_supplier_invoice_id', null)
      .is('potential_journal_entry_id', null)
      .is('potential_rot_rut_payout_request_id', null)
      .is('potential_match_method', null)
      .gte('date', lowDate)
      .order('date', { ascending: false })
      .limit(CANDIDATE_LIMIT)
    if (candidatesError) throw new Error(`candidate transactions read failed: ${candidatesError.message}`)
    if (!candidates || candidates.length === 0) return

    // Rows that could pay this invoice at all, scored against it alone; the
    // open invoices are read (as ingest reads its pool) only when one does.
    const alone = { invoices: [invoice as MatchableInvoice] }
    const fitting = (candidates as Transaction[]).filter(
      (tx) => (matchInvoiceCandidates(tx, alone).matches[0]?.confidence ?? 0) >= HINT_FLOOR,
    )
    if (fitting.length === 0) return

    const pool = await loadInvoiceMatchPool(supabase, companyId)
    // Not in the pool: paid, credited or not payable after all.
    if (!pool.invoices.some((open) => open.id === invoice.id)) return

    let best: { tx: Transaction; confidence: number; matchReason: string } | null = null
    for (const tx of fitting) {
      const offered = offeredInvoiceMatch(tx, pool, HINT_FLOOR)
      if (!offered || offered === 'tie' || offered.invoice.id !== invoice.id) continue
      const closer =
        best !== null &&
        offered.confidence === best.confidence &&
        Math.abs(new Date(tx.date).getTime() - anchorMs) < Math.abs(new Date(best.tx.date).getTime() - anchorMs)
      if (!best || offered.confidence > best.confidence || closer) {
        best = { tx, confidence: offered.confidence, matchReason: offered.matchReason }
      }
    }
    if (!best) return

    // Suggestion only, guarded against a row linked or hinted between the
    // read and this write.
    const { data: suggested, error: suggestError } = await supabase
      .from('transactions')
      .update({ potential_invoice_id: invoice.id })
      .eq('id', best.tx.id)
      .eq('company_id', companyId)
      .is('invoice_id', null)
      .is('potential_invoice_id', null)
      .select('id')
    if (suggestError) throw new Error(`suggestion write failed: ${suggestError.message}`)
    if (!suggested || suggested.length === 0) return

    await logMatchEvent(supabase, userId, best.tx.id, 'auto_suggested', {
      invoiceId: invoice.id,
      matchConfidence: best.confidence,
      matchMethod: best.matchReason,
    })
  } catch (err) {
    // Never break issuing the invoice: this is a best-effort suggestion.
    log.error('Retroactive customer-invoice match failed:', err)
  }
}
