import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchLinesByEntryIds } from '@/lib/bookkeeping/entry-lines'
import { liveEntryOf } from '@/lib/core/bookkeeping/correction-chain'
import { addDaysIso } from '@/lib/dates/iso'
import type { Logger } from '@/lib/logger'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import type { SpendSameDayRepresentation } from './evaluate'
import type { SpendExpenseModel } from './types'
import { REPRESENTATION_ACCOUNTS } from './vat-codes'

/**
 * The representation cap is per person and occasion, not per receipt: one
 * meal paid on two receipts is capped on both together, which Kortköp does
 * not do, since it books each expense as its own verifikat. So the other
 * representation expenses of the same card holder from the day before to
 * the day after (a dinner that runs past midnight is paid on two dates) are
 * named beside the one being booked, waiting or booked. With any, the
 * expense books here only once a person confirms it is an occasion of its
 * own; receipts of one meal are booked together, by hand, and one already
 * booked here is reversed with storno first, since it deducted on its own.
 *
 * Which expenses are representation is in the expense, not in a column, so
 * every expense of the card holder in those days is read before any is left
 * out: a cap on the read could miss the one receipt that matters.
 *
 * A booked expense is what its verifikat books now, not what the provider
 * sent: an inline rättelse may have moved its lines to or from a
 * representation account, or its date, and a storno may have put a rättelse
 * in its place, which is the verifikat named. One booked outside these days
 * and dated into them by a rättelse is not found: the read starts from the
 * expense's own date.
 */

/** Days either side of the expense's date one occasion's receipts may carry. */
const OCCASION_DAYS = 1

/** Statuses of expenses that are, or may become, a verifikat: rejected ones are back at the provider. */
const LIVE_STATUSES = ['ready', 'review', 'booked']

type SameDayRow = { id: string; status: string; journal_entry_id: string | null; expense: Pick<SpendExpenseModel, 'lines' | 'person'> | null }

type EntryRow = { id: string; status: string; entry_date: string; voucher_series: string | null; voucher_number: number | null }

/** The verifikat that books an expense now, as the books carry it. */
type StandingEntry = { id: string; entry_date: string; voucher_series: string | null; voucher_number: number | null; representation: boolean }

function isRepresentation(expense: Pick<SpendExpenseModel, 'lines'> | null | undefined): boolean {
  return (expense?.lines ?? []).some((line) => line.account !== null && REPRESENTATION_ACCOUNTS.has(line.account))
}

async function readEntries(supabase: SupabaseClient, companyId: string, ids: string[]): Promise<EntryRow[]> {
  const { data, error } = await readInSlices<EntryRow>(ids, (slice) =>
    supabase.from('journal_entries').select('id, status, entry_date, voucher_series, voucher_number').eq('company_id', companyId).in('id', slice),
  )
  if (error) throw new Error(`spend same-day representation verifikat read failed: ${error.message}`)
  return data
}

/**
 * The verifikat standing for each linked one, by the linked id: itself while
 * posted, or the rättelse a storno put in its place (liveEntryOf), with its
 * date, its voucher and whether its lines book representation now (an inline
 * rättelse replaces the lines of the same verifikat). None for a link that
 * nothing stands for: reversed with no rättelse, or not posted yet. Throws
 * when a read fails.
 */
async function standingEntries(supabase: SupabaseClient, companyId: string, linkIds: string[]): Promise<Map<string, StandingEntry>> {
  const standing = new Map<string, StandingEntry>()
  if (linkIds.length === 0) return standing
  const linked = await readEntries(supabase, companyId, [...new Set(linkIds)])
  const byId = new Map(linked.map((entry) => [entry.id, entry]))
  const standingId = new Map<string, string>()
  for (const entry of linked) {
    if (entry.status === 'posted') standingId.set(entry.id, entry.id)
    else if (entry.status === 'reversed') {
      const live = await liveEntryOf(supabase, companyId, entry.id)
      if ('id' in live) standingId.set(entry.id, live.id)
    }
  }
  const replacing = [...new Set(standingId.values())].filter((id) => !byId.has(id))
  for (const entry of await readEntries(supabase, companyId, replacing)) byId.set(entry.id, entry)
  const ids = [...new Set(standingId.values())]
  const lines = await fetchLinesByEntryIds<{ id: string; journal_entry_id: string; account_number: string }>(supabase, ids, 'id, journal_entry_id, account_number')
  const representation = new Set(lines.filter((line) => REPRESENTATION_ACCOUNTS.has(line.account_number)).map((line) => line.journal_entry_id))
  for (const [linkId, id] of standingId) {
    const entry = byId.get(id)
    if (!entry || entry.status !== 'posted') continue
    standing.set(linkId, {
      id: entry.id,
      entry_date: entry.entry_date,
      voucher_series: entry.voucher_number ? entry.voucher_series : null,
      voucher_number: entry.voucher_number || null,
      representation: representation.has(entry.id),
    })
  }
  return standing
}

/**
 * The other representation expenses of the card holder dated within
 * OCCASION_DAYS of the expense, in id order, each with the verifikat that
 * books it while one stands (posted, or the rättelse in its place); empty
 * when the expense names nobody (then nothing ties two receipts to one
 * person). 'failed' when they could not be read.
 */
export async function sameDayRepresentation(
  supabase: SupabaseClient,
  companyId: string,
  item: { id: string; expense_date: string; person_name: string | null; expense: Pick<SpendExpenseModel, 'lines' | 'person'> },
  log?: Logger,
): Promise<SpendSameDayRepresentation[] | 'failed'> {
  const person = item.person_name
  if (!person || !isRepresentation(item.expense)) return []
  const first = addDaysIso(item.expense_date, -OCCASION_DAYS)
  const last = addDaysIso(item.expense_date, OCCASION_DAYS)
  let rows: SameDayRow[]
  try {
    rows = await fetchAllRows<SameDayRow>(({ from, to }) =>
      supabase
        .from('spend_items')
        .select('id, status, journal_entry_id, expense')
        .eq('company_id', companyId)
        .gte('expense_date', first)
        .lte('expense_date', last)
        .eq('person_name', person)
        .neq('id', item.id)
        .in('status', LIVE_STATUSES)
        .order('id')
        .range(from, to),
    )
  } catch (error) {
    log?.error('spend same-day representation read failed', error as Error, { itemId: item.id })
    return 'failed'
  }
  const ref = item.expense.person?.ref ?? null
  // Two people of one name: the provider's reference for each tells them apart.
  const mine = rows.filter((row) => !ref || !row.expense?.person?.ref || row.expense.person.ref === ref)

  // The verifikat a booked one stands on: it deducted on its own, so it is
  // named, and reversed before the meal's receipts are booked together.
  let standing: Map<string, StandingEntry>
  try {
    standing = await standingEntries(supabase, companyId, mine.flatMap((row) => (row.journal_entry_id ? [row.journal_entry_id] : [])))
  } catch (error) {
    log?.error('spend same-day representation verifikat read failed', error as Error, { itemId: item.id })
    return 'failed'
  }
  return mine.flatMap((row) => {
    const entry = row.journal_entry_id ? standing.get(row.journal_entry_id) : undefined
    const representation = entry ? entry.representation && entry.entry_date >= first && entry.entry_date <= last : isRepresentation(row.expense)
    if (!representation) return []
    return [
      {
        item_id: row.id,
        status: row.journal_entry_id ? 'booked' : row.status,
        journal_entry_id: entry?.id ?? row.journal_entry_id,
        voucher_series: entry?.voucher_series ?? null,
        voucher_number: entry?.voucher_number ?? null,
      },
    ]
  })
}
