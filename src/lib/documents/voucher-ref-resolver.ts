/**
 * Resolve a SOURCE-system voucher reference to the Accounted verifikat it became.
 *
 * The SIE importer renumbers vouchers per target series (so source `A31` may
 * land as `A47` here), but it preserves the source identity on every entry:
 * `journal_entries.source_voucher_series` + `source_voucher_number`, written by
 * the `import_sie_journal_entries` RPC straight from #VER. That pair is the only
 * safe join key back to the old system. Matching on our own `voucher_number`
 * instead silently attaches underlag to the wrong verifikat as soon as the
 * numbers differ: an import written before crm#1599 closed the gap of every
 * voucher it skipped (empty, voided, unbalanced), and an append or a
 * replacement continues the series.
 *
 * Two consumers, one resolution truth:
 *  - the provider migration sweep (Bokio/Fortnox), which knows each attachment's
 *    voucher ref AND its date/financial year, and
 *  - the underlag file import, which only knows what the filename says.
 *
 * Hence two entry points: `resolveDatedRef` when a date narrows the candidates,
 * and `candidatesForRef` when it does not and the caller must handle ambiguity
 * itself (surface the choice rather than guess: an underlag on the wrong
 * verifikat is räkenskapsinformation and cannot be re-pointed afterwards).
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { sourceRefText } from '@/lib/documents/filename-voucher-ref'
import { furtherPartOf, furtherPartsPattern } from '@/lib/documents/source-note'
import { dbError } from '@/lib/errors/db-error'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices, type SlicedRead } from '@/lib/supabase/read-in-slices'
import { chunk } from '@/lib/utils'

/** A voucher as written in the source system. */
export interface SourceVoucherRef {
  series: string
  number: number
}

/** A source ref plus the date window that narrows it to one fiscal year. */
export interface DatedSourceVoucherRef extends SourceVoucherRef {
  /** Attachment date, or the financial year start when only that is known. */
  date: string
  /** Financial year end, when the source only pins the attachment to a year. */
  dateTo?: string
}

export interface VoucherRow {
  id: string
  fiscal_period_id: string
  entry_date: string
  source_voucher_series: string | null
  source_voucher_number: number | null
  /**
   * 'posted' or 'reversed', the only statuses the fetchers read. The
   * registration linker and the provider underlag sweep resolve from live
   * copies alone (isLiveCopy): an SIE re-sync leaves the first copy of every
   * verifikat reversed beside the live one. The filename underlag plan lists
   * both for a human to pick and does not read it.
   */
  status?: string | null
  reversed_by_id?: string | null
  import_batch_id?: string | null
  // Display-only, and fetched only by the reads that need them: the provider
  // sweep resolves thousands of entries and never renders any of this.
  description?: string | null
  voucher_series?: string | null
  voucher_number?: number | null
  /** The SIE import that booked it. */
  import_batch_id?: string | null
}

/** Every column of VoucherRow: one list, since a voucher's parts are not found without all of them (fetchOtherParts). */
const VOUCHER_COLUMNS =
  'id, fiscal_period_id, entry_date, description, voucher_series, voucher_number, source_voucher_series, source_voucher_number, status, reversed_by_id, import_batch_id'

export interface FiscalPeriodRow {
  id: string
  period_start: string
  period_end: string
  is_closed: boolean
  locked_at: string | null
}

export interface VoucherIndex {
  /**
   * (period, series, number) → entry id, for keys that resolve to exactly one
   * verifikat. Keys seen more than once are removed and recorded as ambiguous.
   */
  byPeriodKey: Map<string, string>
  /** "series|number" → every entry carrying it, across all fiscal years. */
  bySourceRef: Map<string, VoucherRow[]>
  /** number → every entry carrying it in ANY series, for series-less filenames. */
  byNumber: Map<number, VoucherRow[]>
  ambiguousPeriodKeys: Set<string>
}

/** Find the fiscal period whose date range contains a given date. */
export function periodIdForDate(periods: FiscalPeriodRow[], date: string): string | null {
  const period = periods.find((p) => p.period_start <= date && date <= p.period_end)
  return period?.id ?? null
}

/**
 * Series comparison is case-insensitive on both sides of the join. SIE writes
 * series uppercase in practice but the spec does not require it, and a filename
 * is whatever the user's export tool produced: `a31.pdf` must still find `A31`.
 */
