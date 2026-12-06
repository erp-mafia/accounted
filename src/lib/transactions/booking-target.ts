/**
 * A `transactions` row as the booking-time duplicate guard's target
 * (lib/transactions/booking-duplicate-detection.ts), built the same way at
 * every booking door. Its own module, apart from the detection, so a test
 * that mocks the detection still builds real targets.
 */
import type { BookingTarget } from '@/lib/transactions/booking-duplicate-detection'

/**
 * The `transactions` columns the guard reads off a row. `currency` stays
 * required for the reason TransactionAmountFields gives: a read that left it
 * out must not pass as SEK.
 */
export type BookingTargetRow = Pick<BookingTarget, 'id' | 'date' | 'amount' | 'currency'> &
  Partial<Omit<BookingTarget, 'id' | 'date' | 'amount' | 'currency' | 'settlement_account'>>

/**
 * The guard's target for a row: the FX trio (`amount` is in `currency`, the
 * ledger legs it is compared against are always SEK), the cash account, the
 * provider identity (idsProveDistinctBookings) and the bank's balance after
 * the row (balancesProveDistinctMovements). A column the read left out is
 * null, which the guard reads as "cannot tell".
 */
export function bookingTargetOf(row: BookingTargetRow): BookingTarget {
  return {
    id: row.id,
    date: row.date,
    amount: row.amount,
    currency: row.currency ?? null,
    amount_sek: row.amount_sek ?? null,
    exchange_rate: row.exchange_rate ?? null,
    cash_account_id: row.cash_account_id ?? null,
    external_id: row.external_id ?? null,
    import_source: row.import_source ?? null,
    bank_connection_id: row.bank_connection_id ?? null,
    provider_transaction_id: row.provider_transaction_id ?? null,
    bank_file_import_id: row.bank_file_import_id ?? null,
    balance_after: row.balance_after ?? null,
  }
}
