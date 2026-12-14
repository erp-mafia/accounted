import { chunk } from '@/lib/utils'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { fetchAllRows, PAGE_SIZE } from '@/lib/supabase/fetch-all'

const log = createLogger('bookkeeping/entry-lines')

/**
 * Two-step fetch for journal_entry_lines scoped by journal_entries filters.
 *
 * WHY THIS EXISTS: the previous pattern selected from journal_entry_lines
 * with a `journal_entries!inner(...)` embed and put every scope filter on
 * the embedded side (`.eq('journal_entries.company_id', ...)`). PostgREST
 * compiles that embed to a correlated INNER JOIN LATERAL with a
 * parameterized LIMIT inside, which blocks Postgres from reordering the
 * join: every report query walked the ENTIRE journal_entry_lines table
 * (all tenants) instead of starting from the handful of matching entries.
 * Measured in production: 13.6 s vs 2.7 ms for the equivalent plain join,
 * against Supabase's 8 s statement_timeout, which 500'd reports and made
 * nightly backups fail.
 *
 * The fix drives the query from the journal_entries side instead:
 *   1. fetch the matching journal_entries (id + whatever entry columns the
 *      caller needs), paginated via fetchAllRows;
 *   2. fetch journal_entry_lines with `.in('journal_entry_id', chunk)` in
 *      chunks of {@link ENTRY_ID_CHUNK_SIZE} ids (URL-length safety),
 *      paginated per chunk;
 *   3. reattach the parent entry object to each line under the same key the
 *      embed produced (`line.journal_entries = {...}` by default), so call
 *      sites keep their downstream code unchanged, and sort all lines by id
 *      ascending to preserve the old `.order('id')` semantics.
 */

/** Max journal_entry ids per `.in()` filter: keeps the request URL short. */
const ENTRY_ID_CHUNK_SIZE = 100

/** How many line chunks are fetched in parallel. */
const CHUNK_BATCH_SIZE = 5

/**
 * PostgREST query builders carry deep generic types that do not survive
 * being passed through a callback; the helper only needs "builder in,
 * builder out", so the filter callbacks are typed structurally.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type EntryLinesQuery = any

export interface FetchEntryLinesOptions {
  supabase: SupabaseClient
  /**
   * Columns to select from journal_entries. `id` is always included (it is
   * needed for chunking, paging order, and reattachment). Defaults to just
   * `id` for callers that only use the entry side as a filter.
   */
  entryColumns?: string
  /**
   * Columns to select from journal_entry_lines. `id` and `journal_entry_id`
   * are always included (stable paging order + parent reattachment).
   */
  lineColumns: string
  /**
   * Applies the entry-level filters (company_id, fiscal_period_id, status,
   * entry_date range, source_type, ...). MUST filter by company_id: this is
   * the tenant scope. Filters that used to target the embed
   * (`.eq('journal_entries.company_id', x)`) become plain column filters
   * here (`.eq('company_id', x)`).
   */
  filterEntries: (query: EntryLinesQuery) => EntryLinesQuery
  /**
   * Optional line-level filters (account_number ranges, jsonb dimension
   * containment, ...), applied to every chunk query.
   */
  filterLines?: (query: EntryLinesQuery) => EntryLinesQuery
  /**
   * Key the parent entry object is attached under on each returned line.
   * Defaults to 'journal_entries' (the un-aliased PostgREST embed key).
   * Pass e.g. 'journal_entry' for call sites that aliased the embed, or
   * null to skip reattachment entirely.
   */
  attachEntriesAs?: string | null
  /**
   * Where the entries are read: journal_entries, or a view of it whose id is
   * the journal entry's (imported_entries, lib/bookkeeping/imported-entries.ts).
   */
  entryTable?: 'journal_entries' | 'imported_entries'
}

/** Ensure `required` columns are present in a comma-separated select list. */
function ensureColumns(select: string, required: string[]): string {
  const parts = select
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (parts.includes('*')) return parts.join(', ')
  for (const col of required) {
    if (!parts.includes(col)) parts.push(col)
  }
  return parts.join(', ')
}

/** Sort by id ascending; rows without an id keep their relative order. */
export function compareById(a: { id?: unknown }, b: { id?: unknown }): number {
  const aId = a.id
  const bId = b.id
  if (typeof aId !== 'string' || typeof bId !== 'string') return 0
  return aId < bId ? -1 : aId > bId ? 1 : 0
}

/**
 * Fetch journal_entry_lines for an explicit list of journal_entry ids, in
 * chunks of {@link ENTRY_ID_CHUNK_SIZE}, each chunk paginated via
 * fetchAllRows. Lines are returned sorted by id ascending. Used directly by
 * callers that already hold the parent entries (e.g. SIE export); most call
 * sites want {@link fetchEntryLines} instead.
 */
export async function fetchLinesByEntryIds<TLine extends { id?: unknown }>(
  supabase: SupabaseClient,
  entryIds: string[],
  lineColumns: string,
  filterLines?: (query: EntryLinesQuery) => EntryLinesQuery
): Promise<TLine[]> {
  if (entryIds.length === 0) return []

  const select = ensureColumns(lineColumns, ['id', 'journal_entry_id'])

  const chunks = chunk(entryIds, ENTRY_ID_CHUNK_SIZE)

  const allLines: TLine[] = []
  for (let i = 0; i < chunks.length; i += CHUNK_BATCH_SIZE) {
    const batch = chunks.slice(i, i + CHUNK_BATCH_SIZE)
    const results = await Promise.all(
      batch.map((chunk) =>
        fetchAllRows<TLine>(
          ({ from, to }) => {
            let query: EntryLinesQuery = supabase
              .from('journal_entry_lines')
              .select(select)
              .in('journal_entry_id', chunk)
            if (filterLines) query = filterLines(query)
            // Stable total order on the line PK for correct paging within the
            // chunk (see fetch-all.ts ordering invariant).
            return query.order('id', { ascending: true }).range(from, to)
          },
          { dedupeBy: (r) => String((r as { id?: unknown }).id) }
        )
      )
    )
    for (const rows of results) allLines.push(...rows)
  }

  // Chunk concatenation is not globally ordered; re-sort so callers see the
  // same id-ascending order the old single embed query produced.
  allLines.sort(compareById)
  return allLines
}