export function normalizeSeries(series: string): string {
  return series.trim().toUpperCase()
}

/**
 * In-memory key for a verifikat: fiscal period + series + number. Scoping by
 * period is essential: source systems restart voucher numbering every year, so
 * `A31` alone is not unique once several years are migrated.
 */
export function voucherKey(periodId: string, series: string, number: number): string {
  return `${periodId}|${normalizeSeries(series)}|${number}`
}

/** "series|number", the period-agnostic key. */
export function sourceRefKey(series: string, number: number): string {
  return `${normalizeSeries(series)}|${number}`
}

export function buildVoucherIndex(vouchers: VoucherRow[]): VoucherIndex {
  const byPeriodKey = new Map<string, string>()
  const bySourceRef = new Map<string, VoucherRow[]>()
  const byNumber = new Map<number, VoucherRow[]>()
  const ambiguousPeriodKeys = new Set<string>()

  // Get-or-create + push, never copy: the provider sweep indexes every
  // migrated entry in the company, and per-row array copies turn that O(n²).
  const appendTo = <K,>(map: Map<K, VoucherRow[]>, key: K, row: VoucherRow) => {
    const list = map.get(key)
    if (list) list.push(row)
    else map.set(key, [row])
  }

  for (const v of vouchers) {
    if (v.source_voucher_series == null || v.source_voucher_number == null) continue

    appendTo(bySourceRef, sourceRefKey(v.source_voucher_series, v.source_voucher_number), v)
    appendTo(byNumber, v.source_voucher_number, v)

    const key = voucherKey(v.fiscal_period_id, v.source_voucher_series, v.source_voucher_number)
    if (byPeriodKey.has(key)) {
      // Two entries share one source ref inside one fiscal year: neither can be
      // chosen without guessing, so drop both rather than attach blind.
      byPeriodKey.delete(key)
      ambiguousPeriodKeys.add(key)
    } else if (!ambiguousPeriodKeys.has(key)) {
      byPeriodKey.set(key, v.id)
    }
  }

  return { byPeriodKey, bySourceRef, byNumber, ambiguousPeriodKeys }
}

/** The entries carrying a ref whose entry date falls inside its year window. */
function candidatesInWindow(index: VoucherIndex, ref: DatedSourceVoucherRef & { dateTo: string }): VoucherRow[] {
  return (index.bySourceRef.get(sourceRefKey(ref.series, ref.number)) ?? []).filter(
    (voucher) => ref.date <= voucher.entry_date && voucher.entry_date <= ref.dateTo,
  )
}

/**
 * Resolve a ref that carries date information. Returns undefined when the ref
 * matches nothing or is ambiguous: callers count it as unmatched, never guess.
 */
export function resolveDatedRef(
  index: VoucherIndex,
  periods: FiscalPeriodRow[],
  ref: DatedSourceVoucherRef,
): string | undefined {
  if (ref.dateTo) {
    // The source pinned the attachment to a financial year, not a day: accept
    // it only when exactly one migrated verifikat in that window carries the ref.
    const candidates = candidatesInWindow(index, { ...ref, dateTo: ref.dateTo })
    return candidates.length === 1 ? candidates[0].id : undefined
  }

  const periodId = periodIdForDate(periods, ref.date)
  return periodId ? index.byPeriodKey.get(voucherKey(periodId, ref.series, ref.number)) : undefined
}

/**
 * Whether an entry is the live copy of its source voucher, the only copy a
 * ref may resolve to. Replacing a fiscal year by an SIE re-sync reverses
 * every verifikat the previous import brought in (Makulering) and imports the
 * year again, so each source ref is then carried twice in that year: by the
 * reversed first copy and by the live second one. A reversed copy is never a
 * registration voucher and never takes a provider file; counting it made
 * every re-synced ref ambiguous.
 *
 * The fetchers read posted and reversed entries only. A row without a status
 * (none in practice) stays a candidate. The Makulering and a rättelse never
 * carry a source ref (the storno insert omits the pair, correctEntry leaves
 * it behind: correction-column-policy.ts), so they never enter the index.
 */
export function isLiveCopy(row: VoucherRow): boolean {
  // A reversed original can still read 'posted' while it carries reversed_by_id.
  return row.status !== 'reversed' && !row.reversed_by_id
}

/** The live and the reversed copies, indexed apart (see isLiveCopy). */
export interface CopyIndexes {
  /** Live copies: the only ones a ref resolves to. */
  live: VoucherIndex
  /** Reversed copies: they only explain why a ref did not resolve. */
  reversed: VoucherIndex
}

