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
 * nothing: no pointer (a stale one goes to the one-row door, which logs the
 * unlink), no customer or supplier invoice, no pinned underlag or receipt, no
 * voucher link or payment row of any kind, and no proposed match to a
 * verifikat (linking it to the imported verifikat is the better answer, and
 * the review list holds those rows). A booked, linked or later row is never
 * touched. While a completed import's bank sweep has still to run
 * (lib/bookkeeping/sie-bank-sweep-pending.ts), every row it is about to pair
 * reads as open, so there are no rows to mark until it has run.
 *
 * A mailed SIE file (lib/import/sie-mail-proposal.ts) is no previous system:
 * neither its import nor its verifikat set the cut-off or mark an account
 * (imported-entries.ts).
 *
 * A row on a bank account counts only where the imported books booked that
 * account: a posted imported verifikat (the ones the cut-off counts) has a
 * line on the account's ledger account between the account's earliest such
 * row and the cut-off. The case is a split booking on an account the old
 * system kept; an account the old books never touched in that time holds no
 * booking of these rows, and marking them would leave affärshändelser
 * unbooked (BFL 5 kap 1 §). Such rows stay to be booked, or to be linked once
 * the account is moved onto the number the old books used
 * (lib/cash-accounts/ledger-suggestions.ts). A Stripe feed row keeps the
 * company-wide cut-off, as the booking guard reads it (feed-row-coverage.ts:
 * the old system booked that money on other accounts), and so does a row
 * bound to no cash account.
 *
 * Marking them is the ignore flag the one-row door sets
 * (lib/transactions/ignore.ts): no verifikat, nothing deleted, a locked
 * period does not block it, and each row comes back one by one under Alla,
 * Ignorerade. Like the bulk ignore (lib/transactions/bulk-ignore.ts) no
 * suggestion_log decision is written per row: the old system's booking is no
 * verdict on what the row was offered.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { fetchMigrationCoverageEnd } from '@/lib/bookkeeping/migration-coverage-end'
import { hasPendingSIEBankSweep } from '@/lib/bookkeeping/sie-bank-sweep-pending'
import { fetchEntryLines, type EntryLinesQuery } from '@/lib/bookkeeping/entry-lines'
import { IMPORTED_ENTRIES, previousSystemOnly } from '@/lib/bookkeeping/imported-entries'
import { importedVoucherDatedAhead } from '@/lib/bookkeeping/imported-voucher-dated-ahead'
import { isFeedConnectorRow } from '@/lib/bookkeeping/feed-row-coverage'
import { runUnattendedReconciliationSweep } from '@/lib/reconciliation/unattended-sweep'
import { MATCH_DATE_RANGE_DAYS } from '@/lib/reconciliation/bank-reconciliation'
import { addDaysIso } from '@/lib/dates/iso'

/** Ids per `.in()` filter: keeps the PostgREST URL short. */
const ID_CHUNK = 100

/**
 * The tables that link a bank row to something besides its own columns. A
 * link that books the row already keeps it out of open_bank_rows; these
 * reads catch the rest (a supplementary voucher link, a payment row whose
 * verifikat is gone).
 */
const LINK_TABLES = ['transaction_voucher_links', 'invoice_payments', 'supplier_invoice_payments'] as const

export interface PreviousSystemRows {
  /** The last day the imported books cover; null without a completed SIE import. */
  cutoff: string | null
  /** The rows to mark, oldest first. */
  ids: string[]
  first_date: string | null
  last_date: string | null
  /** Set while the bank sweep after an import has still to pair rows: none are offered until it has run. */
  relink_pending?: true
  /** The same rows per bank account (cash_account_id; null for rows without one), most first. */
  accounts: Array<{ cash_account_id: string | null; count: number }>
}

interface RowFilter {
  eq(column: string, value: unknown): RowFilter
  is(column: string, value: null): RowFilter
  lte(column: string, value: unknown): RowFilter
}

/**
 * The selection on a row's own columns, the same on the read and on the
 * write: a row categorized, linked or given a proposed match between the two
 * is not written.
 */
function onOrBeforeCutoffAndUnlinked<Q>(query: Q, companyId: string, cutoff: string): Q {
  return (query as unknown as RowFilter)
    .eq('company_id', companyId)
    .is('is_business', null)
    .lte('date', cutoff)
    .is('journal_entry_id', null)
    .is('invoice_id', null)
    .is('supplier_invoice_id', null)
    .is('document_id', null)
    .is('receipt_id', null)
    .is('potential_journal_entry_id', null) as unknown as Q
}

/** The ids among `ids` that any link table names. Throws on a failed read: the selection would be a guess. */
async function linkedIds(supabase: SupabaseClient, companyId: string, ids: string[]): Promise<Set<string>> {
  const linked = new Set<string>()
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    const part = ids.slice(i, i + ID_CHUNK)
    const answers = await Promise.all(
      LINK_TABLES.map((table) =>
        supabase.from(table).select('transaction_id').eq('company_id', companyId).in('transaction_id', part),
      ),
    )
    for (const { data, error } of answers) {
      if (error) throw dbError(error, null)
      for (const row of (data ?? []) as Array<{ transaction_id: string | null }>) {
        if (row.transaction_id) linked.add(row.transaction_id)
      }
    }
  }
  return linked
}

interface OpenRow {
  id: string
  date: string
  cash_account_id: string | null
  import_source: string | null
}

