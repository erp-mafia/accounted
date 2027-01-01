/**
 * Ingest matcher: the debit of a bank payment Accounted initiated
 * (findOrderForDebit: the order's end-to-end id, or a unique amount, account
 * and date match).
 *
 * The owner approved and BankID-signed exactly this payment, so the bank's
 * matching debit is the confirmation: the supplier payment is booked here,
 * as the user who approved the order, and the payment row settles the order
 * (settleOrderWithDebit). When the booking is refused (a locked period, an
 * invoice no longer open, amounts apart) the row keeps the suggestion a
 * person confirms. Runs before the supplier heuristics: it is the strongest
 * evidence there is.
 *
 * The debit of an order without an invoice (skattekonto, salary) only links
 * the order (findLinkableOrderForDebit, linkOrderToDebit): the row is booked
 * the way it always is, so the pass answers 'none' and the matchers after it
 * and the mapping rule still run on it. A manual payment's debit is booked
 * against the account the person chose for it (manual-booking.ts), and the
 * pass answers 'explained' when it was; a refused booking answers 'none'. An
 * utlägg payment's debit books its claims paid (EXPENSE_PAYOUT_DEBIT), and
 * the pass answers 'explained' either way: the claims are booked against
 * that row alone, so a refused booking leaves it for a person rather than for
 * a pass after this one (a supplier invoice it happens to match). A link
 * from a bank-feed debit that fails here is made by the status sync's sweep.
 *
 * The batch's client may be a person's session (a poll, a file import),
 * which may only read payment orders: the booking runs on it, and for a
 * debit from a bank feed the order's link is written by auto-settle's own
 * service writer (orderWriter). A debit from a file the person uploaded
 * links with their own client, as before.
 */
import { EXPENSE_PAYOUT_DEBIT } from '@/lib/composition/expense-payout-debit'
import { readRejectedSupplierInvoices } from '@/lib/reconciliation/rejected-pairs'
import type { IngestBatch, IngestMatcher } from '@/lib/transactions/ingest-matcher'
import type { RawTransaction, Transaction } from '@/types'
import { findLinkableOrderForDebit, findOrderForDebit, type OrderDebit } from './debit-match'
import { linkOrderToDebit, loadOpenPaymentOrders, PAYMENT_ORDER_MATCH_METHOD, settleOrderWithDebit } from './auto-settle'
import { bookManualOrderDebit } from './manual-booking'
import type { PaymentOrderRow } from './types'

/**
 * The inserted row as findOrderForDebit reads it. The stored row wins (its
 * description is the display title, the original is kept beside it); the raw
 * row fills what a store path did not return.
 */
export function debitForOrderMatch(stored: Transaction, raw: RawTransaction): OrderDebit {
  return {
    amount: stored.amount ?? raw.amount,
    currency: stored.currency ?? raw.currency,
    date: stored.date ?? raw.date,
    value_date: stored.value_date ?? raw.value_date ?? null,
    cash_account_id: stored.cash_account_id ?? null,
    description: stored.original_description ?? stored.description ?? raw.description,
    reference: stored.reference ?? raw.reference ?? null,
    counterparty_iban: stored.counterparty_iban ?? raw.counterparty_iban ?? null,
    counterparty_account: stored.counterparty_account ?? raw.counterparty_account ?? null,
    end_to_end_id: stored.end_to_end_id ?? raw.end_to_end_id ?? null,
  }
}

/**
 * Link the order without an invoice this debit pays, if one. Books only a
 * manual payment's debit, against the account the person chose for it
 * (bookManualOrderDebit), and an utlägg payment's, against the claims it pays
 * (EXPENSE_PAYOUT_DEBIT), and answers whether the row is explained: a manual
 * payment's once it was booked or its duplicate check could not be read, an utlägg payment's once it was linked.
 */
