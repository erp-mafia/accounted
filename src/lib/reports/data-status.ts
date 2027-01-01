import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { supersededTwins, type TwinCandidate } from '@/lib/cash-accounts/twins'
import { balanceDayIn } from '@/lib/bookkeeping/suggest-fiscal-period'
import { UNBOOKED_BANK_LINES } from '@/lib/composition/unbooked-bank-lines'
import { RECONCILIATION_SIGNOFFS } from '@/lib/composition/reconciliation-signoffs'
import { previousMonthEndIso, todayIsoStockholm } from '@/lib/dates/iso'

const log = createLogger('report-data-status')

/**
 * How far a report's numbers can be trusted, returned next to the numbers.
 *
 * A report tool used to answer "what is our result?" with a bare figure even
 * when half the month's bank rows had no verifikat, the bank feed had not
 * synced for a week, or the company uses kontantmetoden. Agents then rebuilt
 * the figure from raw journal lines or presented a preliminary number as
 * final. Every signal below already existed in a separate tool or resource;
 * this puts them on the report itself, over the report's own date range.
 *
 * Company-wide by design: on a report filtered by dimensions (kostnadsställe,
 * projekt) or an account range, every count still covers the whole company
 * over the date range, not only the filtered slice. An unbooked bank row
 * carries no dimension or account yet, so it cannot be attributed to a slice.
 *
 * Only signals that can change a figure belong here. A missing underlag does
 * not (the verifikat is already in the numbers); it stays in
 * gnubok_vat_close_check, and the attention resource lists the unmatched
 * receipts and unlinked documents.
 */
export interface ReportDataStatus {
  computed_at: string
  /** The date range the counts below cover (the report's effective range). */
  range: { from: string; to: string }
  period: {
    period_id: string
    name: string
    /** State of the range end: closed period, locked (period or company lock date), or open. */
    status: 'open' | 'locked' | 'closed'
    /** YYYY-MM-DD: the date the period was locked, or the company lock date when that is what locks the range. */
    lock_date: string | null
  }
  accounting_method: 'accrual' | 'cash' | null
  /** Bank rows dated in the range with no verifikat (lib/transactions/unbooked.ts). */
  unbooked_transactions: number
  /** Draft journal entries dated in the range: not posted, not in the figures. */
  draft_entries: number
  bank: {
    /** 'active': at least one live connection; 'stopped': only error or expired ones; null: no feed. */
    feed_status: 'active' | 'stopped' | null
    /**
     * active: the OLDEST last sync among the active connections (the stalest
     * live feed). stopped: the NEWEST among the error/expired ones (where the
     * data ends). null when no such connection ever synced.
     */
    last_sync_at: string | null
    /**
     * True when bank rows the report's range covers are missing: the range
     * reaches past last_sync_at and the feed has stopped, or is active but
     * older than STALE_SYNC_HOURS. The same test as the bank feed caveat, so a
     * screen reading the flag and an agent reading the caveat agree.
     */
    stale: boolean
    /** Earliest sign-off date across the company's bank accounts; null when any is unsigned or there are none. */
    reconciled_through: string | null
  }
  /** True when the figures can still change: open range, unbooked rows or drafts. */
  preliminary: boolean
  /** Short sentences for the agent to draw on; mention the ones relevant to the question. */
  caveats: string[]
}

export type ReportDataStatusResult = ReportDataStatus | { unavailable: true; reason: string }

/** An active bank feed older than this is called out when the range reaches past it. */
const STALE_SYNC_HOURS = 36

/** Connection states that feed or used to feed the ledger; revoked and pending_selection never count. */
const FEED_STATUSES = ['active', 'error', 'expired']

interface Options {
  periodId: string
  /** Inclusive range start; defaults to the period start. */
  fromDate?: string
  /** Inclusive range end; defaults to the period end. */
  toDate?: string
  now?: Date
}

/**
 * Build the data status for a report over [fromDate, toDate] inside a fiscal
 * period. Never throws: a report must still answer when a trust signal cannot
 * be read, so a failure comes back as { unavailable: true, reason }.
 */
export async function buildReportDataStatus(
  supabase: SupabaseClient,
  companyId: string,
  options: Options,
): Promise<ReportDataStatusResult> {
  try {
    return await build(supabase, companyId, options)
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    log.warn('report data status unavailable', { companyId, reason })
    return { unavailable: true, reason }
  }
}

/**
 * The data status of a range that is not a fiscal period's own, such as a
 * momsperiod: buildReportDataStatus over the range, on the fiscal period that
 * holds its last day. Null when no fiscal period holds the whole range (a
 * quarter across a räkenskapsår boundary, dates before the first year): no
 * one period's state describes it. Never throws, like buildReportDataStatus.
 */