/**
 * The rows whose account the imported books booked (see the module note):
 * per bank account, a posted imported verifikat with a line on its ledger
 * account dated from the account's earliest row up to the cut-off, read as
 * fetchMigrationCoverageEnd reads them (the omföringsverifikation and
 * vouchers dated ahead of their import left out). A Stripe feed row and a row
 * without a cash account pass as before. Throws on a failed read.
 */
async function rowsOnAccountsTheImportBooked(
  supabase: SupabaseClient,
  companyId: string,
  rows: OpenRow[],
  cutoff: string,
): Promise<OpenRow[]> {
  const judged = rows.filter((row) => row.cash_account_id && !isFeedConnectorRow(row))
  if (judged.length === 0) return rows
  const accountIds = [...new Set(judged.map((row) => row.cash_account_id as string))]
  const { data: accounts, error } = await supabase
    .from('cash_accounts')
    .select('id, ledger_account')
    .eq('company_id', companyId)
    .in('id', accountIds)
  if (error) throw dbError(error, null)
  const ledgerOf = new Map(
    ((accounts ?? []) as Array<{ id: string; ledger_account: string | null }>)
      .filter((account) => account.ledger_account)
      .map((account) => [account.id, account.ledger_account as string]),
  )
  const earliestOn = new Map<string, string>()
  for (const row of judged) {
    const ledger = ledgerOf.get(row.cash_account_id as string)
    if (!ledger) continue
    const earliest = earliestOn.get(ledger)
    if (!earliest || row.date < earliest) earliestOn.set(ledger, row.date)
  }
  const booked = new Set<string>()
  if (earliestOn.size > 0) {
    const from = [...earliestOn.values()].sort()[0]
    const lines = await fetchEntryLines<{
      account_number: string
      journal_entries?: { entry_date: string; created_at: string | null }
    }>({
      supabase,
      entryTable: IMPORTED_ENTRIES,
      entryColumns: 'id, entry_date, created_at',
      lineColumns: 'account_number',
      filterEntries: (query: EntryLinesQuery) =>
        previousSystemOnly(query)
          .eq('company_id', companyId)
          .eq('status', 'posted')
          .not('description', 'like', 'Omföringsverifikation:%')
          .gte('entry_date', from)
          .lte('entry_date', cutoff),
      filterLines: (query: EntryLinesQuery) => query.in('account_number', [...earliestOn.keys()]),
    })
    for (const line of lines) {
      const entry = line.journal_entries
      if (!entry || importedVoucherDatedAhead(entry)) continue
      const earliest = earliestOn.get(line.account_number)
      if (earliest && entry.entry_date >= earliest) booked.add(line.account_number)
    }
  }
  return rows.filter((row) => {
    if (!row.cash_account_id || isFeedConnectorRow(row)) return true
    const ledger = ledgerOf.get(row.cash_account_id)
    return ledger !== undefined && booked.has(ledger)
  })
}

async function selectRows(
  supabase: SupabaseClient,
  companyId: string,
  cutoff: string,
  cashAccountId?: string,
): Promise<Array<{ id: string; date: string; cash_account_id: string | null }>> {
  const open = await fetchAllRows<OpenRow>(({ from, to }) => {
    let query = onOrBeforeCutoffAndUnlinked(
      supabase.from('open_bank_rows').select('id, date, cash_account_id, import_source'),
      companyId,
      cutoff,
    )
    if (cashAccountId) query = query.eq('cash_account_id', cashAccountId)
    return query
      .order('date', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to)
  })
  if (open.length === 0) return []
  const linked = await linkedIds(
    supabase,
    companyId,
    open.map((row) => row.id),
  )
  const unlinked = open.filter((row) => !linked.has(row.id))
  return rowsOnAccountsTheImportBooked(supabase, companyId, unlinked, cutoff)
}

/**
 * The cut-off and the rows on or before it that the previous system booked, for one bank account
 * when `cashAccountId` is given. Read only; throws on a failed read.
 */
export async function findPreviousSystemRows(
  supabase: SupabaseClient,
  companyId: string,
  options: { cashAccountId?: string } = {},
): Promise<PreviousSystemRows> {
  const cutoff = await fetchMigrationCoverageEnd(supabase, companyId)
  if (!cutoff) return { cutoff: null, ids: [], first_date: null, last_date: null, accounts: [] }
  if (await hasPendingSIEBankSweep(supabase, companyId)) {
    return { cutoff, ids: [], first_date: null, last_date: null, accounts: [], relink_pending: true }
  }
  const rows = await selectRows(supabase, companyId, cutoff, options.cashAccountId)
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
 * row was already linked) went to Ignorerade with its verifikat right there
 * (2026-12-04, Bokio 1933 "northmill", V355).
 *
 * A verifikat a person has turned down for a row is not proposed for it
 * again: made anew at every press, that proposal kept the row from ever being
 * marked. Another verifikat that fits the row still takes it.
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

  const written: string[] = []
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    const part = ids.slice(i, i + ID_CHUNK)
    const write = supabase.from('transactions').update({ is_ignored: true })
    const { data, error } = await onOrBeforeCutoffAndUnlinked(write, companyId, cutoff)
      .in('id', part)
      .eq('is_ignored', false)
      .select('id')
    if (error) throw dbError(error, null)
    for (const row of (data ?? []) as Array<{ id: string }>) written.push(row.id)
  }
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