async function linkOrderWithoutInvoice(
  batch: IngestBatch,
  open: readonly PaymentOrderRow[],
  tx: Transaction,
  debit: OrderDebit,
): Promise<boolean> {
  const link = findLinkableOrderForDebit(debit, open)
  if (!link) return false
  // One debit per order per batch.
  batch.claims.add('payment_order', link.order.id)
  const linked = await linkOrderToDebit(batch.supabase, { order: link.order, transaction: tx, basis: link.basis, log: batch.log })
  batch.log.info(linked.ok ? 'payment order linked to its debit' : 'payment order left for the status sync', {
    orderId: link.order.id,
    transactionId: tx.id,
    basis: link.basis,
    ...(linked.ok ? {} : { reason: linked.reason }),
  })
  if (!linked.ok) return false
  if (link.order.purpose === 'manual') {
    const booked = await bookManualOrderDebit(batch.supabase, { order: link.order, transaction: tx, log: batch.log })
    // A duplicate check that could not be read leaves the row for a person: no
    // later pass books it on another account than the one approved.
    return booked.ok || booked.code === 'BANK_ROW_READ_FAILED'
  }
  if (link.order.purpose === 'expense_payout') {
    // Booked or refused, the row is the debit the payment's claims are
    // booked against: no later pass books it as something else.
    await EXPENSE_PAYOUT_DEBIT.book(batch.supabase, { order: link.order, transaction: tx, log: batch.log })
    return true
  }
  return false
}

interface PaymentOrderIngestState {
  /** The company's open orders, read once per batch; a claimed order is never matched again. */
  orders: readonly PaymentOrderRow[]
}

export const paymentOrderIngestMatcher: IngestMatcher<PaymentOrderIngestState> = {
  id: 'payment-order',
  order: 310,
  module: 'payments',
  direction: 'expense',
  onReread: true,
  // Read once per batch; never throws.
  async prepare(batch) {
    return { orders: await loadOpenPaymentOrders(batch.supabase, batch.companyId) }
  },
  async match(batch, state, { tx, raw, reread }) {
    const open = state.orders.filter((o) => !batch.claims.has('payment_order', o.id))
    if (open.length === 0) return 'none'
    const debit = debitForOrderMatch(tx, raw)
    const match = findOrderForDebit(debit, open)
    if (!match) {
      return (await linkOrderWithoutInvoice(batch, open, tx, debit)) ? 'explained' : 'none'
    }
    const invoiceId = match.order.supplier_invoice_id
    if (!invoiceId || batch.claims.has('supplier_invoice', invoiceId)) return 'none'

    const order = match.order
    const settled = await settleOrderWithDebit(batch.supabase, {
      order,
      transaction: tx,
      confidence: match.confidence,
      basis: match.basis,
      log: batch.log,
    })
    // A person has said this row did not pay the invoice: the order is not
    // claimed, so its own debit can still settle it in this batch.
    if (!settled.ok && settled.reason === 'turned_down') return 'none'
    // Nor is it when only the amount fits and the bank names another payment on
    // the row: this invoice is not suggested for it either.
    if (!settled.ok && settled.code === 'BANK_ROW_NAMES_OTHER_PAYMENT') return 'none'
    // One debit per order per batch, booked or suggested.
    batch.claims.add('payment_order', order.id)
    if (settled.ok) {
      batch.claims.add('supplier_invoice', invoiceId)
      batch.pools.supplierInvoices = batch.pools.supplierInvoices.filter((inv) => inv.id !== invoiceId)
      batch.result.auto_matched_invoices++
      return 'explained'
    }
    if (reread && tx.potential_supplier_invoice_id === invoiceId) {
      // The row already points at this invoice: nothing new to say.
      batch.claims.add('supplier_invoice', invoiceId)
      return 'explained'
    }
    // The bank names the order (its end-to-end id) but nothing was booked: the
    // suggestion a person turned down is not written back.
    if (reread && (await readRejectedSupplierInvoices(batch.supabase, batch.companyId, [tx.id])).get(tx.id)?.has(invoiceId)) {
      return 'none'
    }
    const { error: hintError } = await batch.supabase
      .from('transactions')
      .update({ potential_supplier_invoice_id: invoiceId })
      .eq('id', tx.id)
    // A hint that did not land leaves the row to the heuristics.
    if (hintError) return 'none'
    await batch.logMatch(tx.id, 'auto_suggested', {
      supplierInvoiceId: invoiceId,
      matchConfidence: match.confidence,
      matchMethod: PAYMENT_ORDER_MATCH_METHOD,
      newState: {
        payment_order_id: order.id,
        matched_by: match.basis,
        auto_settle_refused: settled.reason,
        ...(settled.code ? { code: settled.code } : {}),
      },
    })
    batch.claims.add('supplier_invoice', invoiceId)
    batch.pools.supplierInvoices = batch.pools.supplierInvoices.filter((inv) => inv.id !== invoiceId)
    batch.result.auto_matched_invoices++
    return 'explained'
  },
}
