/**
 * Backtest of the inflow sorter (src/lib/intake/sorter.ts): where its content
 * stage would have put the inbox items of the last days, against what people
 * did with them.
 *
 * READ-ONLY: the client refuses any request that is not a GET or a HEAD
 * before it is sent, every read of an item, a removed item or a document
 * names one company, and nothing is written anywhere. The output is counts
 * only: never an item's text, a name, an amount or an id.
 *
 *   npx tsx --conditions react-server scripts/intake/sorter-backtest.ts [--days 90] [--company <uuid>]...
 *
 * Without --company every company is read, one at a time. It reads
 * NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY from the environment,
 * else from .env.local.
 *
 * What people did, per item (OUTCOMES, the first that holds):
 *   removed     deleted from the Inkorg (its row kept on the decision, suggestion_log.removed_item);
 *   registered  registered as a supplier invoice;
 *   booked      booked on a verifikat, or its document sits on one;
 *   paired      paired with a bank row, not booked yet;
 *   dokument    routed to Dokument by Arkiv;
 *   open        none of these yet.
 *
 * What the sorter is given is read as it stands today, not as it stood when
 * the item arrived: the reading (a person's corrections included), Arkiv's
 * type, the matched supplier card, the bank-match proposal (never the pairing
 * itself, which is an outcome), and for reminders, copies and credit notes
 * the supplier invoices registered today (never the item's own). Arkiv's type
 * counts as the model's: who typed it is not stored. Whether a company sees
 * Dokument is read from company_features and the allow-list in the
 * environment the script runs with.
 *
 * Every item the sorter would move out of Inkommande is broken down further,
 * per destination and reason: by the kind the sorter read (sortableKind), by
 * Arkiv's document type, and, for the ones people booked, by whether that
 * verifikat touched the skattekonto (1630) or a cost account (BAS classes 4
 * to 7). Counts only, as everywhere else.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { fileURLToPath } from 'node:url'
import { isArkivSectionEnabled } from '@/lib/arkiv/flag'
import { setCompanyFeatureRows } from '@/lib/company-features/rollout'
import { isDocType, UNDERLAG_DOC_TYPES } from '@/lib/documents/classify/taxonomy'
import { isBankMatchEvidenceLevel } from '@/lib/documents/inbox-bank-match'
import {
  documentRoleOf,
  putInUnderlagByAPerson,
  sortableKind,
  sortReading,
  SORT_DESTINATIONS,
  SORT_REASONS,
  type SortableReading,
  type SortDecision,
  type SortDestination,
  type SortFacts,
  type SortReason,
  type SortReadingInput,
} from '@/lib/intake/sorter'
import { intakeSourceForInboxItem } from '@/lib/intake/sources'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { creditNoteFromReading, resolveCreditTarget } from '@/lib/supplier-invoices/credit-target'
import { lookupSupplierInvoiceDuplicates } from '@/lib/supplier-invoices/duplicate-lookup'

export const OUTCOMES = ['removed', 'registered', 'booked', 'paired', 'dokument', 'open'] as const
export type Outcome = (typeof OUTCOMES)[number]

/** The item columns the backtest reads. */
export interface BacktestItem {
  id: string
  created_at: string
  source: string | null
  channel_context: { intake_source?: unknown; channel?: unknown } | null
  kind_hint: string | null
  extracted_data: Record<string, unknown> | null
  document_id: string | null
  matched_supplier_id: string | null
  created_supplier_invoice_id: string | null
  created_journal_entry_id: string | null
  matched_transaction_id: string | null
  bank_match_transaction_id: string | null
  bank_match_evidence_level: string | null
  routed_to_arkiv_at: string | null
}

/** The document columns the backtest reads. */
export interface BacktestDocument {
  id: string
  upload_source: string | null
  file_name: string | null
  journal_entry_id: string | null
  doc_type: string | null
  admission_state: string | null
}