export function buildCopyIndexes(vouchers: VoucherRow[]): CopyIndexes {
  return {
    live: buildVoucherIndex(vouchers.filter(isLiveCopy)),
    reversed: buildVoucherIndex(vouchers.filter((voucher) => !isLiveCopy(voucher))),
  }
}

/** Why a dated ref resolved to no live verifikat. */
export type UnresolvedRefReason =
  /** No fiscal period covers the ref's date. */
  | 'no_fiscal_year'
  /** No migrated verifikat, live or reversed, carries the ref there. */
  | 'no_verifikat'
  /** Only reversed copies carry the ref there: never a target. */
  | 'only_reversed'
  /** More than one live verifikat carries the ref there: never guessed. */
  | 'several_posted'

export type LiveRefResolution =
  | { resolved: true; entryId: string }
  | { resolved: false; reason: UnresolvedRefReason }

/**
 * resolveDatedRef over the live copies, with the reason when it finds none:
 * the one live verifikat that carries the ref in its year, whatever reversed
 * copies sit beside it.
 */
export function resolveLiveDatedRef(
  copies: CopyIndexes,
  periods: FiscalPeriodRow[],
  ref: DatedSourceVoucherRef,
): LiveRefResolution {
  const entryId = resolveDatedRef(copies.live, periods, ref)
  if (entryId) return { resolved: true, entryId }

  if (ref.dateTo) {
    const window = { ...ref, dateTo: ref.dateTo }
    if (candidatesInWindow(copies.live, window).length > 1) return { resolved: false, reason: 'several_posted' }
    return { resolved: false, reason: candidatesInWindow(copies.reversed, window).length > 0 ? 'only_reversed' : 'no_verifikat' }
  }

  const periodId = periodIdForDate(periods, ref.date)
  if (!periodId) return { resolved: false, reason: 'no_fiscal_year' }
  const key = voucherKey(periodId, ref.series, ref.number)
  if (copies.live.ambiguousPeriodKeys.has(key)) return { resolved: false, reason: 'several_posted' }
  const onlyReversed = copies.reversed.byPeriodKey.has(key) || copies.reversed.ambiguousPeriodKeys.has(key)
  return { resolved: false, reason: onlyReversed ? 'only_reversed' : 'no_verifikat' }
}

/**
 * Every migrated verifikat carrying a source ref, across all fiscal years.
 * A filename gives no date, so a ref that hits several years is genuinely
 * ambiguous and the caller must ask instead of picking one.
 */
export function candidatesForRef(index: VoucherIndex, ref: SourceVoucherRef): VoucherRow[] {
  return index.bySourceRef.get(sourceRefKey(ref.series, ref.number)) ?? []
}

/**
 * Candidates for a filename that carried a number but no series (`31.pdf`).
 * Searches every series, so this is only usable when it yields exactly one hit,
 * and the caller must still make a human confirm it.
 */
export function candidatesForNumber(index: VoucherIndex, number: number): VoucherRow[] {
  return index.byNumber.get(number) ?? []
}

// Every select here is a literal or a constant of this file. Those are what
// tests/schema/no-phantom-columns.test.ts reads; a column list imported from
// another file is opaque to it, and this is the one code path that writes
// irreversible räkenskapsinformation links. A verifikat read elsewhere for
// them comes from vouchersById.

/**
 * Statuses the fetchers read. Posted is the normal case. Reversed stays in
 * the read: the filename underlag plan lists a storno'd original for a human
 * to pick, and the callers that resolve from live copies only (isLiveCopy)
 * use the reversed rows to explain a ref that did not resolve. Draft and cancelled
 * are excluded: the SIE import RPC posts every entry inside its own
 * transaction, so a draft with a source ref should be unobservable, but the
 * link is irreversible, and an invariant that lives in another file is not an
 * invariant this module may lean on.
 */
const ATTACHABLE_STATUSES = ['posted', 'reversed']

/**
 * All entries that carry a source voucher ref, resolution columns only.
 *
 * A stable `.order('id')` is required: fetchAllRows pages with `.range()`, and
 * PostgREST paging without a deterministic order can skip or repeat rows once
 * the table exceeds one page (journal_entries crosses 1000 after a couple of
 * migrated years), which would defeat both resolution and any dedup built on it.
 */
