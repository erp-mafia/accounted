import type { SupabaseClient } from '@supabase/supabase-js'
import { addDaysIso } from '@/lib/dates/iso'
import type { Logger } from '@/lib/logger'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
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
 */

/** Days either side of the expense's date one occasion's receipts may carry. */
const OCCASION_DAYS = 1

/** Statuses of expenses that are, or may become, a verifikat: rejected ones are back at the provider. */
const LIVE_STATUSES = ['ready', 'review', 'booked']

type SameDayRow = { id: string; status: string; journal_entry_id: string | null; expense: Pick<SpendExpenseModel, 'lines' | 'person'> | null }

function isRepresentation(expense: Pick<SpendExpenseModel, 'lines'> | null | undefined): boolean {
  return (expense?.lines ?? []).some((line) => line.account !== null && REPRESENTATION_ACCOUNTS.has(line.account))
}

/**
 * The other representation expenses of the card holder dated within
 * OCCASION_DAYS of the expense, in id order, each with the verifikat that books it while that
 * stands (posted, not reversed); empty when the expense names nobody (then
 * nothing ties two receipts to one person). 'failed' when they could not be
 * read.
 */
export async function sameDayRepresentation(
  supabase: SupabaseClient,
  companyId: string,
  item: { id: string; expense_date: string; person_name: string | null; expense: Pick<SpendExpenseModel, 'lines' | 'person'> },
  log?: Logger,
): Promise<SpendSameDayRepresentation[] | 'failed'> {
  const person = item.person_name
  if (!person || !isRepresentation(item.expense)) return []
  let rows: SameDayRow[]
  try {
    rows = await fetchAllRows<SameDayRow>(({ from, to }) =>
      supabase
        .from('spend_items')
        .select('id, status, journal_entry_id, expense')
        .eq('company_id', companyId)
        .gte('expense_date', addDaysIso(item.expense_date, -OCCASION_DAYS))
        .lte('expense_date', addDaysIso(item.expense_date, OCCASION_DAYS))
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
  const same = rows
    .filter((row) => isRepresentation(row.expense))
    // Two people of one name: the provider's reference for each tells them apart.
    .filter((row) => !ref || !row.expense?.person?.ref || row.expense.person.ref === ref)

  // The verifikat a booked one stands on: it deducted on its own, so it is
  // named, and reversed before the meal's receipts are booked together.
  const entryIds = same.flatMap((row) => (row.journal_entry_id ? [row.journal_entry_id] : []))
  const standing = new Map<string, { voucher_series: string | null; voucher_number: number }>()
  if (entryIds.length > 0) {
    const { data, error } = await supabase
      .from('journal_entries')
      .select('id, status, voucher_series, voucher_number')
      .eq('company_id', companyId)
      .in('id', entryIds)
    if (error) {
      log?.error('spend same-day representation verifikat read failed', error, { itemId: item.id })
      return 'failed'
    }
    const entries = (data ?? []) as Array<{ id: string; status: string; voucher_series: string | null; voucher_number: number | null }>
    for (const entry of entries) {
      if (entry.status === 'posted' && entry.voucher_number) {
        standing.set(entry.id, { voucher_series: entry.voucher_series, voucher_number: entry.voucher_number })
      }
    }
  }
  return same.map((row) => {
    const voucher = row.journal_entry_id ? standing.get(row.journal_entry_id) : undefined
    return {
      item_id: row.id,
      status: row.journal_entry_id ? 'booked' : row.status,
      journal_entry_id: row.journal_entry_id,
      voucher_series: voucher?.voucher_series ?? null,
      voucher_number: voucher?.voucher_number ?? null,
    }
  })
}