/** What the backtest reads, behind one seam: the database in a run, invented rows in a test. */
export interface BacktestReader {
  companyIds(): Promise<string[]>
  /** The company's items created since `since`. */
  items(companyId: string, since: string): Promise<BacktestItem[]>
  /** The company's items deleted from the Inkorg, as they were deleted, created since `since`. */
  removedItems(companyId: string, since: string): Promise<BacktestItem[]>
  documents(companyId: string, ids: string[]): Promise<BacktestDocument[]>
  dokumentSectionOpen(companyId: string): boolean
  registeredInvoice(companyId: string, item: BacktestItem): Promise<SortFacts['registeredInvoice']>
  creditTarget(companyId: string, item: BacktestItem): Promise<SortFacts['creditTarget']>
  /** The account numbers each of the company's verifikat books on, by verifikat id. */
  entryAccounts(companyId: string, entryIds: string[]): Promise<Map<string, string[]>>
}

/** What people did with the item, the first that holds (see the header). */
export function outcomeOf(item: BacktestItem, document: BacktestDocument | null, removed: boolean): Outcome {
  if (removed) return 'removed'
  if (item.created_supplier_invoice_id) return 'registered'
  if (item.created_journal_entry_id || document?.journal_entry_id) return 'booked'
  if (item.matched_transaction_id) return 'paired'
  if (item.routed_to_arkiv_at) return 'dokument'
  return 'open'
}

const UNDERLAG: ReadonlySet<string> = new Set(UNDERLAG_DOC_TYPES)

/** The sorter's input for an item, from its own columns, its document and the facts looked up for it. */
export function sortInputOf(
  item: BacktestItem,
  document: BacktestDocument | null,
  looked: Pick<SortFacts, 'registeredInvoice' | 'creditTarget' | 'dokumentSectionOpen'>,
): SortReadingInput {
  const level = item.bank_match_evidence_level
  const arkivType = document?.doc_type && document.admission_state === 'admitted' ? document.doc_type : null
  return {
    door: intakeSourceForInboxItem({
      source: item.source,
      channel_context: item.channel_context,
      document_upload_source: document?.upload_source ?? null,
      document_file_name: document?.file_name ?? null,
    }),
    reading: item.extracted_data as SortableReading | null,
    kindHint: item.kind_hint,
    facts: {
      personUpload: putInUnderlagByAPerson(item, document?.upload_source),
      supplierId: item.matched_supplier_id,
      registeredInvoice: looked.registeredInvoice ?? null,
      creditTarget: looked.creditTarget ?? null,
      bankMatch:
        item.bank_match_transaction_id && isBankMatchEvidenceLevel(level)
          ? { transactionId: item.bank_match_transaction_id, level }
          : null,
      arkiv: arkivType ? { docType: arkivType, underlag: UNDERLAG.has(arkivType), decidedBy: 'model' } : null,
      dokumentSectionOpen: looked.dokumentSectionOpen === true,
    },
  }
}

/** Which lookups the sorter would ask for an item: only those its rules read. */
export function lookupsFor(item: BacktestItem): { registeredInvoice: boolean; creditTarget: boolean } {
  const reading = item.extracted_data as SortableReading | null
  if (!reading || !item.matched_supplier_id) return { registeredInvoice: false, creditTarget: false }
  const kind = sortableKind(reading, item.kind_hint)
  const role = documentRoleOf(reading, kind)
  return {
    registeredInvoice: role === 'reminder' || role === 'copy',
    creditTarget: kind === 'credit_note' && !!reading.invoice?.creditedInvoiceNumber?.trim(),
  }
}

type Matrix = Record<SortDestination, Record<Outcome, number>>

/** What a booked verifikat touched: the skattekonto (1630), a cost account (BAS classes 4 to 7), both or neither. */
export const BOOKING_TOUCHES = ['skattekonto', 'cost', 'both', 'neither', 'not_read'] as const
export type BookingTouch = (typeof BOOKING_TOUCHES)[number]

/** Account numbers are identifiers: told by their leading digits, never by arithmetic. */
export function bookingTouch(accounts: readonly string[] | null | undefined): BookingTouch {
  if (!accounts) return 'not_read'
  const skattekonto = accounts.some((account) => account.startsWith('1630'))
  const cost = accounts.some((account) => /^[4-7]/.test(account))
  return skattekonto && cost ? 'both' : skattekonto ? 'skattekonto' : cost ? 'cost' : 'neither'
}

