/**
 * What changed a filed momsdeklaration after it was filed: verifikat posted
 * into the filed period afterwards, rättelser of its verifikat, and dates
 * moved across its boundary.
 *
 * Filing freezes nothing. The ledger's freezes are the fiscal-year close and
 * lock and the company lock date, and a filing sets neither, so a back-dated
 * invoice, a correction on the original's date (storno-service keeps it) or a
 * voucher from an integration lands in a period Skatteverket already has. An
 * audit (2026-10-26) found about one filed declaration in eleven no longer matched the books,
 * and nothing had told the company. This says which filed period moved, by
 * how much per ruta, and through which verifikat. What the company does about
 * it (a corrected declaration, or moving the verifikat to an open period) is
 * its call; the change does not reach Skatteverket by itself.
 *
 * "After the filing" starts at the end of the Stockholm day of the latest
 * filing (a record carries the date only), and never before the period's own
 * last day (an old mark dated inside the period). The record keeps the first
 * filing date (a kvittens confirms a mark, it never moves it), so a corrected
 * declaration signed later through the Skatteverket connection is read from
 * the connection's own submission state: without it, every change the newer
 * declaration already carries would stay flagged. History imported after that
 * (the period was declared in an earlier system) is the books as filed: the
 * first import batch is the baseline and only what follows it counts.
 *
 * Which verifikat the rutor read is the SQL's decision, asked of the same
 * function get_vat_declaration_totals reads (vat_declaration_special_entries):
 * a tagged momsredovisning, the posted bokslut, a kontantmetod cut-off
 * reversal, a carried opening balance and a momsredovisning-shaped verifikat
 * are left out. Each counted verifikat moves the rutor by the fold the
 * declaration files (rutorChangeOfLines), with the company's own account
 * classification and the interim lines (17xx, 29xx) of a verifikat that books
 * a deferred or accrued invoice sale read as that sale (readDeferredSaleLines,
 * crm#1919): the invoice moves its whole sale, a month of its periodisering
 * nets to nothing. A sold anläggningstillgång moves ruta 05 by the underlag of
 * its moms (assetSaleUnderlag). What a line on 242x adds to ruta 05 as an
 * advance from a customer rests on the verifikat before it
 * (followCustomerAdvances), so the books are followed as they were filed and as
 * they are: an advance posted late into an earlier period moves this one too.
 *
 * Only verifikat move a filed period here. A change to how the declaration
 * reads verifikat it already holds (crm#1919 read the 29xx and 17xx lines of
 * a periodiserad invoice into ruta 05, a mark that a verifikat is or is not a
 * momsredovisning) moves its figure without being listed.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import type { VatDeclarationRutor } from '@/types'
import { roundOre } from '@/lib/money'
import { endOfDayIsoStockholm, todayIsoStockholm } from '@/lib/dates/iso'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { mapWithConcurrency } from '@/lib/concurrency'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { mailedFileBatches, previousSystemEntries } from '@/lib/bookkeeping/imported-entries'
import {
  assetSaleUnderlag,
  fetchAssetSales,
  fetchCustomerAdvanceBooks,
  fetchInvoiceDeferralShares,
  fetchVatSpecialEntries,
  followCustomerAdvances,
  hasCustomerAdvanceLine,
  isReadAsAssetSale,
  readDeferredSaleLines,
  type AdvanceEntry,
  type AdvanceHistory,
  type AssetSales,
  type CustomerAdvance,
  type InvoiceDeferralShares,
} from '@/lib/reports/vat-declaration'
import { fetchDynamicVatAccounts, type DynamicVatAccounts } from '@/lib/reports/vat-revenue-accounts'
import { createLogger } from '@/lib/logger'
import {
  momsredovisningShapeOfLines,
  rutorChangeOfLines,
  type VoucherImpactLine,
} from './voucher-vat-impact'
import { vatSubmissionStateKey, type VatFilingRecord } from './filing-record'
import { listVatFilings } from './filing-record-store'

const log = createLogger('vat/filed-period-changes')

type RutaKey = keyof VatDeclarationRutor
type RutorChange = Partial<Record<RutaKey, number>>
type ClassifiedAccounts = Pick<DynamicVatAccounts, 'mappingByAccount' | 'explicitAccounts'>

const RUTA_KEY = z.string().regex(/^ruta\d{2}$/)

export const VatFilingChangeSchema = z.object({
  changed_after: z
    .string()
    .describe('Changes count from this instant: the end of the filed day, or the end of a later history import.'),
  rutor_change: z
    .record(RUTA_KEY, z.number())
    .describe('Per ruta, the change since the filing, signed as filed (ruta49 positive = more moms att betala).'),
  verifikat: z
    .array(
      z.object({
        journal_entry_id: z.string().uuid(),
        voucher: z.string().describe('Series and number, e.g. A60.'),
        entry_date: z.string(),
        changed_at: z.string().describe('When it was posted, or when the rättelse was made.'),
        kind: z
          .enum(['posted', 'rattelse', 'redated'])
          .describe('posted: a verifikat posted after the filing; rattelse: lines corrected inline; redated: moved across the period boundary.'),
        rutor_change: z.record(RUTA_KEY, z.number()),
      }),
    )
    .describe('The verifikat behind the change, oldest first.'),
})

export type VatFilingChange = z.infer<typeof VatFilingChangeSchema> & { rutor_change: RutorChange }
export type VatFilingRecordWithChange = VatFilingRecord & { changed_after_filing: VatFilingChange | null }

/** Why vat_declaration_special_entries leaves a verifikat out of the rutor. */
const LEFT_OUT_REASONS = new Set(['kontantmetod_cutoff', 'carried_opening_balance', 'momsredovisning_shape'])

