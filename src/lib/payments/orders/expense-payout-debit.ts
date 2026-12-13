/**
 * The booking of an utlägg payment's debit (purpose expense_payout): the
 * claims the payment pays are booked paid against the bank row linkOrderToDebit
 * linked to it. The ingest matcher and the status sync's debit sweep call it
 * right after the link, as they call bookManualOrderDebit for a manual
 * payment.
 *
 * The payout is the expenses block's own (lib/expenses/bank-payment-debit.ts)
 * and payments sits below that block, so this file is payments' side of the
 * contract and imports nothing at runtime: the booker is wired in
 * lib/composition/expense-payout-debit.ts, which those paths import
 * statically.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'
import type { ModuleId } from '@/lib/modules/manifest'
import type { Transaction } from '@/types'
import type { PaymentOrderRow } from './types'

export type ExpensePayoutDebitBookingResult =
  | { ok: true; journalEntryId: string }
  | {
      ok: false
      reason:
        | 'order_not_expense_payout'
        | 'transaction_not_open'
        | 'amount_mismatch'
        | 'no_claims'
        | 'no_ledger_account'
        | 'booking_refused'
        | 'booking_failed'
      /** The payout's refusal code. */
      code?: string
    }

export interface BookExpensePayoutDebitArgs {
  /** The order linkOrderToDebit just linked; it is read again before booking. */
  order: Pick<PaymentOrderRow, 'id' | 'company_id'>
  /** Its debit; read again before booking. */
  transaction: Pick<Transaction, 'id'>
  log: Logger
}

export interface ExpensePayoutDebitBooker {
  /** Stable, kebab-case. */
  readonly id: string
  /** The module that owns the payout (lib/modules/manifest.ts). */
  readonly module: ModuleId
  /** Book the order's claims paid against its debit. Never throws: a refusal leaves the row for a person. */
  book(supabase: SupabaseClient, args: BookExpensePayoutDebitArgs): Promise<ExpensePayoutDebitBookingResult>
}
