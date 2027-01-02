/**
 * Bank rows the previous system already booked (crm#1954).
 *
 * The case: a company moves to Accounted with SIE files, and the bank
 * connection then fetches history back past the day the old books end. The
 * relink after the import (relink_bank_rows_after_sie_import, the post-import
 * sweep) pairs a row with an imported verifikat when one bank line has its
 * amount. A row the old system booked split (one payment for several supplier
 * invoices, a card settlement, the month's bank fees as several verifikat) has
 * no such line, so it stays among the rows to book although its money is in
 * the imported books. Booking it again books it twice.
 *
 * The cut-off is fetchMigrationCoverageEnd: the entry_date of the newest
 * posted verifikat of a completed SIE import, the omföringsverifikation and
 * any verifikat dated ahead of its import left out. Not sie_imports.fiscal_year_end: a file exported mid-year still
 * declares the whole fiscal year, so that date lies in the future and would
 * take in rows the old system never saw. No completed import, no cut-off,
 * and nothing here applies.
 *
 * The rows: open work (public.open_bank_rows: no live verifikat, not ignored,
 * not private), never triaged, dated on or before the cut-off, and linked to
 * nothing (lib/transactions/unlinked-open-rows.ts, the selection the books
 * start shares): no pointer (a stale one goes to the one-row door, which logs the
 * unlink), no customer or supplier invoice, no pinned underlag or receipt, no
 * voucher link or payment row of any kind, and no proposed match to a
 * verifikat (linking it to the imported verifikat is the better answer, and
 * the review list holds those rows). A booked, linked or later row is never
 * touched. While a completed import's bank sweep has still to run
 * (lib/bookkeeping/sie-bank-sweep-pending.ts), every row it is about to pair
 * reads as open, so there are no rows to mark until it has run.
 *
 * A mailed SIE file (lib/import/sie-mail-proposal.ts) is no previous system:
 * neither its import nor its verifikat set the cut-off or explain a row
 * (imported-entries.ts).
 *
 * A row counts only where the imported books explain it: one to four of the
 * verifikat the cut-off counts, all of one day within the matcher's days of
 * the row, none with a bank row linked, whose lines on the row's bank account
 * add up to it to the öre. The cut-off alone does not say so: it is the newest
 * verifikat of any kind, and a salary verifikat dated weeks after the last
 * booked purchase moved it past rows the old system never saw. Marking those
 * would leave affärshändelser unbooked (BFL 5 kap 1 §).
 *
 * The verifikat are found as the "före din migrering" marker, the booking
 * doors and the reconciliation view find them (detectExplainingVoucherSets).
 * Those only point the verifikat out; this door takes the row off the list, so
 * it asks for more: one day, since amounts picked from a week of verifikat add
 * up to an unrelated row by chance, and no verifikat that is proposed for
 * another row or that a person has turned down for this one, itself or as the
 * supplier invoice it paid. A verifikat explains one row, so every row no
 * verifikat books takes part. Marking stores nothing of which verifikat spoke
 * for the row, so an ignored row holds every one that could have, and a later
 * press does not reuse them when rows have come or gone since. It is worked out
 * from the books as they stand: a verifikat linked to another row or an account
 * moved to another number after the press can free what the row was marked on.
 *
 * A row that does not add up stays to be booked, or to be linked once its
 * account is moved onto the number the old books used
 * (lib/cash-accounts/ledger-suggestions.ts). A row bound to no cash account is
 * read against every bank account, after the rows that have one. A Stripe feed
 * row keeps the company-wide cut-off, as the booking guard reads it
 * (feed-row-coverage.ts: the old system booked that money on other accounts).
 *
 * Marking them is the ignore flag the one-row door sets
 * (lib/transactions/ignore.ts): no verifikat, nothing deleted, a locked
 * period does not block it, and each row comes back one by one under Alla,
 * Ignorerade. Like the bulk ignore (lib/transactions/bulk-ignore.ts) the
 * press leaves one record in the behandlingshistorik
 * (lib/transactions/bulk-ignore-record.ts) and no suggestion_log decision per
 * row: the old system's booking is no verdict on what the row was offered.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'
import { fetchMigrationCoverageEnd } from '@/lib/bookkeeping/migration-coverage-end'
import { hasPendingSIEBankSweep } from '@/lib/bookkeeping/sie-bank-sweep-pending'
import { previousSystemEntries } from '@/lib/bookkeeping/imported-entries'
import { importedVoucherDatedAhead } from '@/lib/bookkeeping/imported-voucher-dated-ahead'
import { isFeedConnectorRow } from '@/lib/bookkeeping/feed-row-coverage'
import { detectExplainingVoucherSets, type ExplainingSetBatchRow } from '@/lib/invoices/duplicate-payment-detection'
import { runUnattendedReconciliationSweep } from '@/lib/reconciliation/unattended-sweep'
import { MATCH_DATE_RANGE_DAYS } from '@/lib/reconciliation/bank-reconciliation'
import { mergeRejectedPairs, readRejectedPairs, readVouchersOfRejectedInvoices } from '@/lib/reconciliation/rejected-pairs'
import { addDaysIso } from '@/lib/dates/iso'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { sumBankRows, type BankRowSum } from '@/lib/transactions/bank-row-sums'
import { findUnlinkedOpenRows, ignoreUnlinkedOpenRows, type UnlinkedOpenRow } from '@/lib/transactions/unlinked-open-rows'

export interface PreviousSystemRows {
  /** The last day the imported books cover; null without a completed SIE import. */
  cutoff: string | null
  /** The rows to mark, oldest first. */
  ids: string[]
  first_date: string | null
  last_date: string | null
  /** What the rows add up to, per currency: named before they are marked. */
  sums: BankRowSum[]
  /** Set while the bank sweep after an import has still to pair rows: none are offered until it has run. */
  relink_pending?: true
  /** The same rows per bank account (cash_account_id; null for rows without one), most first. */
  accounts: Array<{ cash_account_id: string | null; count: number }>
}