/** One decision that moves an item out of Inkommande, broken down. */
export interface MovedOut {
  items: number
  /** By the kind the sorter read ('none' when it read none). */
  kinds: Map<string, number>
  /** By Arkiv's document type ('none' when it has not typed it). */
  docTypes: Map<string, number>
  /** The booked ones, by what their verifikat touched. */
  booked: Record<BookingTouch, number>
}

export interface BacktestTally {
  companies: number
  items: number
  removed: number
  /** Destination by outcome, per door ('unknown_door' when the door cannot be told). */
  byDoor: Map<string, Matrix>
  reasons: Map<SortReason, number>
  /** Every decision out of Inkommande, by `${destination} ${reason}`. */
  movedOut: Map<string, MovedOut>
}

const emptyMatrix = (): Matrix =>
  Object.fromEntries(SORT_DESTINATIONS.map((d) => [d, Object.fromEntries(OUTCOMES.map((o) => [o, 0]))])) as Matrix

export function emptyTally(): BacktestTally {
  return { companies: 0, items: 0, removed: 0, byDoor: new Map(), reasons: new Map(), movedOut: new Map() }
}

const bump = (counts: Map<string, number>, key: string): void => {
  counts.set(key, (counts.get(key) ?? 0) + 1)
}

/** Counts an item the sorter moves out of Inkommande; a booked one with what its verifikat touched. */
export function countMovedOut(
  tally: BacktestTally,
  decision: { destination: SortDestination; reason: SortReason },
  facts: { kind: string | null; docType: string | null; outcome: Outcome; touch: BookingTouch | null },
): void {
  if (decision.destination === 'inkommande') return
  const key = `${decision.destination} ${decision.reason}`
  const entry =
    tally.movedOut.get(key) ??
    ({ items: 0, kinds: new Map(), docTypes: new Map(), booked: Object.fromEntries(BOOKING_TOUCHES.map((t) => [t, 0])) } as MovedOut)
  entry.items += 1
  bump(entry.kinds, facts.kind ?? 'none')
  // Arkiv's types are a closed list; anything else is not printed as written.
  bump(entry.docTypes, facts.docType ? (isDocType(facts.docType) ? facts.docType : 'unlisted') : 'none')
  if (facts.outcome === 'booked') entry.booked[facts.touch ?? 'not_read'] += 1
  tally.movedOut.set(key, entry)
}

/** The verifikat a booked item sits on: its own, else the one that holds its document. */
export function bookedEntryOf(item: BacktestItem, document: BacktestDocument | null): string | null {
  return item.created_journal_entry_id ?? document?.journal_entry_id ?? null
}

export function countDecision(tally: BacktestTally, door: string, destination: SortDestination, reason: SortReason, outcome: Outcome): void {
  const matrix = tally.byDoor.get(door) ?? emptyMatrix()
  matrix[destination][outcome] += 1
  tally.byDoor.set(door, matrix)
  tally.reasons.set(reason, (tally.reasons.get(reason) ?? 0) + 1)
  tally.items += 1
  if (outcome === 'removed') tally.removed += 1
}

const DOCUMENT_CHUNK = 100