/** Ids per `.in()` filter: well inside PostgREST's URL limits. */
const IN_CHUNK = 200

interface EntryRow {
  id: string
  voucher_series: string | null
  voucher_number: number | null
  entry_date: string
  source_type: string | null
  status: string
  committed_at: string | null
  created_at: string
  import_batch_id: string | null
  reverses_id?: string | null
}

interface RattelseRow {
  id: string
  journal_entry_id: string
  rattelse_type: 'metadata' | 'lines'
  old_entry_date: string | null
  new_entry_date: string | null
  struck_lines: VoucherImpactLine[] | null
  added_lines: VoucherImpactLine[] | null
  created_at: string
}

interface LineRow extends VoucherImpactLine {
  id: string
  journal_entry_id: string
}


function postedAt(entry: EntryRow): string {
  return entry.committed_at ?? entry.created_at
}

function addInto(target: RutorChange, change: RutorChange, sign: 1 | -1 = 1): void {
  for (const [box, amount] of Object.entries(change) as Array<[RutaKey, number]>) {
    target[box] = roundOre((target[box] ?? 0) + sign * amount)
  }
}

function moved(change: RutorChange): RutorChange {
  return Object.fromEntries(Object.entries(change).filter(([, amount]) => amount !== 0)) as RutorChange
}

/**
 * How one verifikat's lines move the rutor, read as the declaration reads
 * them: an interim line (17xx or 29xx) of a deferred or accrued invoice sale
 * counts as that sale (readDeferredSaleLines, crm#1919), and an asset sale's
 * moms brings its underlag into ruta 05 (assetSaleUnderlag).
 */
function linesChange(
  entryId: string,
  lines: readonly VoucherImpactLine[] | null,
  accounts: ClassifiedAccounts,
  deferrals: InvoiceDeferralShares,
  assetSales: AssetSales,
): RutorChange {
  const change: RutorChange = rutorChangeOfLines(
    readDeferredSaleLines(
      entryId,
      (lines ?? []).map((line) => ({
        account_number: line.account_number,
        debit_amount: Number(line.debit_amount) || 0,
        credit_amount: Number(line.credit_amount) || 0,
      })),
      deferrals,
    ),
    accounts,
  )
  addInto(change, { ruta05: assetSaleUnderlag(entryId, lines ?? [], assetSales, accounts) })
  return change
}

/**
 * A verifikat's lines before the given inline rättelser, from its lines now:
 * each rättelse undone, newest first (its added lines taken off, its struck
 * lines put back). A line is matched by account and amounts.
 */
function linesBeforeRattelser(now: readonly VoucherImpactLine[], rows: readonly RattelseRow[]): VoucherImpactLine[] {
  const amount = (value: number) => roundOre(Number(value) || 0)
  const same = (a: VoucherImpactLine, b: VoucherImpactLine) =>
    a.account_number === b.account_number &&
    amount(a.debit_amount) === amount(b.debit_amount) &&
    amount(a.credit_amount) === amount(b.credit_amount)
  const lines = [...now]
  for (const row of [...rows].sort((a, b) => instant(b.created_at) - instant(a.created_at))) {
    for (const added of row.added_lines ?? []) {
      const at = lines.findIndex((line) => same(line, added))
      if (at >= 0) lines.splice(at, 1)
    }
    lines.push(...(row.struck_lines ?? []))
  }
  return lines
}

/**
 * The verifikat among `entries` that stood marked as no momsredovisning at
 * `asOf`: the latest mark made by then decides, and a storno follows its
 * original's, as vat_declaration_special_entries reads them.
 */
async function markedNotMomsredovisningAt(
  supabase: SupabaseClient,
  companyId: string,
  entries: readonly EntryRow[],
  asOf: string,
): Promise<Set<string>> {
  const ids = [...new Set(entries.flatMap((entry) => (entry.reverses_id ? [entry.id, entry.reverses_id] : [entry.id])))]
  const marks = await chunked(ids, async (chunk) =>
    fetchAllRows<{ journal_entry_id: string; action: string; created_at: string }>(({ from, to }) =>
      supabase
        .from('vat_momsredovisning_marks')
        .select('journal_entry_id, action, created_at, id')
        .eq('company_id', companyId)
        .in('journal_entry_id', chunk)
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .range(from, to),
    ),
  )
  const latest = new Map<string, string>()
  for (const mark of marks) {
    if (instant(mark.created_at) > instant(asOf) || latest.has(mark.journal_entry_id)) continue
    latest.set(mark.journal_entry_id, mark.action)
  }
  const marked = (id: string | null | undefined) => Boolean(id) && latest.get(id as string) === 'not_momsredovisning'
  return new Set(entries.filter((entry) => marked(entry.id) || marked(entry.reverses_id)).map((entry) => entry.id))
}