export async function buildRangeDataStatus(
  supabase: SupabaseClient,
  companyId: string,
  range: { from: string; to: string },
  now?: Date,
): Promise<ReportDataStatusResult | null> {
  let period: { id: string; period_start: string } | undefined
  try {
    const { data, error } = await supabase
      .from('fiscal_periods')
      .select('id, period_start')
      .eq('company_id', companyId)
      .lte('period_start', range.to)
      .gte('period_end', range.to)
      .order('period_start', { ascending: false })
      .limit(1)
    if (error) throw new Error(`fiscal period read failed: ${error.message}`)
    period = ((data ?? []) as Array<{ id: string; period_start: string }>)[0]
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    log.warn('report data status unavailable', { companyId, reason })
    return { unavailable: true, reason }
  }
  if (!period || range.from < period.period_start) return null
  return buildReportDataStatus(supabase, companyId, {
    periodId: period.id,
    fromDate: range.from,
    toDate: range.to,
    ...(now ? { now } : {}),
  })
}

async function build(
  supabase: SupabaseClient,
  companyId: string,
  options: Options,
): Promise<ReportDataStatus> {
  const now = options.now ?? new Date()

  const [periodRes, settingsRes] = await Promise.all([
    supabase
      .from('fiscal_periods')
      .select('id, name, period_start, period_end, is_closed, locked_at')
      .eq('company_id', companyId)
      .eq('id', options.periodId)
      .single(),
    supabase
      .from('company_settings')
      .select('accounting_method, bookkeeping_locked_through')
      .eq('company_id', companyId)
      .maybeSingle(),
  ])
  if (periodRes.error || !periodRes.data) {
    throw new Error(`fiscal period read failed: ${periodRes.error?.message ?? 'not found'}`)
  }
  if (settingsRes.error) throw new Error(`company settings read failed: ${settingsRes.error.message}`)

  const period = periodRes.data as {
    id: string
    name: string
    period_start: string
    period_end: string
    is_closed: boolean | null
    locked_at: string | null
  }
  const settings = (settingsRes.data ?? null) as {
    accounting_method?: string | null
    bookkeeping_locked_through?: string | null
  } | null
  const from = options.fromDate ?? period.period_start
  const to = options.toDate ?? period.period_end

  const [unbooked, draftsRes, feedRes, recon] = await Promise.all([
    UNBOOKED_BANK_LINES.count(supabase, companyId, { fromDate: from, toDate: to }),
    supabase
      .from('journal_entries')
      .select('id', { count: 'exact', head: true })
      .eq('company_id', companyId)
      .eq('status', 'draft')
      .gte('entry_date', from)
      .lte('entry_date', to),
    supabase
      .from('bank_connections')
      .select('status, last_synced_at')
      .eq('company_id', companyId)
      .in('status', FEED_STATUSES),
    bankReconciliation(supabase, companyId),
  ])
  if (draftsRes.error) throw new Error(`draft entry count failed: ${draftsRes.error.message}`)
  if (feedRes.error) throw new Error(`bank connection read failed: ${feedRes.error.message}`)

  const lockThrough = settings?.bookkeeping_locked_through ?? null
  // A balance asked for after the last recorded year has a range that runs past
  // the period; what the period holds is dated on its last day at the latest.
  const lastDay = balanceDayIn(period, to)
  let status: ReportDataStatus['period']['status'] = 'open'
  let lockDate: string | null = null
  if (period.is_closed) {
    status = 'closed'
    lockDate = isoDate(period.locked_at)
  } else if (period.locked_at) {
    status = 'locked'
    lockDate = isoDate(period.locked_at)
  } else if (lockThrough && lockThrough >= lastDay) {
    status = 'locked'
    lockDate = isoDate(lockThrough)
  }

  const method = settings?.accounting_method === 'cash' || settings?.accounting_method === 'accrual'
    ? settings.accounting_method
    : null
  const drafts = draftsRes.count ?? 0
  const feed = bankFeed((feedRes.data ?? []) as Array<{ status: string; last_synced_at: string | null }>)

  const caveats: string[] = []
  if (status === 'open') {
    caveats.push(`Period ${period.name} is open: these figures can still change.`)
  }
  if (unbooked.total > 0) {
    caveats.push(`${unbooked.total} bank transaction(s) dated ${from} to ${to} have no verifikat yet, so they are not in these figures.`)
  }
  if (drafts > 0) {
    caveats.push(`${drafts} draft entr${drafts === 1 ? 'y' : 'ies'} in the range are not posted and not included.`)
  }
  if (method === 'cash') {
    // True for every report: the income statement leaves year-end entries out
    // while other reports include them, so "unpaid invoices are (not) in these
    // figures" would be wrong for one of them.
    caveats.push('Cash method (kontantmetoden): invoices are booked when paid; unpaid customer and supplier invoices enter the books only through the year-end (bokslut) entries.')
  }
  const bankStale = isFeedStale(feed, to, now)
  if (bankStale && feed.lastSyncAt) {
    const syncDate = feed.lastSyncAt.slice(0, 10)
    caveats.push(
      feed.status === 'stopped'
        ? `The bank feed has stopped syncing (last synced ${syncDate}): transactions after that date are not imported unless added another way.`
        : `A bank feed last synced ${syncDate}: its transactions after that date are not imported yet.`,
    )
  }
  // Only for companies that sign off reconciliations at all (the adoption
  // gate countReconciliationDue uses): about 97% of companies with a bank
  // account never have, and a caveat on every answer would be noise. The
  // expected sign-off date is capped at the last month end before today, so a
  // current-year report is not measured against a period end in the future.
  if (recon.adopted && recon.hasBankAccounts) {
    const lastMonthEnd = previousMonthEndIso(todayIsoStockholm(now))
    const expectedThrough = to < lastMonthEnd ? to : lastMonthEnd
    if (recon.reconciledThrough === null) {
      caveats.push('At least one bank account has no reconciliation sign-off.')
    } else if (recon.reconciledThrough < expectedThrough) {
      caveats.push(`Bank reconciliation is signed off only through ${recon.reconciledThrough}.`)
    }
  }

  return {
    computed_at: now.toISOString(),
    range: { from, to },
    period: { period_id: period.id, name: period.name, status, lock_date: lockDate },
    accounting_method: method,
    unbooked_transactions: unbooked.total,
    draft_entries: drafts,
    bank: {
      feed_status: feed.status,
      last_sync_at: feed.lastSyncAt,
      stale: bankStale,
      reconciled_through: recon.reconciledThrough,
    },
    preliminary: status === 'open' || unbooked.total > 0 || drafts > 0,
    caveats,
  }
}

