/**
 * The question before a bank row is booked by category into a momsperiod
 * whose declaration is already filed.
 *
 * A typed verifikat is asked by the confirm-before-posting guard
 * (lib/bookkeeping/voucher-warnings-guard.ts). A category booking has no
 * typed lines to guard: the lines are built from the category when the row
 * is booked. So the dashboard's categorize door builds them first, with the
 * booking's own dry run, and asks the VAT block's one check
 * (lib/vat/voucher-filed-period-warning.ts) about them: the same answer the
 * staged proposal of this booking carries over MCP
 * (lib/pending-operations/filed-vat-note.ts).
 *
 * The cheap question comes first: the row's date against the filing record.
 * Only a row dated in a filed period pays for the dry run, and only a
 * booking that moves a ruta of that period is asked about.
 *
 * Inkorgen's "Bokför valda" books each underlag against its bank row through
 * the same categorize core and asks the same question per underlag
 * (bulkBookMatchedInboxItems hands its own booking options in). A new
 * samlingsverifikat is asked in ./filed-vat-bulk-book.ts.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { VoucherWarning } from '@/lib/bookkeeping/voucher-plausibility'
import type { Logger } from '@/lib/logger'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { filedVatPeriodsOfDates } from '@/lib/vat/filed-period-for-date'
import { filedPeriodVoucherWarning, type FiledPeriodWarningSubject } from '@/lib/vat/voucher-filed-period-warning'
import { categorizeBookingLines, type CategorizeBookingLinesOptions } from './categorize-booking-lines'
import type { CategorizeInput } from './categorize-core'

/**
 * The warning the person has to confirm before the row is booked, or null:
 * the row is not dated in a filed period, the booking would post nothing or
 * be refused anyway (the booking itself then says why), or its lines move no
 * ruta of the filed period. A check that cannot be made is null too, logged:
 * it never stops a booking a person or an integration asked for. The
 * autopilot asks with filedPeriodOfCategorize.
 *
 * `options` are the booking's own (the dry run must build the lines the
 * booking will post), plus what the text speaks of: a bank row by default.
 */
export async function filedPeriodCategorizeWarning(
  supabase: SupabaseClient,
  userId: string,
  companyId: string,
  transactionId: string,
  booking: CategorizeInput,
  options: CategorizeBookingLinesOptions & { subject?: FiledPeriodWarningSubject },
): Promise<VoucherWarning | null> {
  try {
    const asked = await filedPeriodOfCategorize(supabase, userId, companyId, transactionId, booking, options)
    return asked === 'no_lines' ? null : asked
  } catch (err) {
    options.log.warn('filed VAT period check failed before a category booking (continuing)', {
      transactionId,
      error: err instanceof Error ? err.message : String(err),
    })
    return null
  }
}

/**
 * The same warning, for a caller that must not book when it cannot be read: a
 * failed check throws, and a row dated in a filed period whose dry run gives
 * no lines (refused, or nothing to post) is 'no_lines', not a no.
 */
export async function filedPeriodOfCategorize(
  supabase: SupabaseClient,
  userId: string,
  companyId: string,
  transactionId: string,
  booking: CategorizeInput,
  options: CategorizeBookingLinesOptions & { subject?: FiledPeriodWarningSubject },
): Promise<VoucherWarning | 'no_lines' | null> {
  const { subject = 'bank_row', ...bookingOptions } = options
  const { data: row, error } = await supabase
    .from('transactions')
    .select('date')
    .eq('id', transactionId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) throw new Error(error.message)
  const date = (row as { date?: unknown } | null)?.date
  if (typeof date !== 'string') return null

  const filed = await filedVatPeriodsOfDates(supabase, companyId, [date])
  if (!filed.has(date)) return null

  const lines = await categorizeBookingLines(supabase, userId, companyId, transactionId, booking, bookingOptions)
  if (!lines) return 'no_lines'
  return filedPeriodVoucherWarning(supabase, companyId, { entry_date: date, lines }, subject)
}

/**
 * The rows of a list that are dated in a filed momsperiod, in one read of
 * their dates and one of the filing record: a door that books many rows asks
 * filedPeriodCategorizeWarning of these only, instead of reading each row's
 * date and the record again per row. A read that fails is logged and names
 * none: the question never stops a booking.
 */
export async function transactionsInFiledVatPeriods(
  supabase: SupabaseClient,
  companyId: string,
  transactionIds: readonly string[],
  log: Pick<Logger, 'warn'>,
): Promise<Set<string>> {
  if (transactionIds.length === 0) return new Set()
  try {
    const rows = await readInSlices<{ id: string; date: string | null }>(transactionIds, (slice) =>
      supabase.from('transactions').select('id, date').in('id', slice).eq('company_id', companyId),
    )
    if (rows.error) throw new Error(rows.error.message)
    const dated = rows.data.filter((row): row is { id: string; date: string } => typeof row.date === 'string')
    const filed = await filedVatPeriodsOfDates(supabase, companyId, dated.map((row) => row.date))
    return new Set(dated.filter((row) => filed.has(row.date)).map((row) => row.id))
  } catch (err) {
    log.warn('filed VAT period check failed before booking rows (continuing)', {
      count: transactionIds.length,
      error: err instanceof Error ? err.message : String(err),
    })
    return new Set()
  }
}