/** The books the advances from customers are followed through, for every filing at once. */
interface AdvanceBooks {
  /** As the rutor read them now, with those an inline rättelse took off 242x. */
  entries: AdvanceEntry[]
  /** Those with a line on 242x that an inline rättelse made a momsredovisning: read when filed, not now. */
  leftOutNow: AdvanceEntry[]
  /** The verifikat among them posted or corrected since the earliest baseline. */
  rows: Map<string, EntryRow>
  rattelser: Map<string, RattelseRow[]>
}

/** Null for a company with no advances: nearly every one. */
async function readAdvanceBooks(
  supabase: SupabaseClient,
  companyId: string,
  history: AdvanceHistory,
  rattelser: readonly RattelseRow[],
  rattelseEntries: ReadonlyMap<string, EntryRow>,
  earliest: string,
): Promise<AdvanceBooks | null> {
  const { read, momsredovisningar } = history
  const inHistory = new Set(read.map((entry) => entry.id))
  const struck = [...new Set(rattelser
    .filter((row) => !inHistory.has(row.journal_entry_id) && hasCustomerAdvanceLine(row.struck_lines ?? []))
    .map((row) => row.journal_entry_id))]
  const byShape = new Set(rattelser.filter((row) => row.rattelse_type === 'lines').map((row) => row.journal_entry_id))
  const leftOutNow = momsredovisningar.filter((entry) => byShape.has(entry.id))
  if (read.length === 0 && struck.length === 0 && leftOutNow.length === 0) return null
  const [struckLines, posted] = await Promise.all([
    chunked(struck, async (chunk) => fetchEntryLineRows(supabase, chunk)),
    chunked([...inHistory], async (chunk) =>
      fetchAllRows<EntryRow>(({ from, to }) =>
        supabase
          .from('journal_entries')
          .select('id, voucher_series, voucher_number, entry_date, source_type, status, committed_at, created_at, import_batch_id, reverses_id')
          .eq('company_id', companyId)
          .in('id', chunk)
          .gt('committed_at', earliest)
          .order('id')
          .range(from, to),
      ),
    ),
  ])
  const takenOff = struck.flatMap((id): AdvanceEntry[] => {
    const row = rattelseEntries.get(id)
    const lines = struckLines.filter((line) => line.journal_entry_id === id)
    // One with a 242x line still is in leftOutNow, or left out for a reason no rättelse of lines changes.
    if (!row || row.source_type === 'opening_balance' || row.source_type === 'vat_settlement' || hasCustomerAdvanceLine(lines)) return []
    return [{ id, entry_date: row.entry_date, voucher_number: row.voucher_number, reverses_id: row.reverses_id ?? null, lines }]
  })
  const byEntry = new Map<string, RattelseRow[]>()
  for (const row of rattelser) {
    if (row.rattelse_type === 'metadata' && row.old_entry_date === row.new_entry_date) continue
    byEntry.set(row.journal_entry_id, [...(byEntry.get(row.journal_entry_id) ?? []), row])
  }
  return {
    entries: [...read, ...takenOff],
    leftOutNow,
    rows: new Map([...posted, ...rattelseEntries.values()].map((row) => [row.id, row])),
    rattelser: byEntry,
  }
}

type AdvanceSince = { entry: EntryRow; at: string; kind: 'posted' | 'rattelse' | 'redated' }

/**
 * The verifikat with a line on 242x that changed after `baseline`, and the
 * books as they stood at it. `importedInto` says whether the filed period's
 * own verifikat were imported, `leftOutAsShape` whether the filing left out a
 * verifikat with these lines as a momsredovisning: both ask the database, and
 * only when a verifikat turns on the answer.
 */
