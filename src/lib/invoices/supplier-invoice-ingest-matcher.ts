/**
 * Ingest matcher: the supplier invoice heuristics (findSupplierInvoiceMatch:
 * payment reference, amount and giro, amount and date, amount and name) for
 * an expense row. Owned by supplier-invoices; the file stays beside the
 * heuristics it runs.
 *
 * A suggestion (potential_supplier_invoice_id), never a bare hard link.
 * supplier_invoice_id is reserved for completed matches: the match route
 * books the payment voucher when it sets it. A sync-time hard link booked
 * nothing, left the invoice open, and then BLOCKED the match route
 * (MATCH_SI_TX_ALREADY_LINKED), stranding the transaction with no path to a
 * payment voucher.
 *
 * A company on SUPPLIER_PAYMENT_AUTO_BOOK_COMPANY_IDS gets the row booked
 * instead when its OCR number names exactly one open invoice, for exactly
 * what is left on it in the same currency (supplierInvoiceNamedExactly,
 * lib/invoices/supplier-payment-auto-book.ts), through the function a
 * person's confirmation books with, as a match nobody confirmed. A booking
 * that is refused leaves the hint, as for every other company.
 *
 * A row that fits two open invoices equally well gets no hint
 * (findSupplierInvoiceMatch answers null): which one it paid is the person's
 * call, and the hint is what Att bokföra's ready list confirms with one
 * press.
 *
 * An invoice a person has turned down for the row
 * (dismissSupplierInvoiceSuggestion) is no candidate when the row is re-read:
 * neither hinted nor booked. Nothing has been turned down for a new row, so
 * nothing is read for it.
 */
import { readRejectedSupplierInvoices } from '@/lib/reconciliation/rejected-pairs'
import type { IngestMatcher } from '@/lib/transactions/ingest-matcher'
import { isSupplierPaymentAutoBookEnabled } from '@/lib/env/supplier-payment-auto-book-switch'
import { findSupplierInvoiceMatch, paysByReference } from './supplier-invoice-matching'
import { autoBookSupplierPayment, supplierInvoiceNamedExactly } from './supplier-payment-auto-book'

export const supplierInvoiceIngestMatcher: IngestMatcher = {
  id: 'supplier-invoice',
  order: 320,
  module: 'supplier-invoices',
  direction: 'expense',
  onReread: true,
  async match(batch, _state, { tx, reread }) {
    if (batch.pools.supplierInvoices.length === 0) return 'none'
    const turnedDown = reread
      ? (await readRejectedSupplierInvoices(batch.supabase, batch.companyId, [tx.id])).get(tx.id)
      : undefined
    const candidates = turnedDown
      ? batch.pools.supplierInvoices.filter((inv) => !turnedDown.has(inv.id))
      : batch.pools.supplierInvoices
    const match = findSupplierInvoiceMatch(tx, candidates)
    if (!match || batch.claims.has('supplier_invoice', match.supplierInvoice.id)) return 'none'

    const invoiceId = match.supplierInvoice.id

    // The company paid with the invoice's own OCR number, for exactly what
    // is left on it: booked, where the company is switched on and the
    // booking takes it.
    if (match.matchMethod === 'payment_reference' && isSupplierPaymentAutoBookEnabled(batch.companyId)) {
      // An OCR number that an invoice turned down for the row carries too, in
      // any spelling (paysByReference), never books the one that is left.
      const sharedWithTurnedDown = batch.pools.supplierInvoices.some(
        (inv) => turnedDown?.has(inv.id) && paysByReference(tx.reference, inv),
      )
      const exact = sharedWithTurnedDown ? null : supplierInvoiceNamedExactly(tx, batch.pools.supplierInvoices)
      if (exact && exact.id === invoiceId) {
        const booked = await autoBookSupplierPayment(
          { supabase: batch.supabase, companyId: batch.companyId, userId: batch.userId, log: batch.log },
          tx.id,
          invoiceId,
          match.confidence,
        )
        if (booked.ok) {
          batch.pools.supplierInvoices = batch.pools.supplierInvoices.filter((inv) => inv.id !== invoiceId)
          batch.claims.add('supplier_invoice', invoiceId)
          batch.result.auto_matched_invoices++
          batch.log.info('supplier payment booked by its OCR reference', {
            transactionId: tx.id,
            supplierInvoiceId: invoiceId,
            journalEntryId: booked.journalEntryId,
            invoiceStatus: booked.invoiceStatus,
          })
          return 'explained'
        }
        // Refused: the row gets the hint below, as without the switch.
        batch.log.info('supplier payment left as a suggestion', { transactionId: tx.id, supplierInvoiceId: invoiceId, code: booked.code })
      }
    }

    const strong = match.confidence >= 0.85
    const existingHint = tx.potential_supplier_invoice_id ?? null
    if (reread && existingHint && (existingHint === invoiceId || !strong)) {
      // The hint stands. A strong match for the invoice it names still
      // drains the pool, as a new row's would.
      if (!strong) return 'none'
      batch.pools.supplierInvoices = batch.pools.supplierInvoices.filter((inv) => inv.id !== invoiceId)
      batch.claims.add('supplier_invoice', invoiceId)
      return 'explained'
    }
    await batch.supabase
      .from('transactions')
      .update({ potential_supplier_invoice_id: invoiceId })
      .eq('id', tx.id)

    await batch.logMatch(tx.id, 'auto_suggested', {
      supplierInvoiceId: invoiceId,
      matchConfidence: match.confidence,
      matchMethod: match.matchMethod,
    })

    if (strong) {
      // High-confidence hit: drain the pool so the next transaction can't
      // claim the same invoice, and skip the mapping engine:
      // auto-categorization would create an orphaned journal entry that
      // conflicts with the eventual payment booking.
      batch.pools.supplierInvoices = batch.pools.supplierInvoices.filter((inv) => inv.id !== invoiceId)
      batch.claims.add('supplier_invoice', invoiceId)
      batch.result.auto_matched_invoices++
      return 'explained'
    }
    // Lower confidence (0.70-0.85): tentative, do NOT drain the pool; the
    // next matchers and the mapping rule still run.
    return 'hinted'
  },
}