/** A row no verifikat books, in the columns the set detector reads. */
interface UnbookedRow extends ExplainingSetBatchRow {
  cash_account_id: string | null
  potential_journal_entry_id: string | null
  is_ignored: boolean
}

/** Twice the matcher's days, the farthest apart two rows can be and still want the same verifikat, and some to spare. */
const COMPETING_DAYS = 14

/**
 * The rows the imported books explain (see the module note). A Stripe feed
 * row passes as before. Throws on a failed read, also one account's in the
 * detector: a row without an account could else take that account's verifikat.
 */
async function rowsTheImportedBooksExplain(
  supabase: SupabaseClient,
  companyId: string,
  rows: UnlinkedOpenRow[],
): Promise<UnlinkedOpenRow[]> {
  const judged = rows.filter((row) => !isFeedConnectorRow(row))
  if (judged.length === 0) return rows
  const { data: accounts, error } = await supabase
    .from('cash_accounts')
    .select('id, ledger_account')
    .eq('company_id', companyId)
  if (error) throw dbError(error, null)
  const ledgers = new Map(
    ((accounts ?? []) as Array<{ id: string; ledger_account: string | null }>).map((a) => [a.id, a.ledger_account || undefined]),
  )
  // The ledger account a row is read against: null is every bank account, undefined none.
  const ledgerOf = (row: { cash_account_id: string | null }) => (row.cash_account_id ? ledgers.get(row.cash_account_id) : null)

  // Not only the rows judged: an ignored or private row and one past the cut-off may be what a verifikat books.
  const unbooked = await fetchAllRows<UnbookedRow>(({ from, to }) =>
    supabase
      .from('unbooked_bank_rows')
      .select('id, date, amount, currency, amount_sek, exchange_rate, cash_account_id, potential_journal_entry_id, is_ignored')
      .eq('company_id', companyId)
      .gte('date', addDaysIso(judged[0].date, -COMPETING_DAYS))
      .lte('date', addDaysIso(judged[judged.length - 1].date, COMPETING_DAYS))
      .order('date', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to),
  )
  // A verifikat proposed for one row explains no other.
  const proposed = new Set(unbooked.map((row) => row.potential_journal_entry_id))

  // Each account is searched on its own, since a transfer is a row on both. A row without one yields
  // to every row that has one, so it needs every account searched.
  const searched = judged.some((row) => !row.cash_account_id) ? unbooked : judged
  const explainedBy = new Map<string, string[]>()
  await Promise.all(
    [...new Set(searched.map(ledgerOf))].map(async (ledger) => {
      if (ledger === undefined) return
      const sets = await detectExplainingVoucherSets(supabase, {
        companyId,
        bankAccountNumber: ledger,
        // An ignored row without an account, or read beside rows without one, may hold a verifikat of any account.
        transactions: unbooked
          .filter((row) => ledgerOf(row) === ledger || (row.is_ignored && (ledger === null || ledgerOf(row) === null)))
          .map((row) => ({ ...row, set_aside: row.is_ignored })),
        oneDayWithin: MATCH_DATE_RANGE_DAYS,
        throwOnFailure: true,
      })
      for (const [rowId, set] of sets) explainedBy.set(rowId, set.vouchers.map((voucher) => voucher.journal_entry_id))
    }),
  )

  // The verifikat the cut-off counts: not one booked here, and none dated ahead of its import.
  const explained = judged.map((row) => row.id).filter((id) => explainedBy.has(id))
  const [{ data: imported, error: importedError }, turnedDownVouchers, turnedDownInvoices] = await Promise.all([
    readInSlices<{ id: string; entry_date: string; created_at: string | null }>(
      [...new Set([...explainedBy.values()].flat())],
      (slice) =>
        previousSystemEntries(supabase, 'id, entry_date, created_at')
          .eq('company_id', companyId)
          .not('description', 'like', 'Omföringsverifikation:%')
          .in('id', slice),
    ),
    readRejectedPairs(supabase, companyId, explained),
    readVouchersOfRejectedInvoices(supabase, companyId, explained),
  ])
  if (importedError) throw dbError(importedError, null)
  const turnedDown = mergeRejectedPairs(turnedDownVouchers, turnedDownInvoices)
  const counted = new Set(imported.filter((entry) => !importedVoucherDatedAhead(entry)).map((entry) => entry.id))
  const onAnAccount = new Set(unbooked.flatMap((row) => (row.cash_account_id ? explainedBy.get(row.id) ?? [] : [])))
  return rows.filter((row) => {
    if (isFeedConnectorRow(row)) return true
    const vouchers = explainedBy.get(row.id)
    return (
      vouchers !== undefined &&
      vouchers.every((id) => counted.has(id) && !proposed.has(id) && !turnedDown.get(row.id)?.has(id)) &&
      (row.cash_account_id !== null || !vouchers.some((id) => onAnAccount.has(id)))
    )
  })
}