async function advancesSince(
  books: AdvanceBooks,
  filing: VatFilingRecord,
  baseline: string,
  mailedBatches: ReadonlySet<string>,
  importedInto: () => Promise<boolean>,
  leftOutAsShape: (entry: EntryRow, lines: readonly VoucherImpactLine[]) => Promise<boolean>,
): Promise<{ changed: Map<string, AdvanceSince>; then: AdvanceEntry[] }> {
  const changed = new Map<string, AdvanceSince>()
  const then: AdvanceEntry[] = []
  const leftOutNow = new Set(books.leftOutNow)
  for (const entry of [...books.entries, ...books.leftOutNow]) {
    const row = books.rows.get(entry.id)
    if (row && instant(postedAt(row)) > instant(baseline)) {
      // Imported history of another period is the books as filed, whenever it
      // came, when the filed period was imported too: it was declared in the
      // earlier system. Its ingående balans too, which the import books last.
      // A mailed SIE file's is no history (baselineAfterImports).
      const balance = row.source_type === 'opening_balance' && Boolean(row.import_batch_id)
      const history = (balance || (row.source_type === 'import' && !inPeriod(row.entry_date, filing))) &&
        !mailedBatches.has(row.import_batch_id ?? '') && row.entry_date <= filing.period_end && await importedInto()
      // Moved out of the filed period since: the filing's baseline no longer
      // tells what it read of it, so it is read as it is now both times.
      const movedOut = (books.rattelser.get(entry.id) ?? []).some((r) => inPeriod(r.old_entry_date, filing))
      if (history && movedOut) {
        then.push(entry)
        continue
      }
      if (!history) {
        if (entry.entry_date <= filing.period_end) changed.set(entry.id, { entry: row, at: postedAt(row), kind: 'posted' })
        continue
      }
    }
    const since = (books.rattelser.get(entry.id) ?? []).filter((r) => instant(r.created_at) > instant(baseline))
    if (!row || since.length === 0) {
      // A momsredovisning already when the filing was made: left out then too.
      if (!leftOutNow.has(entry)) then.push(entry)
      continue
    }
    const [first] = since.filter((r) => r.rattelse_type === 'metadata').sort((a, b) => instant(a.created_at) - instant(b.created_at))
    const before = { ...entry, entry_date: first?.old_entry_date ?? entry.entry_date, lines: linesBeforeRattelser(entry.lines.map(asImpactLine), since) }
    // An ingående balans is one whatever shape its lines have.
    if (entry.openingBalance || !since.some((r) => r.rattelse_type === 'lines') || !(await leftOutAsShape(row, before.lines))) then.push(before)
    if (entry.entry_date > filing.period_end && before.entry_date > filing.period_end) continue
    const last = since.reduce((a, b) => (instant(b.created_at) > instant(a.created_at) ? b : a))
    changed.set(entry.id, { entry: row, at: last.created_at, kind: last.rattelse_type === 'lines' ? 'rattelse' : 'redated' })
  }
  return { changed, then }
}

function asImpactLine(line: AdvanceEntry['lines'][number]): VoucherImpactLine {
  return { account_number: line.account_number, debit_amount: Number(line.debit_amount) || 0, credit_amount: Number(line.credit_amount) || 0 }
}

function inPeriod(date: string | null, filing: VatFilingRecord): boolean {
  return date !== null && filing.period_start <= date && date <= filing.period_end
}

const instant = (iso: string) => Date.parse(iso)

/**
 * The instant changes start counting for a filing, before history imports.
 * A signing through the connection on or after the record's date is the
 * latest filing and has an exact instant (the kvittens cron's), so it is
 * used as is. Otherwise the end of the record's filed day: a mark carries the
 * date only. Never before the end of the period's last day (an old mark dated
 * inside the period).
 */
export function filingBaseline(
  filing: Pick<VatFilingRecord, 'filed_on' | 'period_end'>,
  connectionSignedAt?: string | null,
): string {
  const periodEnd = endOfDayIsoStockholm(filing.period_end)
  if (connectionSignedAt && todayIsoStockholm(new Date(connectionSignedAt)) >= filing.filed_on) {
    return instant(connectionSignedAt) > instant(periodEnd) ? connectionSignedAt : periodEnd
  }
  return endOfDayIsoStockholm(filing.filed_on > filing.period_end ? filing.filed_on : filing.period_end)
}

/**
 * When each period was last signed through the Skatteverket connection, by
 * submission key: the kvittens cron's updatedAt on a `signed` submission
 * state (extension_data, extension skatteverket). Empty when the extension is
 * off or nothing was filed through it.
 */
async function connectionSignings(supabase: SupabaseClient, companyId: string): Promise<Map<string, string>> {
  const rows = await fetchAllRows<{ id: string; key: string; value: unknown }>(({ from, to }) =>
    supabase
      .from('extension_data')
      .select('id, key, value')
      .eq('company_id', companyId)
      .eq('extension_id', 'skatteverket')
      .like('key', 'submission_%')
      .order('id')
      .range(from, to),
  )
  const signedAt = new Map<string, string>()
  for (const row of rows) {
    const state = parseSubmissionState(row.value)
    if (state?.status !== 'signed' || typeof state.updatedAt !== 'string' || Number.isNaN(instant(state.updatedAt))) continue
    signedAt.set(row.key, state.updatedAt)
  }
  return signedAt
}

/** The stored submission state: a JSON object, or the same object stored as a JSON string. */
function parseSubmissionState(value: unknown): { status?: unknown; updatedAt?: unknown } | null {
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as { status?: unknown; updatedAt?: unknown }
    } catch {
      // Not JSON: a state this module cannot read carries no signing date.
      return null
    }
  }
  return value && typeof value === 'object' ? (value as { status?: unknown; updatedAt?: unknown }) : null
}

