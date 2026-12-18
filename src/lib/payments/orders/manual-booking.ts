/**
 * Booking the debit of a manual payment (purpose manual) against the account
 * the person chose for it.
 *
 * A person entered the payment, chose its counter account, approved it (a new
 * account confirmed) and signed it with BankID, so the bank's debit that
 * linkOrderToDebit has linked to the order is booked without a person, the
 * way a supplier payment's debit is (settleOrderWithDebit): the counter
 * account debited, the bank account credited, on the debit's own day. The
 * booking goes through the categorize service (categorizeTransaction), the
 * one every bank row is booked through, so every check a person's booking
 * meets runs here too: the row is still open, the period is not locked, the
 * account is active, no possible duplicate, and a booking review rule (Spärr)
 * that matches leaves the row for a person (withoutReview). The account is a
 * balance-sheet account (prepare-manual.ts), which the override books gross
 * without a VAT line (applyAccountOverride).
 *
 * The person who made the payment books it, as for a supplier payment, and
 * the link says the system made it (system_derived): no suggestion decision
 * is recorded and no mapping rule or counterparty template is learnt
 * (CategorizeOptions.unattended). Every refusal is a refusal, never a throw:
 * the row stays in Att bokföra with the order linked to it, and a person
 * books it.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'
import type { Logger } from '@/lib/logger'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { roundOre } from '@/lib/money'
import { categorizeTransaction } from '@/lib/transactions/categorize-core'
import type { Transaction } from '@/types'
import type { PaymentOrderRow } from './types'

export type ManualDebitBookingResult =
  | { ok: true; journalEntryId: string }
  | {
      ok: false
      reason: 'order_not_manual' | 'transaction_not_open' | 'amount_mismatch' | 'booking_refused' | 'booking_failed'
      /** The categorize service's refusal code. */
      code?: string
    }

export interface BookManualDebitArgs {
  /** The order linkOrderToDebit just linked; it is read again before booking. */
  order: Pick<PaymentOrderRow, 'id' | 'company_id'>
  /** Its debit; read again by the categorize service. */
  transaction: Pick<Transaction, 'id'>
  log: Logger
}

/** The evidence a booked manual debit's link carries: the order's counter account booked it. */
export const MANUAL_PAYMENT_BOOKING_RULE = 'payment_order_manual_counter_account'

/** The verifikat's text: who was paid and the message they got. */
export function manualPaymentBookingNote(order: Pick<PaymentOrderRow, 'payee_name' | 'reference'>): string {
  return `Betalning till ${order.payee_name}: ${order.reference}`
}

/**
 * Book `transaction` against the counter account of the manual order it
 * was linked to. Never throws.
 */
export async function bookManualOrderDebit(supabase: SupabaseClient, args: BookManualDebitArgs): Promise<ManualDebitBookingResult> {
  const companyId = args.order.company_id
  try {
    // A failed read throws to the catch below: booking_failed, never "not manual".
    const { data: orderData, error: orderReadError } = await supabase
      .from('payment_orders')
      .select('*')
      .eq('id', args.order.id)
      .eq('company_id', companyId)
      .maybeSingle()
    if (orderReadError) throw dbError(orderReadError)
    const order = (orderData ?? null) as PaymentOrderRow | null
    // Only a manual order linked to exactly this debit.
    if (!order || order.purpose !== 'manual' || !order.counter_account || order.matched_transaction_id !== args.transaction.id) {
      return { ok: false, reason: 'order_not_manual' }
    }

    const { data: txData, error: txError } = await supabase
      .from('transactions')
      .select('id, amount, currency, journal_entry_id, is_ignored')
      .eq('id', args.transaction.id)
      .eq('company_id', companyId)
      .maybeSingle()
    if (txError) throw dbError(txError)
    const transaction = (txData ?? null) as Pick<Transaction, 'id' | 'amount' | 'currency' | 'journal_entry_id' | 'is_ignored'> | null
    if (!transaction || transaction.journal_entry_id || transaction.is_ignored || !(transaction.amount < 0)) {
      return { ok: false, reason: 'transaction_not_open' }
    }
    // The debit moves exactly what the person approved, in kronor: anything
    // else (a fee the bank took on the same row) is a person's to book.
    if (!isLedgerCurrency(transaction.currency) || roundOre(Math.abs(transaction.amount)) !== roundOre(Number(order.amount))) {
      return { ok: false, reason: 'amount_mismatch' }
    }

    const outcome = await categorizeTransaction(
      supabase,
      order.user_id,
      companyId,
      transaction.id,
      {
        is_business: true,
        category: 'expense_other',
        account_override: order.counter_account,
        notes: manualPaymentBookingNote(order),
      },
      {
        onBooked: 'refuse',
        invoiceMatchIntercept: false,
        withoutReview: true,
        // The person chose the account on the order; nobody chose it for
        // this counterparty's next row, so nothing is learnt from it.
        unattended: { basis: 'system_derived', evidence: { rule_id: MANUAL_PAYMENT_BOOKING_RULE } },
        log: args.log,
      },
    )
    if (!outcome.ok) {
      args.log.info('manual payment debit left for a person', { orderId: order.id, transactionId: transaction.id, code: outcome.code })
      return { ok: false, reason: 'booking_refused', code: outcome.code }
    }
    if (outcome.dryRun || !outcome.booked.journal_entry_id) {
      return { ok: false, reason: 'booking_failed' }
    }
    args.log.info('manual payment debit booked', { orderId: order.id, transactionId: transaction.id, journalEntryId: outcome.booked.journal_entry_id })
    return { ok: true, journalEntryId: outcome.booked.journal_entry_id }
  } catch (err) {
    args.log.warn('manual payment debit could not be booked', {
      orderId: args.order.id,
      transactionId: args.transaction.id,
      error: err instanceof Error ? err.message : String(err),
    })
    return { ok: false, reason: 'booking_failed' }
  }
}
