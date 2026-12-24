import type { SupabaseClient } from '@supabase/supabase-js'
import {
  fetchEntriesWithAccountLines,
  fetchEntryLines,
  fetchLinesByEntryIds,
  type EntryLinesQuery,
} from '@/lib/bookkeeping/entry-lines'
import { addDaysIso } from '@/lib/dates/iso'
import { findImportedStornoPairs, isLinkedStorno, type EntryForCancellation } from '@/lib/bookkeeping/imported-storno-pairs'
import { createLogger } from '@/lib/logger'
import type { SkattekontoLedgerAccount } from './skattekonto-account'

export { findImportedStornoPairs, type EntryForCancellation }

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
 *      verifikat with no link between them, told by their content
 *      (findImportedStornoPairs, lib/bookkeeping/imported-storno-pairs.ts).
 *
 * Nothing here writes to the ledger. The set filters match candidates, and
 * the skattekonto reconciliation settles the imported pairs the way it
 * settles an in-app storno pair (lib/reconciliation/skattekonto-reconciliation.ts).
 */

/** How far outside the candidate window the loader looks for the other half of a pair. */
export const CANCELLATION_LOOKAROUND_DAYS = 31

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