/**
 * The baseline after history imported once the period was filed: the end of
 * the first import batch posted after `after`, or `after` itself. A mailed
 * SIE file's batch (`mailedBatches`, imported-entries.ts) is no history: it
 * adds verifikat to the books kept here, so each one is a change like any
 * other.
 */
export function baselineAfterImports(
  entries: readonly EntryRow[],
  after: string,
  mailedBatches: ReadonlySet<string> = new Set(),
): string {
  const imports = entries
    .filter((entry) => entry.source_type === 'import' && instant(postedAt(entry)) > instant(after))
    .filter((entry) => entry.import_batch_id === null || !mailedBatches.has(entry.import_batch_id))
    .sort((a, b) => instant(postedAt(a)) - instant(postedAt(b)))
  if (imports.length === 0) return after
  const first = imports[0]
  const batch = imports.filter((entry) =>
    first.import_batch_id === null ? entry.id === first.id : entry.import_batch_id === first.import_batch_id,
  )
  return batch.map(postedAt).reduce((latest, at) => (instant(at) > instant(latest) ? at : latest))
}

/** Filing periods read at the same time: bounded, so a long history never fans out unbounded. */
const FILING_READ_CONCURRENCY = 6

async function fetchEntryLineRows(supabase: SupabaseClient, entryIds: string[]): Promise<LineRow[]> {
  return fetchAllRows<LineRow>(({ from, to }) =>
    supabase
      .from('journal_entry_lines')
      .select('id, journal_entry_id, account_number, debit_amount, credit_amount')
      .in('journal_entry_id', entryIds)
      .order('id')
      .range(from, to),
  )
}

/** Whether the filed period holds verifikat of the previous system: it was declared there, or from what came from there. */
async function importedInto(supabase: SupabaseClient, companyId: string, filing: VatFilingRecord): Promise<boolean> {
  const { data, error } = await previousSystemEntries(supabase, 'id')
    .eq('company_id', companyId)
    .in('status', ['posted', 'reversed'])
    .gte('entry_date', filing.period_start)
    .lte('entry_date', filing.period_end)
    .limit(1)
  if (error) throw error
  return (data ?? []).length > 0
}

async function chunked<T>(ids: readonly string[], read: (chunk: string[]) => Promise<T[]>): Promise<T[]> {
  const rows: T[] = []
  for (let i = 0; i < ids.length; i += IN_CHUNK) rows.push(...(await read(ids.slice(i, i + IN_CHUNK))))
  return rows
}

/**
 * Every filing record with the change made to its period since it was filed,
 * or null when the period's declaration still reads as filed. Read-only.
 */
