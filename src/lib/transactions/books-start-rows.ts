/**
 * The Inkorg's start step: whether a company is asked where its books here
 * begin, and the answer "from this day", which sets aside the bank rows from
 * before it. The pure rules are in lib/transactions/books-start-date.ts.
 *
 * The step is for a company that has connected its bank and booked nothing
 * here: no verifikat of its own (lib/bookkeeping/own-entries.ts) and no books
 * from a previous system (whereMigrationImportInPlace). Once either exists,
 * where the books start is known, and the rows from before an import are the
 * previous-system rule's (lib/transactions/previous-system-rows.ts). It counts
 * the bank rows only: a feed row (Stripe, a payment feed) starts on the first
 * day the person chose for the feed (lib/bookkeeping/feed-rows.ts).
 *
 * Setting the rows aside is the previous-system mark's selection with the day
 * before the start as its last day (lib/transactions/unlinked-open-rows.ts):
 * open rows linked to nothing get the ignore flag, nothing is booked or
 * deleted, and each row comes back one by one under Alla, Ignorerade. It is
 * refused while the company has books here: a start after a verifikat booked
 * here would set aside rows those books may need, and with imported books the
 * previous-system mark, which first links the rows an imported verifikat
 * fits, is the door.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { fetchFirstOwnEntryDate } from '@/lib/bookkeeping/own-entries'
import { whereMigrationImportInPlace } from '@/lib/bookkeeping/sie-import-in-place'
import { isFeedConnectorRow } from '@/lib/bookkeeping/feed-rows'
import { findUnlinkedOpenRows, ignoreUnlinkedOpenRows } from '@/lib/transactions/unlinked-open-rows'
import { lastDayBeforeStart, startStepShows, type StartStep } from '@/lib/transactions/books-start-date'
import type { UserUiState } from '@/types'

const HIDDEN: StartStep = { show: false, count: 0, first_date: null, last_date: null }

/** Whether the company has books here: a verifikat of its own, or the previous system's books imported. Throws on a failed read. */
async function booksHere(supabase: SupabaseClient, companyId: string): Promise<{ own: boolean; previousSystem: boolean }> {
  const [firstOwn, { data: migration, error }] = await Promise.all([
    fetchFirstOwnEntryDate(supabase, companyId),
    whereMigrationImportInPlace(supabase.from('sie_imports').select('id').eq('company_id', companyId))
      .limit(1)
      .maybeSingle(),
  ])
  if (error) throw dbError(error, 'migration import read failed')
  return { own: firstOwn !== null, previousSystem: migration !== null }
}

/** Whether this person answered the step for this company. Throws on a failed read. */
async function answeredBy(supabase: SupabaseClient, userId: string, companyId: string): Promise<boolean> {
  const { data, error } = await supabase.from('user_preferences').select('ui_state').eq('user_id', userId).maybeSingle()
  if (error) throw dbError(error, 'user preferences read failed')
  const state = ((data as { ui_state?: UserUiState | null } | null)?.ui_state ?? {}) as UserUiState
  return Boolean(state.inkorg_start_answered?.[companyId])
}

/**
 * Whether the start step shows for this person and company, with the open
 * bank rows it names. Read only; throws on a failed read.
 */
export async function readStartStep(
  supabase: SupabaseClient,
  companyId: string,
  options: { userId: string; today: string },
): Promise<StartStep> {
  const [answered, here] = await Promise.all([
    answeredBy(supabase, options.userId, companyId),
    booksHere(supabase, companyId),
  ])
  if (answered || here.own || here.previousSystem) return HIDDEN

  const open = (await fetchAllRows<{ id: string; date: string; import_source: string | null }>(({ from, to }) =>
    supabase
      .from('open_bank_rows')
      .select('id, date, import_source')
      .eq('company_id', companyId)
      .order('date', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to),
  )).filter((row) => !isFeedConnectorRow(row))
  const firstOpenDate = open[0]?.date ?? null
  const show = startStepShows({ answered, ownVerifikat: here.own, previousSystemBooks: here.previousSystem, firstOpenDate }, options.today)
  if (!show) return HIDDEN
  return { show, count: open.length, first_date: firstOpenDate, last_date: open[open.length - 1].date }
}

export type BooksStartOutcome =
  /** transaction_ids: the rows set aside. */
  | { ok: true; start_date: string; transaction_ids: string[] }
  /** own_verifikat: the company has booked here. previous_system: its previous system's books are imported. */
  | { ok: false; reason: 'own_verifikat' | 'previous_system' }

/**
 * The books here start on `startDate`: the open bank rows dated before it
 * that are linked to nothing get the ignore flag (feed rows left out).
 * Refused while the company has books here. The date is checked by the
 * caller (booksStartDateIssue). Throws on a database failure; rows written
 * by an earlier chunk stay written, and a retry skips them.
 */
export async function startBooksAt(supabase: SupabaseClient, companyId: string, startDate: string): Promise<BooksStartOutcome> {
  const here = await booksHere(supabase, companyId)
  if (here.own) return { ok: false, reason: 'own_verifikat' }
  if (here.previousSystem) return { ok: false, reason: 'previous_system' }
  const through = lastDayBeforeStart(startDate)
  const rows = (await findUnlinkedOpenRows(supabase, companyId, through)).filter((row) => !isFeedConnectorRow(row))
  const written = await ignoreUnlinkedOpenRows(supabase, companyId, through, rows.map((row) => row.id))
  return { ok: true, start_date: startDate, transaction_ids: written }
}