export async function fetchSourceRefVouchers(
  supabase: SupabaseClient,
  companyId: string,
  includeImportDetails = false,
): Promise<VoucherRow[]> {
  return fetchAllRows<VoucherRow>(({ from, to }) => {
    const query = supabase
      .from('journal_entries')
      .select('id, fiscal_period_id, entry_date, source_voucher_series, source_voucher_number, status, reversed_by_id')
      .eq('company_id', companyId)
      .not('source_voucher_number', 'is', null)
      .in('status', ATTACHABLE_STATUSES)
      .order('id', { ascending: true })
    if (includeImportDetails) return query
      .select('id, fiscal_period_id, entry_date, source_voucher_series, source_voucher_number, status, reversed_by_id, import_batch_id, voucher_series, voucher_number')
      .range(from, to)
    return query.range(from, to)
  })
}

/** PostgREST puts `.in()` lists in the URL, so the filter is chunked. */
const REF_QUERY_CHUNK = 200

/**
 * Only the entries that could match one of `numbers`, rather than every
 * migrated entry in the company. The filename flow resolves a handful of refs
 * per request and would otherwise pull thousands of rows into memory each time.
 * Series is filtered in memory afterwards: it is case-insensitive here and a
 * series-less filename has to search across all of them anyway.
 *
 * Carries the display columns too, because this is the read behind a plan the
 * user has to be able to read before approving it.
 *
 * `fiscalPeriodId` narrows the read at the DB. It is an OPTIMIZATION, not the
 * enforcement: buildUnderlagPlan re-filters the rows in memory before indexing,
 * and that in-memory filter is the line the year guarantee rests on.
 */
export async function fetchVouchersForNumbers(
  supabase: SupabaseClient,
  companyId: string,
  numbers: number[],
  fiscalPeriodId?: string,
): Promise<VoucherRow[]> {
  const unique = [...new Set(numbers)]
  if (unique.length === 0) return []

  const rows: VoucherRow[] = []
  for (let i = 0; i < unique.length; i += REF_QUERY_CHUNK) {
    const chunk = unique.slice(i, i + REF_QUERY_CHUNK)
    const chunkRows = await fetchAllRows<VoucherRow>(({ from, to }) => {
      let query = supabase
        .from('journal_entries')
        .select(VOUCHER_COLUMNS)
        .eq('company_id', companyId)
        .in('source_voucher_number', chunk)
        .in('status', ATTACHABLE_STATUSES)
      if (fiscalPeriodId) query = query.eq('fiscal_period_id', fiscalPeriodId)
      return query.order('id', { ascending: true }).range(from, to)
    })
    rows.push(...chunkRows)
  }
  return rows
}

/** The verifikat with these ids in the company, whatever their status. */
export function vouchersById(supabase: SupabaseClient, companyId: string, ids: readonly string[]): Promise<SlicedRead<VoucherRow>> {
  return readInSlices<VoucherRow>(ids, (slice) =>
    supabase.from('journal_entries').select(VOUCHER_COLUMNS).eq('company_id', companyId).in('id', slice))
}

/** The text that each of these verifikat had before anybody changed it, by id. None for one whose text and date nobody has changed. */
async function textsBeforeChanges(supabase: SupabaseClient, companyId: string, ids: readonly string[]): Promise<Map<string, string>> {
  const changes = await readInSlices<{ journal_entry_id: string; old_description: string | null }>(ids, async (slice) => ({
    data: await fetchAllRows(({ from, to }) =>
      supabase
        .from('journal_entry_rattelse_log')
        .select('journal_entry_id, old_description')
        .eq('company_id', companyId)
        .eq('rattelse_type', 'metadata')
        .in('journal_entry_id', slice)
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    ),
    error: null,
  }))
  if (changes.error) throw dbError(changes.error, 'parts of a voucher: change log lookup failed')
  const texts = new Map<string, string>()
  for (const { journal_entry_id: id, old_description: text } of changes.data) if (!texts.has(id)) texts.set(id, text ?? '')
  return texts
}

/** Vouchers per read of fetchOtherParts, whose names and imports are in the URL. */
const PARTS_QUERY_CHUNK = 50

/** A voucher's verifikat beside the one that carries its number (fetchOtherParts). */
export interface OtherParts {
  /** In the order of their months. */
  parts: VoucherRow[]
  /** How many more the import booked: gone, or not told apart by their text. */
  notFound: number
}