/**
 * The bank feed the figures depend on. With any active connection, the
 * stalest active one decides (it is what leaves rows out). With none, an
 * error or expired connection is a feed that stopped: its newest sync is
 * where the imported data ends. Revoked and pending_selection connections
 * are not read at all (FEED_STATUSES).
 */
function bankFeed(rows: Array<{ status: string; last_synced_at: string | null }>): {
  status: 'active' | 'stopped' | null
  lastSyncAt: string | null
} {
  const syncTimes = (group: typeof rows) =>
    group
      .map((r) => r.last_synced_at)
      .filter((t): t is string => typeof t === 'string')
      .sort((a, b) => Date.parse(a) - Date.parse(b))
  const active = rows.filter((r) => r.status === 'active')
  if (active.length > 0) return { status: 'active', lastSyncAt: syncTimes(active)[0] ?? null }
  const stopped = rows.filter((r) => r.status === 'error' || r.status === 'expired')
  if (stopped.length > 0) {
    const times = syncTimes(stopped)
    return { status: 'stopped', lastSyncAt: times[times.length - 1] ?? null }
  }
  return { status: null, lastSyncAt: null }
}

/**
 * Whether the feed leaves rows out of a range ending `to`: only when the range
 * reaches past the last sync. A stopped feed is stale by definition from
 * there; an active one once its last sync is older than STALE_SYNC_HOURS. A
 * feed that never synced has no date to measure from and is not called stale.
 */
function isFeedStale(
  feed: { status: 'active' | 'stopped' | null; lastSyncAt: string | null },
  to: string,
  now: Date,
): boolean {
  if (!feed.lastSyncAt || to < feed.lastSyncAt.slice(0, 10)) return false
  if (feed.status === 'stopped') return true
  return (now.getTime() - Date.parse(feed.lastSyncAt)) / 3_600_000 > STALE_SYNC_HOURS
}

/** YYYY-MM-DD from a date or a timestamp (the UTC date of a timestamptz string). */
function isoDate(value: string | null): string | null {
  return value ? value.slice(0, 10) : null
}

/**
 * Reconciliation state of the company's enabled bank accounts:
 *   reconciledThrough: earliest active sign-off date across the live accounts
 *     (reconnect duplicates on the same IBAN + currency count once, the newest
 *     row, as on the Avstämning rail); null when any is unsigned or there are none.
 *   adopted: the company has at least one active sign-off on any account.
 */
async function bankReconciliation(
  supabase: SupabaseClient,
  companyId: string,
): Promise<{ reconciledThrough: string | null; hasBankAccounts: boolean; adopted: boolean }> {
  const [accountsRes, signoffs] = await Promise.all([
    supabase
      .from('cash_accounts')
      .select('id, iban, currency, ledger_account, is_primary, created_at')
      .eq('company_id', companyId)
      .eq('enabled', true),
    RECONCILIATION_SIGNOFFS.latest(supabase, companyId),
  ])
  if (accountsRes.error) throw new Error(`cash account read failed: ${accountsRes.error.message}`)
  const accounts = (accountsRes.data ?? []) as Array<TwinCandidate & { iban: string | null; currency: string | null }>
  const adopted = signoffs.size > 0
  if (accounts.length === 0) return { reconciledThrough: null, hasBankAccounts: false, adopted }

  const twins = await supersededTwins(supabase, companyId, accounts)
  const live = accounts.filter((a) => !twins.has(a.id)).map((a) => a.id)

  let earliest: string | null = null
  for (const id of live) {
    const through = signoffs.get(RECONCILIATION_SIGNOFFS.bankAccountKey(id))?.through_date ?? null
    if (!through) return { reconciledThrough: null, hasBankAccounts: true, adopted }
    if (earliest === null || through < earliest) earliest = through
  }
  return { reconciledThrough: earliest, hasBankAccounts: true, adopted }
}
