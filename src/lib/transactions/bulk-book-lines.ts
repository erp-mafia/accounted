/**
 * The lines a new samlingsverifikat would post, for a question asked before
 * the rows are booked (./filed-vat-bulk-book.ts, ./personbil-vat-booking.ts).
 * A template's lines are not known beforehand: the booking's own dry run
 * builds them, as ./categorize-booking-lines.ts does for one row.
 */
import type { PlausibilityLine } from '@/lib/bookkeeping/voucher-plausibility'
import type { OperationContext } from '@/lib/operations/types'
import { bulkBookTransactions, type BulkBookInput } from './bulk-book'

/** The dry run's answers to a read that failed: no refusal of the booking. */
const READ_FAILED: ReadonlySet<string> = new Set(['UNKNOWN_ERROR', 'BANK_ROW_READ_FAILED', 'BULK_BOOK_RPC_FAILED'])

/**
 * Null when the booking would post nothing or be refused anyway: the booking
 * itself then says why. A read that failed only here throws, since it would
 * let the booking through unasked.
 */
export async function bulkBookLines(ctx: OperationContext, body: BulkBookInput): Promise<PlausibilityLine[] | null> {
  const dry = await bulkBookTransactions(ctx, body, { dryRun: true })
  if (!dry.ok && READ_FAILED.has(dry.code)) throw dry.error instanceof Error ? dry.error : new Error(String(dry.error ?? dry.code))
  return dry.ok && dry.dryRun ? bulkBookPreviewLines(dry.preview) : null
}

/** The lines a dry run's own preview says would be posted; null for a link, which posts nothing. Pure. */
export function bulkBookPreviewLines(preview: Record<string, unknown>): PlausibilityLine[] | null {
  if (preview.mode !== 'create_new' || !Array.isArray(preview.lines)) return null
  return (preview.lines as Array<Record<string, unknown>>).map((line) => ({
    account_number: String(line.account_number),
    debit_amount: Number(line.debit_amount) || 0,
    credit_amount: Number(line.credit_amount) || 0,
  }))
}
