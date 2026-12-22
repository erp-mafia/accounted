import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { getCompanyDisplayName } from '@/lib/company/context'
import { readCompanyOrgNumber } from '@/lib/company/org-number'
import { roundOre } from '@/lib/money'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { foreignAmountText } from '@/lib/bookkeeping/voucher-line-view'
import { getJournalEntryUnderlagReferences, type UnderlagReference } from '@/lib/core/bookkeeping/journal-entry-references'
import type { JournalEntryStatus } from '@/types'

/**
 * One verifikation as a printable document (crm wish: "skriv ut enskilda
 * verifikat i PDF"): what the verifikat page shows, read once on the server.
 *
 * The verifikation itself stays the record in the books; this is a
 * presentation of it. So it hides nothing the page shows: a line struck by an
 * inline rättelse is printed struck through with who and when, and the
 * Rättelsehistorik follows the lines (BFL 5 kap 5 §: a rättelse shows when and
 * by whom). The underlag are listed by name and the linked invoices and
 * lönekörning by number (BFL 5 kap 7 §, hänvisning till underlag); the files
 * themselves are not embedded.
 *
 * A draft has no voucher number yet and is not a verifikation: it has no PDF.
 */

export interface VerifikatPdfStruck {
  /** ISO timestamp of the rättelse. */
  at: string
  /** Who struck it: the person's label, or the source system's signature for imported history. */
  by: string | null
  /** Struck in the source system before an SIE import. */
  imported: boolean
}

export interface VerifikatPdfLine {
  account_number: string
  account_name: string | null
  /** The line's own text. */
  text: string | null
  /** "Kostnadsställe: Butik · Projekt: P001", or null. */
  dimensions: string | null
  /** "100,00 EUR" on a line booked in another currency. */
  foreign_amount: string | null
  debit: number
  credit: number
  /** Set on a line an inline rättelse struck; it does not count in the sums. */
  struck: VerifikatPdfStruck | null
}

/** A line as a rättelse struck or added it, for the history (the page's "1930 800,00 D"). */
export interface VerifikatPdfRattelseLine {
  account_number: string
  debit: number
  credit: number
}

export interface VerifikatPdfRattelse {
  at: string
  by: string | null
  imported: boolean
  kind: 'metadata' | 'lines'
  /** Metadata rättelse: the text before and after, when it changed. */
  description: { from: string | null; to: string | null } | null
  /** Metadata rättelse: the date before and after, when it changed. */
  date: { from: string | null; to: string | null } | null
  /** Lines rättelse: the lines it struck and the lines it added. */
  struckLines: VerifikatPdfRattelseLine[]
  addedLines: VerifikatPdfRattelseLine[]
}

/** A struck link to a file: when, by whom and why (the page's "Kopplingen ströks ..."). */
export interface VerifikatPdfDocumentStrike {
  at: string
  by: string | null
  reason: string | null
}

export interface VerifikatPdfData {
  companyName: string
  companyOrgNumber: string
  /** "A12". */
  voucher: string
  entryDate: string
  description: string
  status: JournalEntryStatus
  /** Stockholm date the verifikation was posted, or null on older entries. */
  postedOn: string | null
  /** The voucher number in the source system, for an imported verifikation. */
  sourceVoucher: string | null
  lines: VerifikatPdfLine[]
  /** Sums of the lines that count (struck lines left out). */
  totalDebit: number
  totalCredit: number
  /** Files attached to the verifikation, oldest first. */
  documents: Array<{ fileName: string; struck: VerifikatPdfDocumentStrike | null }>
  /** "Kundfaktura 1043", "Leverantörsfaktura F-88", "Lönekörning 2026-08". */
  references: string[]
  /**
   * "Stornerar A5 (2025-03-04)", "Rättelse av A5 (...)", "Stornerad genom A9
   * (...)", "Rättad genom A10 (...)": the date tells two A5 of different years
   * apart, since series numbers restart each year.
   */
  links: string[]
  rattelser: VerifikatPdfRattelse[]
  /** ISO timestamp the document was produced. */
  generatedAt: string
}