async function selectRows(
  supabase: SupabaseClient,
  companyId: string,
  cutoff: string,
  cashAccountId?: string,
): Promise<UnlinkedOpenRow[]> {
  const unlinked = await findUnlinkedOpenRows(supabase, companyId, cutoff, { cashAccountId })
  return rowsTheImportedBooksExplain(supabase, companyId, unlinked)
}

/**
 * The cut-off and the rows on or before it that the previous system booked, for one bank account
 * when `cashAccountId` is given. `withoutFeedRows` leaves out a payment feed's rows, for a count that
 * has them as one row of their feed (lib/worklist/previous-system.ts). Read only; throws on a failed read.
 */
export async function findPreviousSystemRows(
  supabase: SupabaseClient,
  companyId: string,
  options: { cashAccountId?: string; withoutFeedRows?: boolean } = {},
): Promise<PreviousSystemRows> {
  const cutoff = await fetchMigrationCoverageEnd(supabase, companyId)
  if (!cutoff) return { cutoff: null, ids: [], first_date: null, last_date: null, sums: [], accounts: [] }
  if (await hasPendingSIEBankSweep(supabase, companyId)) {
    return { cutoff, ids: [], first_date: null, last_date: null, sums: [], accounts: [], relink_pending: true }
  }
  const selected = await selectRows(supabase, companyId, cutoff, options.cashAccountId)
  const rows = options.withoutFeedRows ? selected.filter((row) => !isFeedConnectorRow(row)) : selected
  const perAccount = new Map<string | null, number>()
  for (const row of rows) {
    const account = row.cash_account_id ?? null
    perAccount.set(account, (perAccount.get(account) ?? 0) + 1)
  }
  return {
    cutoff,
    ids: rows.map((row) => row.id),
    first_date: rows[0]?.date ?? null,
    last_date: rows[rows.length - 1]?.date ?? null,
    sums: sumBankRows(rows),
    accounts: [...perAccount].map(([cash_account_id, count]) => ({ cash_account_id, count })).sort((a, b) => b.count - a.count),
  }
}

export type MarkPreviousSystemRowsOutcome =
  /**
   * transaction_ids: the rows marked. linked / suggested: rows the matcher placed first, on an
   * imported verifikat (linked) or as a proposal to review (suggested); they are not marked.
   */
  | { ok: true; cutoff: string; transaction_ids: string[]; linked: number; suggested: number }
  /**
   * no_import: no completed SIE import any more. cutoff_changed: the imported
   * books now end another day. relink_pending: the bank sweep after an import
   * has still to pair the rows with the imported verifikat.
   */
  | { ok: false; reason: 'no_import' | 'cutoff_changed' | 'relink_pending'; cutoff: string | null }