/**
 * The other verifikat a source voucher was booked as, by the id of the one that
 * carries its number. An SIE import that books the rows in the month they are
 * dated (sie-voucher-months.ts) makes one verifikat per month of a voucher:
 * the first keeps the number, and the others name the voucher in their text.
 * A file named after the voucher is the underlag of them all.
 *
 * Each is found by the text the import gave it (furtherPartOf), in the same
 * import and series. What a person has written since neither hides one nor
 * makes one: a changed verifikat's first text is in the log of the changes
 * (journal_entry_rattelse_log). When two say they are the same part neither is
 * taken, and it is counted instead: a link to the wrong verifikat can never be
 * moved.
 *
 * A voucher of an import that booked nothing by month costs one small read.
 */
export async function fetchOtherParts(
  supabase: SupabaseClient,
  companyId: string,
  vouchers: readonly VoucherRow[],
): Promise<Map<string, OtherParts>> {
  const found = new Map<string, OtherParts>()
  const numbered = vouchers.filter((voucher) => voucher.import_batch_id && voucher.source_voucher_number != null)
  const imports = await readInSlices<{ id: string }>([...new Set(numbered.map((voucher) => voucher.import_batch_id!))], (ids) =>
    supabase.from('sie_imports').select('id').eq('company_id', companyId).in('id', ids)
      .eq('migration_documentation->voucherMonths->>byMonth', 'true'))
  if (imports.error) throw dbError(imports.error, 'parts of a voucher: import lookup failed')
  const byMonth = new Set(imports.data.map(({ id }) => id))
  const firsts = numbered.filter((voucher) => byMonth.has(voucher.import_batch_id!))

  // By their names: what is read follows from what is asked for, however many vouchers the import split.
  for (const asked of chunk(firsts, PARTS_QUERY_CHUNK)) {
    const years = [...new Set(asked.map((voucher) => voucher.fiscal_period_id))]
    const pattern = furtherPartsPattern(asked.map((voucher) =>
      ({ series: voucher.source_voucher_series, number: Number(voucher.source_voucher_number) })))
    const [saying, onceSaying] = await Promise.all([
      fetchAllRows<VoucherRow>(({ from, to }) =>
        supabase
          .from('journal_entries')
          .select(VOUCHER_COLUMNS)
          .eq('company_id', companyId)
          .in('fiscal_period_id', years)
          .in('import_batch_id', [...new Set(asked.map((voucher) => voucher.import_batch_id!))])
          .is('source_voucher_number', null)
          .in('status', ATTACHABLE_STATUSES)
          .filter('description', 'match', pattern)
          .order('id', { ascending: true })
          .range(from, to),
      ),
      fetchAllRows<{ journal_entry_id: string }>(({ from, to }) =>
        supabase
          .from('journal_entry_rattelse_log')
          .select('journal_entry_id')
          .eq('company_id', companyId)
          .filter('old_description', 'match', pattern)
          .order('id', { ascending: true })
          .range(from, to),
      ),
    ])
    const seen = new Set(saying.map(({ id }) => id))
    const others = [...new Set(onceSaying.map((change) => change.journal_entry_id))].filter((id) => !seen.has(id))
    const [reworded, given] = await Promise.all([
      vouchersById(supabase, companyId, others),
      textsBeforeChanges(supabase, companyId, [...seen, ...others]),
    ])
    if (reworded.error) throw dbError(reworded.error, 'parts of a voucher: reworded verifikat lookup failed')
    const unnumbered = [...saying, ...reworded.data.filter((row) => row.source_voucher_number === null &&
      years.includes(row.fiscal_period_id) && ATTACHABLE_STATUSES.includes(row.status ?? ''))]

    const voucherKey = (row: VoucherRow, number: number) => JSON.stringify([row.import_batch_id, row.source_voucher_series ?? '', number])
    const partsOf = new Map<string, Array<{ row: VoucherRow; part: number; parts: number }>>()
    for (const row of unnumbered) {
      const said = furtherPartOf(given.get(row.id) ?? row.description ?? '', row.source_voucher_series ?? '')
      if (!said) continue
      const key = voucherKey(row, said.number)
      partsOf.set(key, [...(partsOf.get(key) ?? []), { row, ...said }])
    }
    for (const first of asked) {
      const said = partsOf.get(voucherKey(first, Number(first.source_voucher_number))) ?? []
      // What two verifikat say they are, neither is taken for.
      const parts = said.filter(({ part }) => said.filter((other) => other.part === part).length === 1).sort((a, b) => a.part - b.part)
      const booked = Math.max(1, ...said.map((one) => one.parts))
      const notFound = booked - 1 - parts.length
      if (parts.length > 0 || notFound > 0) found.set(first.id, { parts: parts.map(({ row }) => row), notFound })
    }
  }
  return found
}