/** Sort every item of the window and count it against what people did. */
export async function runSorterBacktest(
  reader: BacktestReader,
  options: { days: number; companyIds?: string[]; now?: Date },
): Promise<BacktestTally> {
  const since = new Date((options.now ?? new Date()).getTime() - options.days * 24 * 60 * 60 * 1000).toISOString()
  const companyIds = options.companyIds && options.companyIds.length > 0 ? options.companyIds : await reader.companyIds()
  const tally = emptyTally()
  for (const companyId of companyIds) {
    const live = await reader.items(companyId, since)
    const liveIds = new Set(live.map((item) => item.id))
    const removed = new Map<string, BacktestItem>()
    for (const item of await reader.removedItems(companyId, since)) {
      // Put back since (the row exists again), or deleted twice: counted once, as it stands.
      if (!liveIds.has(item.id) && item.created_at >= since) removed.set(item.id, item)
    }
    const all = [...live.map((item) => ({ item, removed: false })), ...[...removed.values()].map((item) => ({ item, removed: true }))]
    if (all.length === 0) continue
    tally.companies += 1

    const documentIds = [...new Set(all.map((entry) => entry.item.document_id).filter((id): id is string => !!id))]
    const documents = new Map<string, BacktestDocument>()
    for (let i = 0; i < documentIds.length; i += DOCUMENT_CHUNK) {
      for (const document of await reader.documents(companyId, documentIds.slice(i, i + DOCUMENT_CHUNK))) documents.set(document.id, document)
    }
    const dokumentSectionOpen = reader.dokumentSectionOpen(companyId)

    const movedOut: Array<{ decision: SortDecision; kind: string | null; docType: string | null; outcome: Outcome; entryId: string | null }> = []
    for (const entry of all) {
      const document = entry.item.document_id ? (documents.get(entry.item.document_id) ?? null) : null
      const asks = lookupsFor(entry.item)
      const input = sortInputOf(entry.item, document, {
        registeredInvoice: asks.registeredInvoice ? await reader.registeredInvoice(companyId, entry.item) : null,
        creditTarget: asks.creditTarget ? await reader.creditTarget(companyId, entry.item) : null,
        dokumentSectionOpen,
      })
      const decision = sortReading(input)
      const outcome = outcomeOf(entry.item, document, entry.removed)
      countDecision(tally, input.door ?? 'unknown_door', decision.destination, decision.reason, outcome)
      if (decision.destination !== 'inkommande') {
        movedOut.push({
          decision,
          kind: sortableKind(input.reading, input.kindHint),
          docType: document?.doc_type ?? null,
          outcome,
          entryId: outcome === 'booked' ? bookedEntryOf(entry.item, document) : null,
        })
      }
    }

    // What the booked ones' verifikat touched, read once for the company's moved-out items.
    const entryIds = [...new Set(movedOut.map((m) => m.entryId).filter((id): id is string => !!id))]
    const accounts = new Map<string, string[]>()
    for (let i = 0; i < entryIds.length; i += DOCUMENT_CHUNK) {
      for (const [id, numbers] of await reader.entryAccounts(companyId, entryIds.slice(i, i + DOCUMENT_CHUNK))) accounts.set(id, numbers)
    }
    for (const m of movedOut) {
      countMovedOut(tally, m.decision, {
        kind: m.kind,
        docType: m.docType,
        outcome: m.outcome,
        touch: m.outcome === 'booked' ? bookingTouch(m.entryId ? accounts.get(m.entryId) : null) : null,
      })
    }
  }
  return tally
}

function table(rows: string[][]): string[] {
  if (rows.length === 0) return []
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)))
  return rows.map((row) => row.map((cell, column) => (column === 0 ? cell.padEnd(widths[column]) : cell.padStart(widths[column]))).join('  '))
}

function matrixLines(matrix: Matrix): string[] {
  const header = ['sorter \\ people', ...OUTCOMES, 'total']
  const rows = SORT_DESTINATIONS.map((destination) => {
    const counts = OUTCOMES.map((outcome) => matrix[destination][outcome])
    return [destination, ...counts.map(String), String(counts.reduce((a, b) => a + b, 0))]
  })
  const totals = OUTCOMES.map((outcome) => SORT_DESTINATIONS.reduce((sum, destination) => sum + matrix[destination][outcome], 0))
  return table([header, ...rows, ['total', ...totals.map(String), String(totals.reduce((a, b) => a + b, 0))]])
}

function sumMatrices(matrices: Iterable<Matrix>): Matrix {
  const sum = emptyMatrix()
  for (const matrix of matrices) {
    for (const destination of SORT_DESTINATIONS) for (const outcome of OUTCOMES) sum[destination][outcome] += matrix[destination][outcome]
  }
  return sum
}

const matrixTotal = (matrix: Matrix): number =>
  SORT_DESTINATIONS.reduce((sum, destination) => sum + OUTCOMES.reduce((s, outcome) => s + matrix[destination][outcome], 0), 0)