/**
 * Mark the rows as booked in the previous system: set the ignore flag on
 * every row the selection holds now, as long as the cut-off is still the one
 * the person saw. An import undone or replaced since moves the cut-off, and
 * then nothing is written. Throws on a database failure; rows written by an
 * earlier chunk stay written, and a retry skips them.
 *
 * First the reconciliation sweep runs over the rows' dates, as after an
 * import: a row an imported verifikat fits is booked in the previous system
 * in the plainest sense, and is linked to it (0.9 and up) or proposed for
 * review. Those leave the selection; only the rest are marked. Without
 * it a row the sweep after its import missed (a transfer whose other bank
 * row was already linked) went to Ignorerade with its verifikat right there.
 *
 * A verifikat a person has turned down for a row is not proposed for it
 * again, and does not count as explaining it. Another verifikat that fits the
 * row still takes it.
 */
export async function markPreviousSystemRows(
  supabase: SupabaseClient,
  companyId: string,
  seenCutoff: string,
  options: { cashAccountId?: string; userId: string },
): Promise<MarkPreviousSystemRowsOutcome> {
  const before = await findPreviousSystemRows(supabase, companyId, options)
  if (!before.cutoff) return { ok: false, reason: 'no_import', cutoff: null }
  if (before.cutoff !== seenCutoff) return { ok: false, reason: 'cutoff_changed', cutoff: before.cutoff }
  if (before.relink_pending) return { ok: false, reason: 'relink_pending', cutoff: before.cutoff }

  let linked = 0
  let suggested = 0
  const matched = new Set<string>()
  if (before.ids.length > 0 && before.first_date) {
    const ledgerAccounts = options.cashAccountId ? await ledgerOf(supabase, companyId, options.cashAccountId) : undefined
    const sweep = await runUnattendedReconciliationSweep(supabase, companyId, options.userId, {
      // From as many days before the first row as the matcher accepts between a
      // row and its verifikat: the verifikat of the first row can be older than it.
      dateFrom: addDaysIso(before.first_date, -MATCH_DATE_RANGE_DAYS),
      dateTo: before.cutoff,
      ...(ledgerAccounts ? { ledgerAccounts } : {}),
      skipRejectedPairs: true,
    })
    // An account whose run threw was never matched: marking its rows would
    // ignore rows a verifikat may fit. Nothing is marked; a retry runs again.
    if (sweep.failedAccounts > 0) throw new Error('The reconciliation sweep before marking did not complete')
    linked = sweep.applied
    suggested = sweep.suggested
    for (const id of sweep.matchedTransactionIds) matched.add(id)
  }

  const after = linked + suggested > 0 ? await findPreviousSystemRows(supabase, companyId, options) : before
  const { cutoff, relink_pending } = after
  // Only rows the sweep ran over: one that arrived meanwhile stays open for a later sweep.
  // A row a verifikat fits is never marked, also when its link or proposal was not
  // written: it stays open for the next sweep or a person.
  const swept = new Set(before.ids)
  const ids = after.ids.filter((id) => swept.has(id) && !matched.has(id))
  if (!cutoff) return { ok: false, reason: 'no_import', cutoff: null }
  if (cutoff !== seenCutoff) return { ok: false, reason: 'cutoff_changed', cutoff }
  if (relink_pending) return { ok: false, reason: 'relink_pending', cutoff }

  const written = await ignoreUnlinkedOpenRows(supabase, companyId, cutoff, ids, {
    userId: options.userId,
    reason: 'previous_system',
    date: cutoff,
    cashAccountId: options.cashAccountId,
  })
  return { ok: true, cutoff, transaction_ids: written, linked, suggested }
}

/** The one bank account's ledger account, for a sweep narrowed to it. Throws on a failed read. */
async function ledgerOf(supabase: SupabaseClient, companyId: string, cashAccountId: string): Promise<string[] | undefined> {
  const { data, error } = await supabase.from('cash_accounts').select('ledger_account')
    .eq('company_id', companyId).eq('id', cashAccountId).maybeSingle()
  if (error) throw dbError(error, null)
  const ledger = (data as { ledger_account?: string } | null)?.ledger_account
  return ledger ? [ledger] : undefined
}
