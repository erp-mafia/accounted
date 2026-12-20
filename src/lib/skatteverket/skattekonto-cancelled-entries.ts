import type { SupabaseClient } from '@supabase/supabase-js'
import {
  fetchEntriesWithAccountLines,
  fetchEntryLines,
  fetchLinesByEntryIds,
  type EntryLinesQuery,
} from '@/lib/bookkeeping/entry-lines'
import { addDaysIso } from '@/lib/dates/iso'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { createLogger } from '@/lib/logger'
import type { SkattekontoLedgerAccount } from './skattekonto-account'

const log = createLogger('skattekonto-cancelled-entries')

/**
 * Verifikat that are economically cancelled and must never be proposed as the
 * ledger side of a Skatteverket event (crm#128).
 *
 * Two shapes exist in the ledger:
 *
 *   1. In-app storno (lib/core/bookkeeping/storno-service.ts): the original
 *      gets status 'reversed' + reversed_by_id, the storno entry is posted
 *      with reverses_id. Both carry a 1630 line; neither is an SKV event.
 *   2. Imported storno (SIE from another system): two ordinary posted
 *      verifikat with no link between them, where the second has exactly the
 *      opposite amount on exactly the same accounts. Detected by content: the
 *      per-account nets mirror each other AND the pair is anchored by either
 *      the same entry date or the correcting voucher naming the original
 *      ("Korrigering av ver.nr. A177"). The anchor keeps a real payment and a
 *      later refund of the same amount (also a mirror) out of this set.
 *
 * Nothing here writes to the ledger. The set filters match candidates, and
 * the skattekonto reconciliation settles the imported pairs the way it
 * settles an in-app storno pair (lib/reconciliation/skattekonto-reconciliation.ts).
 */

export interface EntryForCancellation {
  id: string
  entry_date: string
  status: 'draft' | 'posted' | 'reversed' | string
  voucher_series?: string | null
  voucher_number?: number | null
  description?: string | null
  source_type?: string | null
  reverses_id?: string | null
  reversed_by_id?: string | null
  lines: Array<{
    account_number: string
    debit_amount: number | string | null
    credit_amount: number | string | null
  }>
}

/** How far outside the candidate window the loader looks for the other half of a pair. */
export const CANCELLATION_LOOKAROUND_DAYS = 31

function signature(entry: EntryForCancellation, negate: boolean): string {
  const net = new Map<string, number>()
  for (const l of entry.lines) {
    const ore =
      Math.round(Number(l.debit_amount || 0) * 100) - Math.round(Number(l.credit_amount || 0) * 100)
    net.set(l.account_number, (net.get(l.account_number) ?? 0) + ore)
  }
  return Array.from(net.entries())
    .filter(([, v]) => v !== 0)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([acc, v]) => `${acc}:${negate ? -v : v}`)
    .join('|')
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Does `text` name the voucher (series + number, e.g. "A177") as a whole
 * token? A row without a series is shown as series A (formatVoucher), so a
 * correction typed from the screen says "A177"; an imported text from a
 * system without series says "177". Both name it.
 */
function namesVoucher(text: string | null | undefined, entry: EntryForCancellation): boolean {
  if (!text || !entry.voucher_number) return false
  const refs = [formatVoucher(entry)]
  if (!entry.voucher_series) refs.push(String(entry.voucher_number))
  return refs.some((ref) => new RegExp(`(^|[^0-9A-Za-z])${escapeRegExp(ref)}($|[^0-9A-Za-z])`, 'i').test(text))
}

function anchored(a: EntryForCancellation, b: EntryForCancellation): boolean {
  return (
    a.entry_date === b.entry_date ||
    namesVoucher(b.description, a) ||
    namesVoucher(a.description, b)
  )
}

/** In-app storno shape (1 in the module comment): the link fields say it. */
function isLinkedStorno(e: EntryForCancellation): boolean {
  return e.status === 'reversed' || !!e.reverses_id || !!e.reversed_by_id
}

/**
 * Ids of entries that are cancelled (see the module comment). Pure: pass
 * every entry with ALL its lines (not only 1630), both halves of a pair
 * included. Content pairs are formed one to one, in date then voucher order,
 * so two identical bookings with one storno only lose one of them.
 */
export function findCancelledEntryIds(entries: EntryForCancellation[]): Set<string> {
  const cancelled = new Set<string>()
  for (const e of entries) {
    if (isLinkedStorno(e)) cancelled.add(e.id)
  }
  for (const pair of findImportedStornoPairs(entries)) {
    for (const id of pair) cancelled.add(id)
  }
  return cancelled
}

/**
 * The imported storno pairs (2 in the module comment) among `entries`, each
 * as [earlier, later]. Same input contract and pairing order as
 * findCancelledEntryIds; entries with storno link fields are never paired.
 */
export function findImportedStornoPairs(entries: EntryForCancellation[]): Array<[string, string]> {
  const open = entries
    .filter((e) => e.status === 'posted' && !isLinkedStorno(e))
    .sort(
      (a, b) =>
        (a.entry_date < b.entry_date ? -1 : a.entry_date > b.entry_date ? 1 : 0) ||
        (a.voucher_number ?? 0) - (b.voucher_number ?? 0) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )
  const sig = new Map(open.map((e) => [e.id, signature(e, false)]))
  const neg = new Map(open.map((e) => [e.id, signature(e, true)]))
  const paired = new Set<string>()
  const pairs: Array<[string, string]> = []
  for (let i = 0; i < open.length; i++) {
    const a = open[i]
    if (paired.has(a.id) || !sig.get(a.id)) continue
    for (let j = i + 1; j < open.length; j++) {
      const b = open[j]
      if (paired.has(b.id)) continue
      if (sig.get(b.id) !== neg.get(a.id)) continue
      if (!anchored(a, b)) continue
      paired.add(a.id)
      paired.add(b.id)
      pairs.push([a.id, b.id])
      break
    }
  }
  return pairs
}

