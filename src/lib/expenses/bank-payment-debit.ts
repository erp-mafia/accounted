/**
 * Booking the debit of an utlägg payment (purpose expense_payout): the claims
 * the payment pays are booked paid against the bank row the debit is.
 *
 * A person picked the claims, approved the payment and signed it with BankID,
 * so the bank's debit that linkOrderToDebit has linked to the order is booked
 * without a person, the way a manual payment's is (manual-booking.ts). The
 * booking is the payout every utlägg repayment goes through
 * (createPayoutBatch, create_expense_payout_batch): one verifikat debiting the
 * claims' liability account and crediting the paying account on the debit's
 * own day, the claims marked paid and the row linked, all in one transaction.
 * The database lets exactly this row book them (migration 20261213235400);
 * a payout of the same claims by any other way is refused while the payment
 * holds them. The row's own underlag goes onto the verifikat afterwards, as
 * when a person books the row against the claims (matchExpensePayout).
 *
 * A debit that a verifikat already seems to book is not booked by itself, nor
 * is one that could not be checked (./payout-duplicate.ts).
 *
 * Every refusal is a refusal, never a throw: the row stays in Att bokföra with
 * the order linked to it, and a person books it against the claims from the
 * row (the claim picker offers a payment's claims for its own debit). A read
 * that fails is booking_failed, never mistaken for a refusal.
 *
 * Payments calls it through the seam lib/composition/expense-payout-debit.ts
 * (contract: lib/payments/orders/expense-payout-debit.ts): payments sits
 * below this block and imports nothing from it.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { roundOre } from '@/lib/money'
import type { BookExpensePayoutDebitArgs, ExpensePayoutDebitBookingResult } from '@/lib/payments/orders/expense-payout-debit'
import type { PaymentOrderRow } from '@/lib/payments/orders/types'
import { propagateUnderlagForBookedTransaction } from '@/lib/transactions/inbox-underlag'
import { bookingTargetOf, type BookingTargetRow } from '@/lib/transactions/booking-target'
import type { Transaction } from '@/types'
import { createPayoutBatch } from './expense-claims-service'
import { checkPayoutDuplicate } from './payout-duplicate'

/** The verifikat's note: the payment it books. */
export function expensePayoutBookingNote(order: Pick<PaymentOrderRow, 'payee_name' | 'reference'>): string {
  return `Betald via banken till ${order.payee_name}: ${order.reference}`
}

/**
 * Book the claims of the expense_payout order `transaction` was linked to as
 * paid against it. Never throws.
 */
export async function bookExpensePayoutOrderDebit(
  supabase: SupabaseClient,
  args: BookExpensePayoutDebitArgs,
): Promise<ExpensePayoutDebitBookingResult> {
  const companyId = args.order.company_id
  try {
    const { data: orderData, error: orderError } = await supabase
      .from('payment_orders')
      .select('*')
      .eq('id', args.order.id)
      .eq('company_id', companyId)
      .maybeSingle()
    if (orderError) throw orderError
    const order = (orderData ?? null) as PaymentOrderRow | null
    // Only an utlägg payment linked to exactly this debit.
    if (!order || order.purpose !== 'expense_payout' || order.matched_transaction_id !== args.transaction.id) {
      return { ok: false, reason: 'order_not_expense_payout' }
    }

    const { data: txData, error: txError } = await supabase
      .from('transactions')
      .select('id, amount, currency, amount_sek, exchange_rate, date, journal_entry_id, is_ignored, cash_account_id, external_id, import_source, bank_connection_id, provider_transaction_id, bank_file_import_id, balance_after')
      .eq('id', args.transaction.id)
      .eq('company_id', companyId)
      .maybeSingle()
    if (txError) throw txError
    const transaction = (txData ?? null) as (BookingTargetRow & Pick<Transaction, 'amount' | 'journal_entry_id' | 'is_ignored'>) | null
    if (!transaction || transaction.journal_entry_id || transaction.is_ignored || !(transaction.amount < 0)) {
      return { ok: false, reason: 'transaction_not_open' }
    }
    // The debit moves exactly what the person approved, in kronor: anything
    // else (a fee the bank took on the same row) is a person's to book.
    if (!isLedgerCurrency(transaction.currency) || roundOre(Math.abs(transaction.amount)) !== roundOre(Number(order.amount))) {
      return { ok: false, reason: 'amount_mismatch' }
    }

    const { data: linkData, error: linkError } = await supabase
      .from('payment_order_expense_claims')
      .select('expense_claim_id')
      .eq('company_id', companyId)
      .eq('payment_order_id', order.id)
    if (linkError) throw linkError
    const claimIds = ((linkData ?? []) as Array<{ expense_claim_id: string }>).map((row) => row.expense_claim_id)
    if (claimIds.length === 0) return { ok: false, reason: 'no_claims' }

    // The bank account the money left: the paying account's ledger account.
    const { data: cashData, error: cashError } = await supabase
      .from('cash_accounts')
      .select('ledger_account')
      .eq('id', order.cash_account_id)
      .eq('company_id', companyId)
      .maybeSingle()
    if (cashError) throw cashError
    const ledgerAccount = (cashData as { ledger_account: string | null } | null)?.ledger_account ?? null
    if (!ledgerAccount) return { ok: false, reason: 'no_ledger_account' }

    const duplicate = await checkPayoutDuplicate(
      { supabase, companyId, userId: order.user_id, log: args.log },
      bookingTargetOf(transaction),
      { claim_ids: claimIds, payout_date: transaction.date, row_account: ledgerAccount },
    )
    if (!duplicate.ok || duplicate.unread) {
      const code = duplicate.ok ? 'BANK_ROW_READ_FAILED' : duplicate.code
      args.log.info('expense payout debit left for a person', { orderId: order.id, transactionId: transaction.id, code })
      return { ok: false, reason: 'booking_refused', code }
    }

    // The person who made the payment books it, as for a manual payment.
    const outcome = await createPayoutBatch(supabase, companyId, order.user_id, {
      claim_ids: claimIds,
      payout_date: transaction.date,
      cash_account: ledgerAccount,
      notes: expensePayoutBookingNote(order),
      transaction_id: transaction.id,
    })
    if (!outcome.ok) {
      args.log.info('expense payout debit left for a person', { orderId: order.id, transactionId: transaction.id, code: outcome.code })
      return { ok: false, reason: 'booking_refused', code: outcome.code }
    }
    // The bank row's own underlag, as on every booking of a row (BFL 5 kap
    // 6-7 §). Never throws: the payout stands either way.
    await propagateUnderlagForBookedTransaction(supabase, companyId, transaction.id, outcome.journal_entry_id)
    args.log.info('expense payout debit booked', { orderId: order.id, transactionId: transaction.id, journalEntryId: outcome.journal_entry_id })
    return { ok: true, journalEntryId: outcome.journal_entry_id }
  } catch (err) {
    args.log.warn('expense payout debit could not be booked', {
      orderId: args.order.id,
      transactionId: args.transaction.id,
      error: err instanceof Error ? err.message : String(err),
    })
    return { ok: false, reason: 'booking_failed' }
  }
}