/** The report: counts only, by door and by reason code. */
export function formatTally(tally: BacktestTally, days: number): string[] {
  const lines = [
    `Inflow sorter backtest: inbox items created in the last ${days} days, facts as they stand today.`,
    `Items: ${tally.items} in ${tally.companies} companies (${tally.removed} of them removed).`,
    '',
    'All doors',
    ...matrixLines(sumMatrices(tally.byDoor.values())),
  ]
  const doors = [...tally.byDoor.entries()].sort((a, b) => matrixTotal(b[1]) - matrixTotal(a[1]) || a[0].localeCompare(b[0]))
  for (const [door, matrix] of doors) lines.push('', `Door: ${door}`, ...matrixLines(matrix))
  lines.push('', 'Reason codes')
  const reasons = SORT_DESTINATIONS.flatMap((destination) => SORT_REASONS[destination].map((reason) => [destination, reason] as const))
  lines.push(...table(reasons.filter(([, reason]) => tally.reasons.has(reason)).map(([destination, reason]) => [`${destination} ${reason}`, String(tally.reasons.get(reason))])))
  lines.push('', 'Moved out of Inkommande', ...movedOutLines(tally))
  return lines
}

const byCount = (counts: Map<string, number>): string =>
  [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([key, count]) => `${key} ${count}`)
    .join(', ')

/** Per decision out of Inkommande: the kinds, Arkiv's types and, for the booked ones, what their verifikat touched. */
function movedOutLines(tally: BacktestTally): string[] {
  if (tally.movedOut.size === 0) return ['(none)']
  const lines: string[] = []
  for (const [key, entry] of [...tally.movedOut.entries()].sort((a, b) => b[1].items - a[1].items || a[0].localeCompare(b[0]))) {
    const booked = BOOKING_TOUCHES.reduce((sum, touch) => sum + entry.booked[touch], 0)
    lines.push(`${key}: ${entry.items}`)
    lines.push(`  kind: ${byCount(entry.kinds)}`)
    lines.push(`  document type: ${byCount(entry.docTypes)}`)
    lines.push(`  booked ${booked}: ${BOOKING_TOUCHES.map((touch) => `${touch === 'skattekonto' ? '1630' : touch} ${entry.booked[touch]}`).join(', ')}`)
  }
  return lines
}

// ---------------------------------------------------------------------------
// The database
// ---------------------------------------------------------------------------