interface HeadRow {
  debit_amount: number | string | null
  credit_amount: number | string | null
  journal_entries: Omit<EntryForCancellation, 'lines'>
}

/** A live verifikat on the skattekonto account (loadLiveSkattekontoEntries). */
export interface LiveSkattekontoEntry extends EntryForCancellation {
  status: 'draft' | 'posted'
}

/**
 * The live verifikat touching the skattekonto account (1630, or 2012 for an
 * enskild firma that runs it there) in [from, to], looking
 * CANCELLATION_LOOKAROUND_DAYS further on both sides for the other half of a
 * storno pair, each with ALL its lines. Live is posted or draft: a reversed
 * verifikat is gone, and a cancelled draft (an abandoned or failed booking
 * keeps its lines) never reached the ledger, so neither is the ledger side of
 * an event. Throws on a read failure: callers treat that as "no safe
 * candidates".
 *
 * The booked ones are one call for the few verifikat on the account
 * (fetchEntriesWithAccountLines). Paging them read every verifikat the
 * company has in the window, since only the lines say which account a
 * verifikat is on. The call does not answer reversed_by_id, which only a
 * reversed verifikat has, nor drafts, which are read before it: whatever
 * happens to a draft between the two reads, the call has the last word. It
 * answers one that was posted, and one that was reversed too, which is not
 * live. The other way round a draft posted in between would be in neither
 * answer, and the booking guard would miss it.
 */
export async function loadLiveSkattekontoEntries(
  supabase: SupabaseClient,
  companyId: string,
  from: string,
  to: string,
  account: SkattekontoLedgerAccount,
): Promise<LiveSkattekontoEntry[]> {
  const window = {
    start: addDaysIso(from, -CANCELLATION_LOOKAROUND_DAYS),
    end: addDaysIso(to, CANCELLATION_LOOKAROUND_DAYS),
  }
  const drafts = await readEntriesPaged(supabase, companyId, window, account, ['draft'])
  const booked =
    (await callForBooked(supabase, companyId, window, account)) ??
    (await readEntriesPaged(supabase, companyId, window, account, BOOKED_STATUSES))
  const byId = new Map([...drafts, ...booked].map((e) => [e.id, e]))
  return Array.from(byId.values()).filter((e) => e.status !== 'reversed') as LiveSkattekontoEntry[]
}

const BOOKED_STATUSES = ['posted', 'reversed'] as const

/**
 * The booked verifikat in one call, or null when it did not answer: a
 * database without the function, or any failure. The caller then pages the
 * same verifikat with GET requests, which supabase-js sends again after a
 * dropped connection; a function call it does not.
 */
async function callForBooked(
  supabase: SupabaseClient,
  companyId: string,
  window: { start: string; end: string },
  account: SkattekontoLedgerAccount,
): Promise<EntryForCancellation[] | null> {
  try {
    return await fetchEntriesWithAccountLines(supabase, companyId, {
      ...window,
      accounts: [account],
      statuses: BOOKED_STATUSES,
      allLines: true,
    })
  } catch (err) {
    log.warn('skattekonto verifikat not answered in one call, paging them', {
      companyId,
      error: err instanceof Error ? err.message : String(err),
    })
    return null
  }
}

/**
 * The imported storno pairs among entries touching the skattekonto account in
 * [from, to], with the same lookaround as loadLiveSkattekontoEntries. Throws
 * on a read failure.
 */
export async function loadImportedStornoPairs(
  supabase: SupabaseClient,
  companyId: string,
  from: string,
  to: string,
  account: SkattekontoLedgerAccount,
): Promise<Array<[string, string]>> {
  return findImportedStornoPairs(await loadLiveSkattekontoEntries(supabase, companyId, from, to, account))
}

/** The verifikat of `statuses` on the account, through PostgREST: which they are, then all their lines. */
async function readEntriesPaged(
  supabase: SupabaseClient,
  companyId: string,
  window: { start: string; end: string },
  account: SkattekontoLedgerAccount,
  statuses: readonly string[],
): Promise<EntryForCancellation[]> {
  const heads = await fetchEntryLines<HeadRow>({
    supabase,
    entryColumns:
      'id, entry_date, status, voucher_series, voucher_number, description, source_type, reverses_id, reversed_by_id',
    lineColumns: 'debit_amount, credit_amount',
    filterEntries: (q: EntryLinesQuery) =>
      q
        .eq('company_id', companyId)
        .in('status', [...statuses])
        .gte('entry_date', window.start)
        .lte('entry_date', window.end),
    filterLines: (q: EntryLinesQuery) => q.eq('account_number', account),
  })
  const byId = new Map<string, EntryForCancellation>()
  for (const h of heads) {
    const e = h.journal_entries
    if (e && !byId.has(e.id)) byId.set(e.id, { ...e, lines: [] })
  }
  if (byId.size === 0) return []

  const lines = await fetchLinesByEntryIds<{
    id: string
    journal_entry_id: string
    account_number: string
    debit_amount: number | string | null
    credit_amount: number | string | null
  }>(supabase, Array.from(byId.keys()), 'account_number, debit_amount, credit_amount')
  for (const l of lines) byId.get(l.journal_entry_id)?.lines.push(l)

  return Array.from(byId.values())
}