/**
 * Whether a fiscal year holds any SIE-imported entry carrying a source ref.
 * Distinguishes "the filenames are wrong" from "this year was never imported
 * from SIE", which are the same empty plan on screen but different problems.
 */
export async function hasSourceRefVouchers(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<boolean> {
  const { count, error } = await supabase
    .from('journal_entries')
    .select('id', { count: 'exact', head: true })
    .eq('company_id', companyId)
    .eq('fiscal_period_id', fiscalPeriodId)
    .not('source_voucher_number', 'is', null)

  if (error) throw new Error(`Failed to count migrated vouchers: ${error.message}`)
  return (count ?? 0) > 0
}

/**
 * How many series fetchYearSeriesIfAnyHasDigit steps through. A real year has a
 * few dozen at most; a file that names a series per verifikat has thousands,
 * and a request must not read them one by one.
 */
export const MAX_YEAR_SERIES = 200

/**
 * Every source series of a fiscal year, upper-cased, when at least one of them
 * has a digit in its name; an empty set otherwise. A filename can only be read
 * against such a series when it is known (parseVoucherRefsFromFileName).
 *
 * Steps from one series to the next instead of reading the year's verifikat:
 * one small read for a year without such a series, and one per series for a
 * year with one, however many thousand verifikat it holds. Null when the year
 * has more than MAX_YEAR_SERIES: nothing can then be told from its series.
 */
export async function fetchYearSeriesIfAnyHasDigit(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<Set<string> | null> {
  const nextSeries = async (after: string | null, onlyWithDigit: boolean): Promise<string | null> => {
    let query = supabase
      .from('journal_entries')
      .select('source_voucher_series')
      .eq('company_id', companyId)
      .eq('fiscal_period_id', fiscalPeriodId)
      .in('status', ATTACHABLE_STATUSES)
      .not('source_voucher_number', 'is', null)
      .not('source_voucher_series', 'is', null)
    if (onlyWithDigit) query = query.filter('source_voucher_series', 'match', '[0-9]')
    if (after !== null) query = query.gt('source_voucher_series', after)
    const { data, error } = await query.order('source_voucher_series', { ascending: true }).limit(1)
    if (error) throw dbError(error, 'Failed to read the source series of the year')
    return (data?.[0] as Pick<VoucherRow, 'source_voucher_series'> | undefined)?.source_voucher_series ?? null
  }

  const series = new Set<string>()
  if ((await nextSeries(null, true)) === null) return series
  let next = await nextSeries(null, false)
  for (let step = 0; next !== null; step++) {
    if (step === MAX_YEAR_SERIES) return null
    series.add(normalizeSeries(next))
    next = await nextSeries(next, false)
  }
  return series
}

export async function fetchFiscalPeriods(
  supabase: SupabaseClient,
  companyId: string,
): Promise<FiscalPeriodRow[]> {
  return fetchAllRows<FiscalPeriodRow>(({ from, to }) =>
    supabase
      .from('fiscal_periods')
      .select('id, period_start, period_end, is_closed, locked_at')
      .eq('company_id', companyId)
      .order('id', { ascending: true })
      .range(from, to),
  )
}

/**
 * Our own label for a verifikat (`A47`), as opposed to the source label. Written
 * the same way, so the two differ only when the verifikat was renumbered.
 */
export function voucherLabel(entry: Pick<VoucherRow, 'voucher_series' | 'voucher_number'>): string | null {
  return entry.voucher_series && entry.voucher_number != null
    ? sourceRefText(entry.voucher_series, entry.voucher_number)
    : null
}

/** The label the source system used (`A31`), which is what filenames carry. */
export function sourceVoucherLabel(
  entry: Pick<VoucherRow, 'source_voucher_series' | 'source_voucher_number'>,
): string | null {
  return entry.source_voucher_series && entry.source_voucher_number != null
    ? sourceRefText(entry.source_voucher_series, entry.source_voucher_number)
    : null
}