/**
 * The entry with every one of its lines. A `lines:journal_entry_lines(...)`
 * embed holds at most {@link PAGE_SIZE} lines and says nothing about the rest,
 * so a full embed is read again, page by page. An entry with fewer lines is
 * returned as it is, without a query: nearly all of them.
 *
 * Whatever writes from an entry's lines (a storno, a rättelse) reads through
 * this: a cut that happens to balance posts as half a storno, and nothing
 * refuses it. `lineColumns` are the embed's own.
 */
export async function withAllLines<TEntry extends { id: string; lines?: unknown[] | null }>(
  supabase: SupabaseClient,
  entry: TEntry,
  lineColumns = '*'
): Promise<TEntry> {
  if ((entry.lines?.length ?? 0) < PAGE_SIZE) return entry
  const lines = await fetchLinesByEntryIds<{ id?: unknown; sort_order?: number | null }>(
    supabase, [entry.id], lineColumns)
  // Array sort is stable: lines with the same sort_order stay in id order.
  return { ...entry, lines: lines.sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0)) }
}

/**
 * Fetch journal_entry_lines whose parent journal_entries match
 * `filterEntries`, with the parent entry reattached to each line. See the
 * module docstring for why this replaces the `journal_entries!inner` embed.
 *
 * The generic `TLine` is the caller-declared shape of a returned line,
 * INCLUDING the attached entry key (e.g. `journal_entries: {...}`).
 */
export async function fetchEntryLines<TLine>(
  options: FetchEntryLinesOptions
): Promise<TLine[]> {
  const { supabase, lineColumns, filterEntries, filterLines } = options
  const entryColumns = ensureColumns(options.entryColumns ?? 'id', ['id'])
  const attachKey =
    options.attachEntriesAs === undefined
      ? 'journal_entries'
      : options.attachEntriesAs

  const entries = await fetchAllRows<{ id: string }>(
    ({ from, to }) =>
      filterEntries(supabase.from(options.entryTable ?? 'journal_entries').select(entryColumns))
        // Stable total order on the entry PK for correct paging.
        .order('id', { ascending: true })
        .range(from, to),
    { dedupeBy: (e) => e.id }
  )

  if (entries.length === 0) return []

  const entryById = new Map(entries.map((e) => [e.id, e]))

  const lines = await fetchLinesByEntryIds<Record<string, unknown>>(
    supabase,
    entries.map((e) => e.id),
    lineColumns,
    filterLines
  )

  if (attachKey) {
    for (const line of lines) {
      line[attachKey] = entryById.get(line.journal_entry_id as string)
    }
  }

  return lines as TLine[]
}

/** A verifikat as {@link fetchEntriesWithAccountLines} returns it. */
export interface AccountLinesEntry {
  id: string
  voucher_series: string | null
  voucher_number: number
  entry_date: string
  description: string
  status: string
  source_type: string | null
  source_id: string | null
  reverses_id: string | null
  correction_of_id: string | null
  /** Ordered by account_number, sort_order and id. */
  lines: Array<{
    id: string
    account_number: string
    debit_amount: number | string | null
    credit_amount: number | string | null
  }>
}

/** PostgREST's "no such function" and Postgres' undefined_function, and EXECUTE not granted. */
const MISSING_FUNCTION_CODES: ReadonlySet<string> = new Set(['PGRST202', '42883', '42501'])

/**
 * The verifikat of a company dated in [start, end] with one of `statuses`
 * that have a line on `accounts`, ordered by id, each with its lines on
 * `accounts` (or, with `allLines`, every line it has): one
 * get_entries_with_account_lines call (migration 20261023094040) instead of
 * paging the period's entries and then their lines through PostgREST. For
 * the verifikat behind a few accounts (EU sales, fiktiv moms).
 *
 * Returns null when the database has no such function yet (the deploy window
 * before the migration applies, a self-hosted instance not migrated): the
 * caller then reads the same rows the paged way. Any other error throws.
 */
export async function fetchEntriesWithAccountLines(
  supabase: SupabaseClient,
  companyId: string,
  options: {
    start: string
    end: string
    accounts: readonly string[]
    statuses: ReadonlyArray<'posted' | 'reversed'>
    allLines: boolean
  },
): Promise<AccountLinesEntry[] | null> {
  const { data, error } = await supabase.rpc('get_entries_with_account_lines', {
    p_company_id: companyId,
    p_start: options.start,
    p_end: options.end,
    p_accounts: [...options.accounts],
    p_statuses: [...options.statuses],
    p_all_lines: options.allLines,
  })
  if (!error) return (data ?? []) as AccountLinesEntry[]
  if (error.code && MISSING_FUNCTION_CODES.has(error.code)) {
    log.warn('get_entries_with_account_lines unavailable, falling back to the paged read', { code: error.code })
    return null
  }
  throw new Error(`get_entries_with_account_lines failed: ${error.message}`)
}