export type VerifikatPdfResult =
  | { ok: true; data: VerifikatPdfData }
  | { ok: false; code: 'JOURNAL_ENTRY_NOT_FOUND' | 'JOURNAL_ENTRY_PDF_DRAFT' }

/** A rättelse log row as getJournalEntryRattelseLog answers it. */
export interface VerifikatPdfRattelseLogRow {
  rattelse_type: string
  old_description?: unknown
  new_description?: unknown
  old_entry_date?: unknown
  new_entry_date?: unknown
  struck_lines?: unknown
  added_lines?: unknown
  actor_label: string | null
  created_at?: unknown
  source?: unknown
  external_signature?: unknown
}

interface EntryRow {
  id: string
  voucher_series: string | null
  voucher_number: number | null
  entry_date: string
  description: string | null
  status: JournalEntryStatus
  committed_at: string | null
  reverses_id: string | null
  reversed_by_id: string | null
  correction_of_id: string | null
  source_voucher_series: string | null
  source_voucher_number: number | null
}

interface LineRow {
  account_number: string
  debit_amount: number | string | null
  credit_amount: number | string | null
  line_description: string | null
  currency: string | null
  amount_in_currency: number | string | null
  dimensions: Record<string, string> | null
  sort_order: number | null
}

/** A line as the rättelse log stores it (the whole journal_entry_lines row). */
interface StruckSnapshot {
  account_number: string
  debit_amount: number | string | null
  credit_amount: number | string | null
  line_description: string | null
  currency?: string | null
  amount_in_currency?: number | string | null
  dimensions?: Record<string, string> | null
  sort_order: number | null
}

interface LinkedEntryRow {
  id: string
  voucher_series: string | null
  voucher_number: number | null
  entry_date: string | null
  status?: JournalEntryStatus
  reverses_id?: string | null
  correction_of_id?: string | null
}

const asText = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null)
const amount = (value: number | string | null | undefined): number => {
  const n = Number(value ?? 0)
  return Number.isFinite(n) ? n : 0
}

function referenceLabel(ref: UnderlagReference): string {
  if (ref.type === 'invoice') return `Kundfaktura ${ref.number ?? ''}`.trim()
  if (ref.type === 'supplier_invoice') return `Leverantörsfaktura ${ref.number ?? ''}`.trim()
  // number is the count of booked trips behind the verifikat.
  if (ref.type === 'mileage') return ref.number === '1' ? 'Körjournal, 1 resa' : `Körjournal, ${ref.number ?? ''} resor`
  return `Lönekörning ${ref.number ?? ''}`.trim()
}

/** Who made a rättelse: the person, or the source system's signature for imported history. */
function rattelseActor(row: VerifikatPdfRattelseLogRow): { by: string | null; imported: boolean } {
  const imported = row.source === 'sie_import'
  return { by: imported ? asText(row.external_signature) : row.actor_label, imported }
}

const snapshots = (value: unknown): StruckSnapshot[] => (Array.isArray(value) ? (value as StruckSnapshot[]) : [])

const rattelseLines = (value: unknown): VerifikatPdfRattelseLine[] =>
  snapshots(value).map((s) => ({
    account_number: s.account_number,
    debit: amount(s.debit_amount),
    credit: amount(s.credit_amount),
  }))

/** "A5 (2025-03-04)". */
const linkedVoucher = (row: LinkedEntryRow): string =>
  row.entry_date ? `${formatVoucher(row)} (${row.entry_date})` : formatVoucher(row)

/** Reads the labels of the given users; best-effort, as on the page. */
export type VerifikatPdfUserLabels = (userIds: string[]) => Promise<Map<string, string>>

/**
 * Everything the PDF of one verifikation prints. `rattelseLog` is the entry's
 * log as getJournalEntryRattelseLog answers it (newest first, actor labels
 * resolved); the caller reads it, because the actor labels need a profiles
 * reader the caller decides on.
 */