export async function withChangesAfterFiling(
  supabase: SupabaseClient,
  companyId: string,
  filings: readonly VatFilingRecord[],
): Promise<VatFilingRecordWithChange[]> {
  if (filings.length === 0) return []
  const signings = await connectionSignings(supabase, companyId)
  const baselineOf = (filing: VatFilingRecord) =>
    filingBaseline(filing, signings.get(vatSubmissionStateKey(filing.period_end)))
  const earliest = filings.map(baselineOf).reduce((min, at) => (instant(at) < instant(min) ? at : min))
  // The verifikat posted into each filed period after its baseline, read for
  // every filing at once (a few at a time): the VAT page waits on this, and a
  // monthly filer has 60 filings after five years, which read one after
  // another took over a second. Most periods have none, so the reads below
  // run only for the few that changed.
  const lateEntriesRead = mapWithConcurrency(filings, FILING_READ_CONCURRENCY, (filing) =>
    fetchAllRows<EntryRow>(({ from, to }) =>
      supabase
        .from('journal_entries')
        .select('id, voucher_series, voucher_number, entry_date, source_type, status, committed_at, created_at, import_batch_id, reverses_id')
        .eq('company_id', companyId)
        .in('status', ['posted', 'reversed'])
        .gte('entry_date', filing.period_start)
        .lte('entry_date', filing.period_end)
        // Every posted verifikat carries committed_at (set_committed_at
        // stamps the commit; none is null on seen 2026-10-28).
        .gt('committed_at', baselineOf(filing))
        .order('id')
        .range(from, to),
    ),
  )

  const [rattelser, closing, lateEntries] = await Promise.all([
    fetchAllRows<RattelseRow>(({ from, to }) =>
      supabase
        .from('journal_entry_rattelse_log')
        .select('id, journal_entry_id, rattelse_type, old_entry_date, new_entry_date, struck_lines, added_lines, created_at')
        .eq('company_id', companyId)
        .gt('created_at', earliest)
        .order('id')
        .range(from, to),
    ),
    fetchAllRows<{ closing_entry_id: string }>(({ from, to }) =>
      supabase
        .from('fiscal_periods')
        .select('closing_entry_id')
        .eq('company_id', companyId)
        .not('closing_entry_id', 'is', null)
        .order('id')
        .range(from, to),
    ),
    lateEntriesRead,
  ])
  const closingIds = new Set(closing.map((row) => row.closing_entry_id))
  const rattelseEntries = new Map(
    (
      await chunked([...new Set(rattelser.map((row) => row.journal_entry_id))], async (chunk) =>
        fetchAllRows<EntryRow>(({ from, to }) =>
          supabase
            .from('journal_entries')
            // Literal, not a shared constant: tests/schema/no-phantom-columns
            // checks selected columns against the schema and cannot see
            // through one.
            .select('id, voucher_series, voucher_number, entry_date, source_type, status, committed_at, created_at, import_batch_id, reverses_id')
            .eq('company_id', companyId)
            .in('id', chunk)
            .order('id')
            .range(from, to),
        ),
      )
    ).map((entry) => [entry.id, entry]),
  )

  const lastDay = [...filings.map((filing) => filing.period_end), ...rattelser.map((row) => row.new_entry_date ?? '')].reduce((a, b) => (a > b ? a : b))
  const advanceBooks = await readAdvanceBooks(
    supabase, companyId, await fetchCustomerAdvanceBooks(supabase, companyId, lastDay), rattelser, rattelseEntries, earliest,
  )
  let advancesNow: Map<string, CustomerAdvance> | null = null

  let accounts: ClassifiedAccounts | null = null
  let deferrals: InvoiceDeferralShares | null = null
  let assetSales: AssetSales | null = null
  let taxAccounts: string[] | null = null
  /** Whether the rutor left a verifikat with these lines out at `asOf`, as a momsredovisning no mark made by then said it was not. */
  const leftOutAsShapeAt = async (entry: EntryRow, lines: readonly VoucherImpactLine[], asOf: string): Promise<boolean> => {
    taxAccounts ??= await skattekontoShapeAccounts(supabase, companyId)
    if (!momsredovisningShapeOfLines(lines, taxAccounts, { storno: Boolean(entry.reverses_id) })) return false
    return !(await markedNotMomsredovisningAt(supabase, companyId, [entry], asOf)).has(entry.id)
  }
  const result: VatFilingRecordWithChange[] = []
  const importedBatches = [...lateEntries.flat(), ...(advanceBooks?.rows.values() ?? [])]
    .filter((entry) => entry.source_type === 'import')
    .map((entry) => entry.import_batch_id)
  const mailedBatches = importedBatches.length > 0
    ? await mailedFileBatches(supabase, companyId, importedBatches)
    : new Set<string>()

  for (const [index, filing] of filings.entries()) {
    const after = baselineOf(filing)
    const entries = lateEntries[index]
    const baseline = baselineAfterImports(entries, after, mailedBatches)
    const late = entries.filter((entry) => instant(postedAt(entry)) > instant(baseline))
    const rattelseRows = rattelser.filter((row) => {
      if (instant(row.created_at) <= instant(baseline)) return false
      const entry = rattelseEntries.get(row.journal_entry_id)
      // A verifikat posted after the baseline is counted whole by its current
      // lines and date; only one the filing already read moves by a rättelse.
      if (!entry || instant(postedAt(entry)) > instant(baseline)) return false
      if (row.rattelse_type === 'lines') return inPeriod(entry.entry_date, filing)
      return row.old_entry_date !== row.new_entry_date &&
        inPeriod(row.old_entry_date, filing) !== inPeriod(row.new_entry_date, filing)
    })
    const leftOutAsShape = (entry: EntryRow, lines: readonly VoucherImpactLine[]) => leftOutAsShapeAt(entry, lines, baseline)
    let imported: Promise<boolean> | null = null
    const advances = advanceBooks &&
      await advancesSince(advanceBooks, filing, baseline, mailedBatches, () => (imported ??= importedInto(supabase, companyId, filing)), leftOutAsShape)
    if (late.length === 0 && rattelseRows.length === 0 && !advances?.changed.size) {
      result.push({ ...filing, changed_after_filing: null })
      continue
    }

    accounts ??= await fetchDynamicVatAccounts(supabase, companyId)
    deferrals ??= await fetchInvoiceDeferralShares(supabase, companyId)
    assetSales ??= await fetchAssetSales(supabase, companyId)
    // Ruta 05 of the period's advances now less what the filing read, on the
    // verifikat that changed. A delivery that did not change itself, but reads
    // otherwise since an advance before it did, is on the last one that did.
    const advanceChange = new Map<string, number>()
    const lastAdvance = [...(advances?.changed.values() ?? [])].reduce<AdvanceSince | null>(
      (a, b) => (a && instant(a.at) >= instant(b.at) ? a : b), null,
    )
    if (advanceBooks && advances && lastAdvance) {
      advancesNow ??= followCustomerAdvances(advanceBooks.entries, accounts, deferrals)
      const filed = followCustomerAdvances(advances.then, accounts, deferrals)
      for (const [entries, read, sign] of [[advanceBooks.entries, advancesNow, 1], [advances.then, filed, -1]] as const) {
        for (const entry of entries) {
          const amount = read.get(entry.id)?.underlag
          if (!amount || !inPeriod(entry.entry_date, filing) || isReadAsAssetSale(entry.id, entry.lines, assetSales, accounts)) continue
          const on = advances.changed.has(entry.id) ? entry.id : lastAdvance.entry.id
          advanceChange.set(on, roundOre((advanceChange.get(on) ?? 0) + sign * amount))
        }
      }
    }
    if (late.length === 0 && rattelseRows.length === 0 && advanceChange.size === 0) {
      result.push({ ...filing, changed_after_filing: null })
      continue
    }

    const special = await fetchVatSpecialEntries(supabase, companyId, filing.period_start, filing.period_end)
    const leftOut = new Set(special.filter((row) => LEFT_OUT_REASONS.has(row.reason)).map((row) => row.journal_entry_id))
    const readByRutor = (entry: EntryRow) =>
      entry.source_type !== 'vat_settlement' &&
      !(entry.status === 'posted' && closingIds.has(entry.id)) &&
      !leftOut.has(entry.id)
    // Read or left out whatever its lines: a tagged momsredovisning, the
    // bokslut, and every verifikat the SQL names for another reason (an
    // opening balance chain member, a kontantmetod cut-off reversal), which
    // the shapes never apply to.
    const namedOtherwise = new Set(
      special
        .filter((row) => row.reason !== 'momsredovisning_shape')
        .map((row) => row.journal_entry_id),
    )
    const shapesDoNotApply = (entry: EntryRow) =>
      entry.source_type === 'vat_settlement' ||
      (entry.status === 'posted' && closingIds.has(entry.id)) ||
      namedOtherwise.has(entry.id)

    const redated = new Map<string, RattelseRow[]>()
    for (const row of rattelseRows) {
      if (row.rattelse_type === 'metadata') redated.set(row.journal_entry_id, [...(redated.get(row.journal_entry_id) ?? []), row])
    }
    const lineCorrected = new Map<string, RattelseRow[]>()
    for (const row of rattelseRows) {
      if (row.rattelse_type === 'lines') lineCorrected.set(row.journal_entry_id, [...(lineCorrected.get(row.journal_entry_id) ?? []), row])
    }
    const lineIds = [
      ...late.filter(readByRutor).map((entry) => entry.id),
      ...redated.keys(),
      ...lineCorrected.keys(),
    ]
    const lines = await chunked([...new Set(lineIds)], async (chunk) => fetchEntryLineRows(supabase, chunk))
    const linesOf = (entryId: string) => lines.filter((line) => line.journal_entry_id === entryId)

    const total: RutorChange = {}
    const verifikat: VatFilingChange['verifikat'] = []
    const record = (entry: EntryRow, changedAt: string, kind: 'posted' | 'rattelse' | 'redated', ownChange: RutorChange) => {
      const change = { ...ownChange }
      addInto(change, { ruta05: advanceChange.get(entry.id) ?? 0 })
      advanceChange.delete(entry.id)
      const nonZero = moved(change)
      if (Object.keys(nonZero).length === 0) return
      addInto(total, nonZero)
      verifikat.push({
        journal_entry_id: entry.id,
        voucher: formatVoucher(entry),
        entry_date: entry.entry_date,
        changed_at: changedAt,
        kind,
        rutor_change: nonZero,
      })
    }

    for (const entry of late) {
      if (readByRutor(entry)) record(entry, postedAt(entry), 'posted', linesChange(entry.id, linesOf(entry.id), accounts, deferrals, assetSales))
    }

    // An inline rättelse can move a verifikat into or out of a momsredovisning
    // shape. The filing read its lines as they were, or left it out, and the
    // rutor now read them as they are, or leave it out, so its rättelser do
    // not add up to the change: such a verifikat is recorded whole, at its
    // latest rättelse. So is one that sells an anläggningstillgång, whose
    // underlag is read off all its lines (assetSaleUnderlag). Any other read
    // both then and now moves by each rättelse's own lines. A verifikat also
    // redated is counted whole by its redate, below.
    const latestOf = (rows: RattelseRow[]) => rows.reduce((a, b) => (instant(b.created_at) > instant(a.created_at) ? b : a))
    const turned = new Map<string, { last: RattelseRow; change: RutorChange }>()
    if (lineCorrected.size > 0) {
      taxAccounts ??= await skattekontoShapeAccounts(supabase, companyId)
      const tax = taxAccounts
      const shaped = (entry: EntryRow, lines: readonly VoucherImpactLine[]) =>
        momsredovisningShapeOfLines(lines, tax, { storno: Boolean(entry.reverses_id) }) !== null
      const wasShaped: Array<{ entry: EntryRow; rows: RattelseRow[]; before: VoucherImpactLine[] }> = []
      for (const [entryId, rows] of lineCorrected) {
        const entry = rattelseEntries.get(entryId) as EntryRow
        if (shapesDoNotApply(entry) || redated.has(entryId)) continue
        const before = linesBeforeRattelser(linesOf(entryId), rows)
        if (shaped(entry, before)) {
          wasShaped.push({ entry, rows, before })
        } else if (!readByRutor(entry)) {
          // Read when filed, a momsredovisning now: what the filing read goes.
          const change: RutorChange = {}
          addInto(change, linesChange(entryId, before, accounts, deferrals, assetSales), -1)
          turned.set(entryId, { last: latestOf(rows), change })
        } else if (assetSales.has(entryId)) {
          const change = linesChange(entryId, linesOf(entryId), accounts, deferrals, assetSales)
          addInto(change, linesChange(entryId, before, accounts, deferrals, assetSales), -1)
          turned.set(entryId, { last: latestOf(rows), change })
        }
      }
      if (wasShaped.length > 0) {
        // A momsredovisning when filed: read then only if a mark made by then said otherwise.
        const markedThen = await markedNotMomsredovisningAt(supabase, companyId, wasShaped.map(({ entry }) => entry), baseline)
        for (const { entry, rows, before } of wasShaped) {
          const change: RutorChange = {}
          if (readByRutor(entry)) addInto(change, linesChange(entry.id, linesOf(entry.id), accounts, deferrals, assetSales))
          if (markedThen.has(entry.id)) addInto(change, linesChange(entry.id, before, accounts, deferrals, assetSales), -1)
          turned.set(entry.id, { last: latestOf(rows), change })
        }
      }
    }
    for (const row of rattelseRows) {
      if (row.rattelse_type !== 'lines' || redated.has(row.journal_entry_id)) continue
      const entry = rattelseEntries.get(row.journal_entry_id) as EntryRow
      const whole = turned.get(entry.id)
      if (whole) {
        if (whole.last === row) record(entry, row.created_at, 'rattelse', whole.change)
        continue
      }
      if (!readByRutor(entry)) continue
      const change = linesChange(entry.id, row.added_lines, accounts, deferrals, assetSales)
      addInto(change, linesChange(entry.id, row.struck_lines, accounts, deferrals, assetSales), -1)
      record(entry, row.created_at, 'rattelse', change)
    }
    // A redated verifikat, whole: what the rutor read of it now, less what the
    // filing read. Its lines may be corrected as well, before or after the
    // move, and a rättelse made while it is dated outside the period is not in
    // rattelseRows, so the lines the filing read are taken from the log.
    for (const [entryId, moves] of redated) {
      const entry = rattelseEntries.get(entryId) as EntryRow
      const change: RutorChange = {}
      if (inPeriod(entry.entry_date, filing) && readByRutor(entry)) {
        addInto(change, linesChange(entryId, linesOf(entryId), accounts, deferrals, assetSales))
      }
      const first = moves.reduce((a, b) => (instant(b.created_at) < instant(a.created_at) ? b : a))
      if (inPeriod(first.old_entry_date, filing) && entry.source_type !== 'vat_settlement' && !closingIds.has(entryId)) {
        const before = linesBeforeRattelser(
          linesOf(entryId),
          rattelser.filter((row) =>
            row.journal_entry_id === entryId && row.rattelse_type === 'lines' && instant(row.created_at) > instant(baseline)),
        )
        // The period's special entries name the shape of what is dated in it
        // now, so the shape is judged on the lines themselves, as a staged
        // voucher is. A shaped verifikat was read by the filing only if a mark
        // made by then said so.
        if (!(await leftOutAsShape(entry, before))) {
          addInto(change, linesChange(entryId, before, accounts, deferrals, assetSales), -1)
        }
      }
      record(entry, latestOf(moves).created_at, 'redated', change)
    }

    if (lastAdvance) {
      const rest = [...advanceChange.values()].reduce((sum, amount) => sum + amount, 0)
      advanceChange.clear()
      record(lastAdvance.entry, lastAdvance.at, lastAdvance.kind, { ruta05: rest })
    }

    const change = moved(total)
    result.push({
      ...filing,
      changed_after_filing: Object.keys(change).length === 0
        ? null
        : {
            changed_after: baseline,
            rutor_change: change,
            verifikat: verifikat.sort((a, b) => instant(a.changed_at) - instant(b.changed_at)),
          },
    })
  }
  return result
}

/**
 * The company's filing records with what changed each period since it was
 * filed, for every door that lists filings (the VAT page, v1, MCP). The list
 * is what the VAT page opens its period from, so a failed change read does
 * not take it down: every record then answers null and the failure is logged.
 */
export async function listVatFilingsWithChanges(
  supabase: SupabaseClient,
  companyId: string,
): Promise<VatFilingRecordWithChange[]> {
  const filings = await listVatFilings(supabase, companyId)
  try {
    return await withChangesAfterFiling(supabase, companyId, filings)
  } catch (err) {
    log.error('changes after filing could not be read', err as Error, { companyId })
    return filings.map((filing) => ({ ...filing, changed_after_filing: null }))
  }
}

async function skattekontoShapeAccounts(supabase: SupabaseClient, companyId: string): Promise<string[]> {
  const { data, error } = await supabase.rpc('skattekonto_shape_accounts', { p_company_id: companyId })
  if (error) throw error
  if (!Array.isArray(data) || !data.every((account) => typeof account === 'string')) {
    throw new Error('skattekonto_shape_accounts returned no account list')
  }
  return data
}
