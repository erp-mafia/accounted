/**
 * The lines a bank row's category booking would post, for a question asked
 * before the row is booked (./filed-vat-categorize.ts,
 * ./personbil-vat-booking.ts). A category booking has no typed lines: the
 * booking's own dry run builds them.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { PlausibilityLine } from '@/lib/bookkeeping/voucher-plausibility'
import type { Logger } from '@/lib/logger'
import { dbError } from '@/lib/errors/db-error'
import { categorizeTransaction, type CategorizeInput, type CategorizeOptions } from './categorize-core'

/** The booking's own options: the dry run must build the lines the booking will post. */
export type CategorizeBookingLinesOptions = Omit<CategorizeOptions, 'dryRun' | 'log'> & { log: Logger }

/**
 * Null when the booking would post nothing or be refused anyway: the booking
 * itself then says why. A read that failed for a moment throws, since the
 * question could not be asked.
 */
export async function categorizeBookingLines(
  supabase: SupabaseClient,
  userId: string,
  companyId: string,
  transactionId: string,
  booking: CategorizeInput,
  options: CategorizeBookingLinesOptions,
): Promise<PlausibilityLine[] | null> {
  const dry = await categorizeTransaction(supabase, userId, companyId, transactionId, booking, { ...options, dryRun: true })
  if (!dry.ok && dry.code === 'TRANSIENT_ERROR') throw dbError(dry.cause, 'Dry run read failed')
  if (!dry.ok || !dry.dryRun || !dry.preview.would_create_journal_entry) return null
  return dry.preview.lines.map((line) => ({
    account_number: line.account_number,
    debit_amount: Number(line.debit_amount) || 0,
    credit_amount: Number(line.credit_amount) || 0,
  }))
}