export async function buildVerifikatPdf(
  supabase: SupabaseClient,
  companyId: string,
  entryId: string,
  rattelseLog: readonly VerifikatPdfRattelseLogRow[],
  now: Date = new Date(),
  userLabels: VerifikatPdfUserLabels = async () => new Map(),
): Promise<VerifikatPdfResult> {
  const { data: entryData, error: entryError } = await supabase
    .from('journal_entries')
    .select(
      'id, voucher_series, voucher_number, entry_date, description, status, committed_at, reverses_id, reversed_by_id, correction_of_id, source_voucher_series, source_voucher_number',
    )
    .eq('id', entryId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (entryError) throw entryError
  const entry = entryData as EntryRow | null
  if (!entry) return { ok: false, code: 'JOURNAL_ENTRY_NOT_FOUND' }
  if (entry.status === 'draft' || !entry.voucher_number) return { ok: false, code: 'JOURNAL_ENTRY_PDF_DRAFT' }

  // A verifikat from an SIE import can carry more rows than PostgREST
  // answers in one page.
  const lineRows = await fetchAllRows<LineRow>(({ from, to }) =>
    supabase
      .from('journal_entry_lines')
      .select('account_number, debit_amount, credit_amount, line_description, currency, amount_in_currency, dimensions, sort_order')
      .eq('journal_entry_id', entryId)
      .order('sort_order', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to),
  )

  const struckRows = rattelseLog
    .filter((row) => row.rattelse_type === 'lines')
    .flatMap((row) => {
      const struck: VerifikatPdfStruck = { at: String(row.created_at ?? ''), ...rattelseActor(row) }
      // The log keeps the whole row: the struck line prints with its own
      // currency and dimensions, as on the page.
      return snapshots(row.struck_lines).map((s) => ({
        row: {
          ...s,
          currency: s.currency ?? null,
          amount_in_currency: s.amount_in_currency ?? null,
          dimensions: s.dimensions ?? null,
        } satisfies LineRow,
        struck,
      }))
    })

  const accountNumbers = [
    ...new Set([...lineRows.map((l) => l.account_number), ...struckRows.map((s) => s.row.account_number)]),
  ]
  // An opening balance verifikat can name a few hundred accounts: read in slices.
  const accounts = await readInSlices<{ account_number: string; account_name: string }>(accountNumbers, (slice) =>
    supabase
      .from('chart_of_accounts')
      .select('account_number, account_name')
      .eq('company_id', companyId)
      .in('account_number', slice),
  )
  if (accounts.error) throw accounts.error
  const accountNames = new Map(accounts.data.map((a) => [a.account_number, a.account_name]))

  const dimensionText = await dimensionTextReader(supabase, companyId, [...lineRows, ...struckRows.map((s) => s.row)])

  // Live and struck lines interleaved by original position; on a tie the
  // struck original sits above its replacement, as on the verifikat page.
  const ordered = [
    ...lineRows.map((l) => ({ order: l.sort_order ?? 0, struckFirst: 1, line: toLine(l, null) })),
    ...struckRows.map(({ row, struck }) => ({
      order: row.sort_order ?? 0,
      struckFirst: 0,
      line: toLine(row, struck),
    })),
  ].sort((a, b) => a.order - b.order || a.struckFirst - b.struckFirst)

  function toLine(l: LineRow, struck: VerifikatPdfStruck | null): VerifikatPdfLine {
    return {
      account_number: l.account_number,
      account_name: accountNames.get(l.account_number) ?? null,
      text: asText(l.line_description?.trim()),
      dimensions: dimensionText(l.dimensions),
      foreign_amount: foreignAmountText(l.currency, l.amount_in_currency),
      debit: amount(l.debit_amount),
      credit: amount(l.credit_amount),
      struck,
    }
  }

  const lines = ordered.map((o) => o.line)
  const live = lines.filter((l) => !l.struck)

  const { data: documentRows, error: documentsError } = await supabase
    .from('document_attachments')
    .select('file_name, link_struck_at, link_struck_by, link_struck_reason')
    .eq('company_id', companyId)
    .eq('journal_entry_id', entryId)
    .eq('is_current_version', true)
    .order('created_at', { ascending: true })
  if (documentsError) throw documentsError
  const documents = (documentRows ?? []) as Array<{
    file_name: string
    link_struck_at: string | null
    link_struck_by: string | null
    link_struck_reason: string | null
  }>
  // Who struck a link: the person this company's own row names. Best-effort,
  // as on the page: the strike still prints with its date and reason.
  const strikerIds = [...new Set(documents.map((d) => d.link_struck_by).filter((v): v is string => !!v))]
  let strikerLabels = new Map<string, string>()
  if (strikerIds.length > 0) {
    try {
      strikerLabels = await userLabels(strikerIds)
    } catch {
      strikerLabels = new Map()
    }
  }

  // A failed salary-run read prints without that reference, as before the detail page's retry.
  const references = await getJournalEntryUnderlagReferences(supabase, companyId, entryId, { salaryRunBestEffort: true })

  const linkIds = [entry.reverses_id, entry.correction_of_id, entry.reversed_by_id].filter((v): v is string => !!v)
  const linkVouchers = new Map<string, string>()
  if (linkIds.length > 0) {
    const { data: linked, error: linkedError } = await supabase
      .from('journal_entries')
      .select('id, voucher_series, voucher_number, entry_date')
      .eq('company_id', companyId)
      .in('id', linkIds)
    if (linkedError) throw linkedError
    for (const row of (linked ?? []) as LinkedEntryRow[]) {
      linkVouchers.set(row.id, linkedVoucher(row))
    }
  }
  // The verifikat that point at this one. A storno moved past a lock writes
  // nothing to the original (storno-service), so its storno and correction
  // are found only this way, as the page's correction chain finds them.
  const { data: referencingRows, error: referencingError } = await supabase
    .from('journal_entries')
    .select('id, voucher_series, voucher_number, entry_date, status, reverses_id, correction_of_id')
    .eq('company_id', companyId)
    .in('status', ['posted', 'reversed'])
    .or(`reverses_id.eq.${entry.id},correction_of_id.eq.${entry.id}`)
    .order('voucher_number', { ascending: true })
  if (referencingError) throw referencingError
  const referencing = ((referencingRows ?? []) as LinkedEntryRow[]).filter(
    (row) => row.id !== entry.id && (row.status === 'posted' || row.status === 'reversed'),
  )
  const links = [
    entry.reverses_id && linkVouchers.has(entry.reverses_id) ? `Stornerar ${linkVouchers.get(entry.reverses_id)}` : null,
    entry.correction_of_id && linkVouchers.has(entry.correction_of_id)
      ? `Rättelse av ${linkVouchers.get(entry.correction_of_id)}`
      : null,
    entry.reversed_by_id && linkVouchers.has(entry.reversed_by_id)
      ? `Stornerad genom ${linkVouchers.get(entry.reversed_by_id)}`
      : null,
    ...referencing
      .filter((row) => row.reverses_id === entry.id && row.id !== entry.reversed_by_id)
      .map((row) => `Stornerad genom ${linkedVoucher(row)}`),
    ...referencing.filter((row) => row.correction_of_id === entry.id).map((row) => `Rättad genom ${linkedVoucher(row)}`),
  ].filter((v): v is string => v !== null)

  const rattelser: VerifikatPdfRattelse[] = rattelseLog.map((row) => {
    const metadata = row.rattelse_type === 'metadata'
    const oldDescription = asText(row.old_description)
    const newDescription = asText(row.new_description)
    const oldDate = asText(row.old_entry_date)
    const newDate = asText(row.new_entry_date)
    return {
      at: String(row.created_at ?? ''),
      ...rattelseActor(row),
      kind: metadata ? 'metadata' : 'lines',
      description: metadata && oldDescription !== newDescription ? { from: oldDescription, to: newDescription } : null,
      date: metadata && oldDate !== newDate ? { from: oldDate, to: newDate } : null,
      struckLines: metadata ? [] : rattelseLines(row.struck_lines),
      addedLines: metadata ? [] : rattelseLines(row.added_lines),
    }
  })

  const companyName = (await getCompanyDisplayName(supabase, companyId)) ?? ''
  const companyOrgNumber = (await readCompanyOrgNumber(supabase, companyId)) ?? ''

  return {
    ok: true,
    data: {
      companyName,
      companyOrgNumber,
      voucher: formatVoucher(entry),
      entryDate: entry.entry_date,
      description: entry.description ?? '',
      status: entry.status,
      postedOn: entry.committed_at ? todayIsoStockholm(new Date(entry.committed_at)) : null,
      sourceVoucher:
        entry.source_voucher_series && entry.source_voucher_number != null
          ? formatVoucher({ voucher_series: entry.source_voucher_series, voucher_number: entry.source_voucher_number })
          : null,
      lines,
      totalDebit: roundOre(live.reduce((sum, l) => sum + l.debit, 0)),
      totalCredit: roundOre(live.reduce((sum, l) => sum + l.credit, 0)),
      documents: documents.map((d) => ({
        fileName: d.file_name,
        struck: d.link_struck_at
          ? {
              at: d.link_struck_at,
              by: d.link_struck_by ? (strikerLabels.get(d.link_struck_by) ?? null) : null,
              reason: asText(d.link_struck_reason?.trim()),
            }
          : null,
      })),
      references: references.map(referenceLabel),
      links,
      rattelser,
      generatedAt: now.toISOString(),
    },
  }
}

/**
 * The dimension text of a line, "Kostnadsställe: Butik · Projekt: P001": each
 * dimension by its registry name and each value by its name where it has one
 * (the verifikat page's renderDimensions). Reads the registry only when some
 * line is tagged.
 */
async function dimensionTextReader(
  supabase: SupabaseClient,
  companyId: string,
  lines: readonly LineRow[],
): Promise<(dimensions: Record<string, string> | null) => string | null> {
  const tagged = lines.some((l) => Object.values(l.dimensions ?? {}).some(Boolean))
  const dimNames = new Map<string, string>()
  const valueNames = new Map<string, string>()
  if (tagged) {
    const { data: dims, error: dimsError } = await supabase
      .from('dimensions')
      .select('id, sie_dim_no, name')
      .eq('company_id', companyId)
    if (dimsError) throw dimsError
    const dimNoById = new Map<string, string>()
    for (const d of (dims ?? []) as Array<{ id: string; sie_dim_no: number; name: string }>) {
      dimNames.set(String(d.sie_dim_no), d.name)
      dimNoById.set(d.id, String(d.sie_dim_no))
    }
    const codes = [...new Set(lines.flatMap((l) => Object.values(l.dimensions ?? {}).filter(Boolean)))]
    const values = await readInSlices<{ dimension_id: string; code: string; name: string }>(codes, (slice) =>
      supabase
        .from('dimension_values')
        .select('dimension_id, code, name')
        .eq('company_id', companyId)
        .in('code', slice),
    )
    if (values.error) throw values.error
    for (const v of values.data) {
      const dimNo = dimNoById.get(v.dimension_id)
      if (dimNo) valueNames.set(`${dimNo}:${v.code}`, v.name)
    }
  }
  return (dimensions) => {
    const entries = Object.entries(dimensions ?? {})
      .filter(([, code]) => code)
      .sort(([a], [b]) => Number(a) - Number(b))
    if (entries.length === 0) return null
    return entries
      .map(([dimNo, code]) => {
        const name = valueNames.get(`${dimNo}:${code}`)
        const value = name && name !== code ? name : code
        return `${dimNames.get(dimNo) ?? `Dim ${dimNo}`}: ${value}`
      })
      .join(' · ')
  }
}

/** "verifikation_A12_2026-01-15.pdf": series numbers restart each year, so the date tells two A12 apart. */
export function verifikatPdfFileName(data: Pick<VerifikatPdfData, 'voucher' | 'entryDate'>): string {
  return `verifikation_${data.voucher}_${data.entryDate}.pdf`
}