/** The reader over a (read-only) client: every read of company data names its company and pages in a stable order. */
export async function createSupabaseReader(supabase: SupabaseClient): Promise<BacktestReader> {
  // Which companies see Dokument: the feature's enabled rows into the switch's snapshot (lib/company-features).
  const features = await fetchAllRows<{ company_id: string; feature_key: string }>(({ from, to }) =>
    supabase
      .from('company_features')
      .select('company_id, feature_key')
      .eq('feature_key', 'arkiv')
      .eq('enabled', true)
      .order('company_id')
      .range(from, to),
  )
  setCompanyFeatureRows(features)

  return {
    async companyIds() {
      const rows = await fetchAllRows<{ id: string }>(({ from, to }) => supabase.from('companies').select('id').order('id').range(from, to))
      return rows.map((row) => row.id)
    },
    items: (companyId, since) =>
      fetchAllRows<BacktestItem>(({ from, to }) =>
        supabase
          .from('invoice_inbox_items')
          .select(
            'id, created_at, source, channel_context, kind_hint, extracted_data, document_id, matched_supplier_id, created_supplier_invoice_id, created_journal_entry_id, matched_transaction_id, bank_match_transaction_id, bank_match_evidence_level, routed_to_arkiv_at',
          )
          .eq('company_id', companyId)
          .gte('created_at', since)
          .order('id')
          .range(from, to),
      ),
    async removedItems(companyId, since) {
      const rows = await fetchAllRows<{ id: string; removed_item: BacktestItem | null }>(({ from, to }) =>
        supabase
          .from('suggestion_log')
          .select('id, removed_item')
          .eq('company_id', companyId)
          .not('removed_item', 'is', null)
          .gte('created_at', since)
          .order('id')
          .range(from, to),
      )
      return rows.map((row) => row.removed_item).filter((item): item is BacktestItem => !!item?.id && typeof item.created_at === 'string')
    },
    async documents(companyId, ids) {
      const { data, error } = await supabase
        .from('document_attachments')
        .select('id, upload_source, file_name, journal_entry_id, doc_type, admission_state')
        .eq('company_id', companyId)
        .in('id', ids)
      if (error) throw new Error(`document read failed: ${error.message}`)
      return (data ?? []) as BacktestDocument[]
    },
    dokumentSectionOpen: (companyId) => isArkivSectionEnabled(companyId),
    async registeredInvoice(companyId, item) {
      const reading = item.extracted_data as (SortableReading & { invoice?: { paymentReference?: string | null; currency?: string | null } }) | null
      if (!item.matched_supplier_id || !reading) return null
      const total = reading.totals?.total
      return lookupSupplierInvoiceDuplicates(supabase, companyId, {
        supplierId: item.matched_supplier_id,
        number: reading.invoice?.invoiceNumber ?? null,
        reference: reading.invoice?.paymentReference ?? null,
        invoiceDate: reading.invoice?.invoiceDate ?? null,
        total: typeof total === 'number' ? total : null,
        currency: reading.invoice?.currency ?? null,
        // Its own registration is what a person did with it, never a fact the sorter had.
        excludeInvoiceId: item.created_supplier_invoice_id ?? undefined,
      })
    },
    async entryAccounts(companyId, entryIds) {
      const { data, error } = await supabase
        .from('journal_entries')
        .select('id, lines:journal_entry_lines(account_number)')
        .eq('company_id', companyId)
        .in('id', entryIds)
      if (error) throw new Error(`verifikat read failed: ${error.message}`)
      const rows = (data ?? []) as Array<{ id: string; lines: Array<{ account_number: string | null }> | null }>
      return new Map(rows.map((row) => [row.id, (row.lines ?? []).map((line) => line.account_number ?? '').filter(Boolean)]))
    },
    async creditTarget(companyId, item) {
      if (!item.matched_supplier_id) return null
      const credit = creditNoteFromReading(item.extracted_data)
      return resolveCreditTarget(supabase, companyId, {
        supplierId: item.matched_supplier_id,
        referencedNumber: credit.referencedNumber,
        total: credit.total,
        currency: credit.currency,
      })
    },
  }
}

function argValues(name: string): string[] {
  const values: string[] = []
  process.argv.forEach((value, index) => {
    if (value === `--${name}` && process.argv[index + 1]) values.push(process.argv[index + 1])
  })
  return values
}

/** A wrong flag or a missing variable: its message names no row, so it is printed. */
class UsageError extends Error {}

async function main(): Promise<void> {
  const days = Number(argValues('days')[0] ?? 90)
  if (!Number.isInteger(days) || days <= 0) throw new UsageError('--days must be a whole number above 0')
  const { config } = await import('dotenv')
  config({ path: '.env.local', quiet: true })
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) throw new UsageError('NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are needed to read the rows.')
  const { createClient } = await import('@supabase/supabase-js')
  const { readOnlyFetch } = await import('../lib/categorize-model-backtest')
  const supabase = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: readOnlyFetch(fetch) },
  })
  // Nothing else in this process gets a client that could write.
  delete process.env.SUPABASE_SERVICE_ROLE_KEY
  const reader = await createSupabaseReader(supabase)
  const tally = await runSorterBacktest(reader, { days, companyIds: argValues('company') })
  for (const line of formatTally(tally, days)) console.log(line)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error: unknown) => {
    // A code, never the message: a failed read's message can carry a value of a row.
    const code = (error as { code?: unknown } | null)?.code
    if (error instanceof UsageError) console.error(error.message)
    else console.error(`Backtest failed (${typeof code === 'string' ? code : error instanceof Error ? error.name : 'unknown'}).`)
    process.exitCode = 1
  })
}
