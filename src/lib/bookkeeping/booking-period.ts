/**
 * The räkenskapsår a verifikat is booked in, for a door about to book and for
 * the preview of one. findFiscalPeriod only looks a year up; a person's
 * booking dated in the year after the latest one also opens that year
 * (openNextFiscalYear). Every other missing, closed or locked year is
 * answered as before, so a door keeps its own refusal.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { checkPeriodLock, type PeriodLockVerdict } from '@/lib/api/v1/check-period-lock'
import { fiscalYearToOpen, missingYearAt, openNextFiscalYear, type FiscalYearDoor } from '@/lib/bookkeeping/next-fiscal-year'
import { findFiscalPeriod } from './engine'
import type { EntryPreview } from './entry-preview'
import type { FiscalYearRange } from './suggest-fiscal-period'

/** How a verifikat's date is turned into its fiscal period; null refuses the date. */
export type FiscalPeriodLookup = (supabase: SupabaseClient, companyId: string, date: string) => Promise<string | null>

/** The open year a booking goes in, opened first when the booking opens it. Only for a door that books now. */
export const fiscalPeriodForBooking: FiscalPeriodLookup = (supabase, companyId, date) =>
  periodOpenedAt('books', supabase, companyId, date)

/** fiscalPeriodForBooking for the verifikat a customer invoice or its credit note books at issue (FiscalYearDoor). */
export const fiscalPeriodForInvoiceIssue: FiscalPeriodLookup = (supabase, companyId, date) =>
  periodOpenedAt('customer_invoice', supabase, companyId, date)

async function periodOpenedAt(door: FiscalYearDoor, supabase: SupabaseClient, companyId: string, date: string): Promise<string | null> {
  const found = await findFiscalPeriod(supabase, companyId, date)
  if (found) return found
  return (await openNextFiscalYear(supabase, companyId, date, door)) ? findFiscalPeriod(supabase, companyId, date) : null
}

/** fiscalPeriodForBooking without the write: the empty string for a year the booking would open, which has no id yet. */
export const fiscalPeriodForPreview: FiscalPeriodLookup = (supabase, companyId, date) =>
  periodPreviewedAt('books', supabase, companyId, date)

/** fiscalPeriodForPreview for the verifikat fiscalPeriodForInvoiceIssue books. */
export const fiscalPeriodForInvoicePreview: FiscalPeriodLookup = (supabase, companyId, date) =>
  periodPreviewedAt('customer_invoice', supabase, companyId, date)

async function periodPreviewedAt(door: FiscalYearDoor, supabase: SupabaseClient, companyId: string, date: string): Promise<string | null> {
  const found = await findFiscalPeriod(supabase, companyId, date)
  if (found) return found
  const year = await missingYearAt(supabase, companyId, date, door)
  return year === 'recorded' ? findFiscalPeriod(supabase, companyId, date) : year ? '' : null
}

export interface BookingPeriodVerdict extends PeriodLockVerdict {
  /** The year the booking opens; the verdict then carries no `no_fiscal_period`. */
  opens_fiscal_year?: FiscalYearRange
}

/** checkPeriodLock for a date about to be booked on: a year the booking opens is no missing year. Reads only. */
export async function checkBookingPeriod(
  supabase: SupabaseClient,
  companyId: string,
  date: string,
  door: FiscalYearDoor = 'books',
): Promise<BookingPeriodVerdict> {
  const verdict = await checkPeriodLock(supabase, companyId, date)
  if (verdict.reason !== 'no_fiscal_period') return verdict
  const year = await missingYearAt(supabase, companyId, date, door)
  if (year === 'recorded') return checkPeriodLock(supabase, companyId, date)
  return year ? { locked: false, opens_fiscal_year: year } : verdict
}

/** A preview whose verifikat opens its year says which one. */
export async function withOpenedFiscalYear(
  supabase: SupabaseClient,
  companyId: string,
  entry: EntryPreview,
  door: FiscalYearDoor = 'books',
): Promise<EntryPreview> {
  if (entry.fiscal_period_id) return entry
  const year = await fiscalYearToOpen(supabase, companyId, entry.entry_date, door)
  return year ? { ...entry, opens_fiscal_year: year } : entry
}
