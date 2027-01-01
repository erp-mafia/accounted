import type { SupabaseClient } from '@supabase/supabase-js'
import type { McpResource } from './types'
import { fiscalYearToOpen } from '@/lib/bookkeeping/next-fiscal-year'
import type { FiscalYearRange } from '@/lib/bookkeeping/suggest-fiscal-period'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { dbError } from '@/lib/errors/db-error'

/**
 * For a today no räkenskapsår covers: the year the connection's first booking
 * in it opens (fiscalYearToOpen), which makes the missing year no blocker, or
 * null where a booking opens none. The invoicing role, which opens it with a
 * customer invoice only, reads no resource (assertMcpResourceAccess).
 */
export async function yearOpenedByFirstBooking(
  supabase: SupabaseClient,
  companyId: string,
  today: string,
): Promise<{ opens_fiscal_year: FiscalYearRange; note: string } | null> {
  const year = await fiscalYearToOpen(supabase, companyId, today)
  if (!year) return null
  return {
    opens_fiscal_year: year,
    note:
      'No fiscal year is opened for today yet. Nothing has to be created first: ' +
      `the first booking dated in the new year (${year.start} to ${year.end}) opens it.`,
  }
}

export const periodActiveResource: McpResource = {
  uri: 'Accounted://period/active',
  name: 'Active Fiscal Period',
  description: 'The fiscal period that the current date falls within: lock state, opening-balance status, retention deadline. Use to check whether new entries can be posted.',
  mimeType: 'application/json',
  // The period, and the company-wide lock from the settings.
  tools: ['gnubok_list_fiscal_periods', 'gnubok_get_company_settings'],
  read: async ({ supabase, companyId }) => {
    const today = todayIsoStockholm()

    const { data: active, error: activeError } = await supabase
      .from('fiscal_periods')
      .select('id, name, period_start, period_end, is_closed, closed_at, locked_at, opening_balances_set, retention_expires_at, opening_balance_entry_id, closing_entry_id, previous_period_id')
      .eq('company_id', companyId)
      .lte('period_start', today)
      .gte('period_end', today)
      .maybeSingle()

    if (activeError && activeError.code !== 'PGRST116') {
      throw dbError(activeError, 'Failed to read active period')
    }

    const { data: settings, error: settingsError } = await supabase
      .from('company_settings')
      .select('bookkeeping_locked_through, auto_lock_period_days')
      .eq('company_id', companyId)
      .maybeSingle()

    // An unread lock date would read as "no company lock" beside can_post_entries.
    if (settingsError) {
      throw dbError(settingsError, 'Failed to read company lock')
    }

    const periodLockedAt = active?.locked_at ?? null
    const isClosed = active?.is_closed ?? null
    const companyLockDate = settings?.bookkeeping_locked_through ?? null

    const opensYear = active ? null : await yearOpenedByFirstBooking(supabase, companyId, today)
    const canPostEntries = active
      ? !isClosed && !periodLockedAt
      : opensYear !== null

    return {
      active_period: active ?? null,
      ...opensYear,
      company_lock: {
        bookkeeping_locked_through: companyLockDate,
        auto_lock_period_days: settings?.auto_lock_period_days ?? null,
      },
      can_post_entries: canPostEntries,
      reason_blocked: !active
        ? opensYear
          ? null
          : 'No fiscal period covers today\'s date'
        : isClosed
          ? 'Active period is closed (status: stängd)'
          : periodLockedAt
            ? 'Active period is locked (status: låst)'
            : null,
    }
  },
}
