import type { SupabaseClient } from '@supabase/supabase-js'
import { periodLockVerdict } from '@/lib/core/bookkeeping/period-status'

/** What decides whether a day can take a verifikat: the company's lock date and its fiscal years. */
export interface PostingCalendar {
  lockedThrough: string | null
  years: Array<{ period_start: string; period_end: string; is_closed: boolean | null; locked_at: string | null }>
}

/** The calendar, each read strictly: a failed read throws, never a guess that nothing is locked. */
export async function readPostingCalendar(supabase: SupabaseClient, companyId: string): Promise<PostingCalendar> {
  const [settings, years] = await Promise.all([
    supabase.from('company_settings').select('bookkeeping_locked_through').eq('company_id', companyId).maybeSingle(),
    supabase.from('fiscal_periods').select('period_start, period_end, is_closed, locked_at').eq('company_id', companyId),
  ])
  if (settings.error) throw new Error(settings.error.message)
  if (years.error) throw new Error(years.error.message)
  return {
    lockedThrough: (settings.data as { bookkeeping_locked_through?: string | null } | null)?.bookkeeping_locked_through ?? null,
    years: (years.data ?? []) as PostingCalendar['years'],
  }
}

/** Whether a verifikat can post on `date`, by the verdict the triggers enforce (periodLockVerdict). */
export function postsOn(calendar: PostingCalendar, date: string): boolean {
  const covering = calendar.years.find((year) => year.period_start <= date && date <= year.period_end) ?? null
  const facts = covering ? { id: 'covering', is_closed: covering.is_closed, locked_at: covering.locked_at } : null
  return periodLockVerdict(date, calendar.lockedThrough, facts).status.status === 'open'
}

/**
 * Where the posting puts a month of a periodisering dated `date`, or null
 * where it refuses it. A date no open fiscal year holds moves a deferral to
 * the first day of the next open year (deferralPosting: findFiscalPeriod,
 * findNextOpenPeriodStart) and leaves an upplupen month pending
 * (accruedPosting); a day behind the lock date or in a locked year is
 * refused by the triggers.
 */
export function monthLanding(calendar: PostingCalendar, date: string, deferral: boolean): string | null {
  // An open year as findFiscalPeriod and findNextOpenPeriodStart read one: is_closed false.
  const open = calendar.years.filter((year) => year.is_closed === false)
  let day = date
  if (!open.some((year) => year.period_start <= day && day <= year.period_end)) {
    const next = deferral
      ? open.filter((year) => year.period_start > day).sort((a, b) => a.period_start.localeCompare(b.period_start))[0]
      : undefined
    if (!next) return null
    day = next.period_start
  }
  return postsOn(calendar, day) ? day : null
}
