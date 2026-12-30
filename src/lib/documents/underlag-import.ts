/**
 * Underlag import: attach a folder of receipt files to already-migrated
 * verifikat, using nothing but the voucher reference in each filename.
 *
 * A SIE file carries the ledger but not the underlag, so a migrating customer
 * has to bring the receipts over separately. Systems that export both name each
 * receipt after its verifikat (`A31_<id>.pdf`), and the SIE import preserved
 * that same identity on every entry, so the pairing is a lookup rather than an
 * interpretation. No AI, no amount matching, no date windows.
 *
 * This module only PLANS. Nothing here writes: the plan goes back to the user,
 * who approves it, and each approved row is then attached one file at a time.
 * That split is deliberate: linking a document to a posted verifikat makes it
 * räkenskapsinformation, which can never be re-pointed (BFL 7 kap), so a bulk
 * write with no preview would be an unrecoverable mistake by design.
 *
 * EVERY plan is scoped to one fiscal year, which the user declares. That is not
 * ceremony. Source systems restart voucher numbering every year and a filename
 * carries no year, so `A31` alone does not identify a verifikat. An earlier
 * version resolved company-wide and treated "only one candidate exists" as
 * proof of identity: with a partial migration, or with the year's A31 among the
 * vouchers the importer skipped (empty, single-line, unbalanced), that silently
 * attached a 2023 receipt to a 2025 verifikat, permanently. Cardinality is not
 * identity. Scoping cannot make the year inferable, so it makes it asserted:
 * a file can only ever land in the year the user named.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { parseVoucherRefFromFileName, parseVoucherRefsFromFileName } from '@/lib/documents/filename-voucher-ref'
import {
  buildVoucherIndex,
  candidatesForNumber,
  candidatesForRef,
  fetchFiscalPeriods,
  fetchOtherParts,
  fetchVouchersForNumbers,
  fetchYearSeriesIfAnyHasDigit,
  hasSourceRefVouchers,
  normalizeSeries,
  sourceRefKey,
  sourceVoucherLabel,
  voucherLabel,
  vouchersById,
  type FiscalPeriodRow,
  type OtherParts,
  type VoucherRow,
} from '@/lib/documents/voucher-ref-resolver'
import { dbError } from '@/lib/errors/db-error'
import { readLinkBasis } from '@/lib/links/link-basis'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import type { DocumentAttachment } from '@/types'

export type UnderlagPlanStatus =
  /** Exactly one open verifikat: safe to pre-select. */
  | 'matched'
  /** Resolved, but the filename gave no series: a human confirms the pick. */
  | 'needs_confirmation'
  /** The ref exists in several fiscal years: the user picks which one. */
  | 'ambiguous'
  /** The only candidate sits in a closed or locked period: the DB will refuse. */
  | 'period_locked'
  /** Parsed a ref, but no migrated verifikat carries it. */
  | 'no_match'
  /** The filename carries no readable voucher reference. */
  | 'unparsed'

export interface UnderlagPlanCandidate {
  journal_entry_id: string
  /** Our own label after renumbering, e.g. `A47`. */
  voucher_label: string | null
  /** The label the source system used, i.e. what the filename says, e.g. `A31`. */
  source_voucher_label: string | null
  entry_date: string
  description: string | null
  period_locked: boolean
  /**
   * The other verifikat the source voucher was booked as, when its rows are
   * booked in the month they are dated (fetchOtherParts). The file goes on
   * every one of them. Absent for a voucher booked as one.
   */
  other_parts?: Array<Pick<UnderlagPlanCandidate, 'journal_entry_id' | 'voucher_label' | 'entry_date'>>
  /** How many more it was booked as that are gone or cannot be told apart: the file does not reach them. */
  parts_not_found?: number
}

export interface UnderlagPlanRow {
  file_name: string
  status: UnderlagPlanStatus
  parsed_ref: { series: string | null; number: number } | null
  /** The single resolved target, when there is exactly one. */
  journal_entry_id: string | null
  /** Every candidate, so an ambiguous row can be resolved by hand. */
  candidates: UnderlagPlanCandidate[]
  /**
   * Whether a person may name another verifikat than the candidates. True when
   * the name found none, and when no reading of it is autoSelectable: such a
   * name is a guess the parser leaves to a person, and the right verifikat need
   * not be among what it found. Fortnox names a supplier invoice's file after
   * the invoice's running number (`7_<id>_faktura.pdf`), which is another
   * verifikat's number in every year that does not start at invoice 1.
   */
  can_place_by_hand: boolean
}

export interface UnderlagPlanSummary {
  total: number
  matched: number
  needs_confirmation: number
  ambiguous: number
  period_locked: number
  no_match: number
  unparsed: number
}

export interface UnderlagPlan {
  rows: UnderlagPlanRow[]
  summary: UnderlagPlanSummary
  /** The fiscal year every row in this plan was resolved against. */
  fiscal_period_id: string
  /**
   * True when the SELECTED fiscal year holds no migrated entry carrying a
   * source voucher ref. Either that year was never imported from SIE, or the
   * import predates the columns (added 2026-04-21 and never backfilled), in
   * which case filename matching cannot work for it at all and the UI must say
   * so instead of showing 400 misses. Often it just means the wrong year is
   * selected, which is the first thing worth telling the user.
   */
  no_source_refs: boolean
}

/**
 * enforce_period_lock_documents' condition (migration 20240101000017, never
 * changed): a document cannot be linked to a verifikat whose fiscal period is
 * closed or locked. The company lock date does not apply to documents. Shared
 * with gnubok_link_documents_to_vouchers so both receipt-migration previews
 * predict the same refusal.
 */
export function isPeriodLocked(period: Pick<FiscalPeriodRow, 'is_closed' | 'locked_at'> | undefined): boolean {
  return period ? period.is_closed || period.locked_at !== null : false
}

function toCandidate(
  entry: VoucherRow,
  periods: Map<string, FiscalPeriodRow>,
  otherParts: Map<string, OtherParts>,
): UnderlagPlanCandidate {
  const { parts, notFound } = otherParts.get(entry.id) ?? { parts: [], notFound: 0 }
  return {
    journal_entry_id: entry.id,
    voucher_label: voucherLabel(entry),
    source_voucher_label: sourceVoucherLabel(entry),
    entry_date: entry.entry_date,
    description: entry.description ?? null,
    period_locked: isPeriodLocked(periods.get(entry.fiscal_period_id)),
    ...(parts.length > 0
      ? { other_parts: parts.map((part) => ({ journal_entry_id: part.id, voucher_label: voucherLabel(part), entry_date: part.entry_date })) }
      : {}),
    ...(notFound > 0 ? { parts_not_found: notFound } : {}),
  }
}

function emptySummary(): UnderlagPlanSummary {
  return {
    total: 0,
    matched: 0,
    needs_confirmation: 0,
    ambiguous: 0,
    period_locked: 0,
    no_match: 0,
    unparsed: 0,
  }
}

/**
 * Build the match plan for a set of filenames, inside one declared fiscal year.
 * Reads only: no upload, no link.
 *
 * The same function backs the preview and the per-file attach check, so the
 * server links a file only to a verifikat the preview proposed, or to one a
 * person named for a row the preview let them place (can_place_by_hand). The
 * check looks only at where the name points, so it leaves out `withParts`.
 */
export async function buildUnderlagPlan(
  supabase: SupabaseClient,
  companyId: string,
  fileNames: string[],
  fiscalPeriodId: string,
  { withParts = true }: { withParts?: boolean } = {},
): Promise<UnderlagPlan> {
  const yearSeries = await fetchYearSeriesIfAnyHasDigit(supabase, companyId, fiscalPeriodId)
  const parsed = fileNames.map((fileName) => ({
    fileName,
    refs: parseVoucherRefsFromFileName(fileName, yearSeries),
  }))

  const numbers = parsed.flatMap((p) => p.refs.map((ref) => ref.number))

  const [vouchers, periodRows] = await Promise.all([
    fetchVouchersForNumbers(supabase, companyId, numbers, fiscalPeriodId),
    fetchFiscalPeriods(supabase, companyId),
  ])

  // The single most important line in this module: candidates outside the
  // declared year are dropped BEFORE the index is built, so no downstream
  // branch can ever see, count or propose one.
  const index = buildVoucherIndex(
    vouchers.filter((entry) => entry.fiscal_period_id === fiscalPeriodId),
  )
  const periods = new Map(periodRows.map((p) => [p.id, p]))
  const resolved = parsed.map(({ fileName, refs }) => ({
    fileName,
    refs,
    hits: refs.flatMap((ref) => {
      const entries = ref.series
        ? candidatesForRef(index, { series: ref.series, number: ref.number })
        : candidatesForNumber(index, ref.number)
      return entries.map((entry) => ({ ref, entry }))
    }),
  }))
  const otherParts = await fetchOtherParts(supabase, companyId,
    withParts ? [...new Set(resolved.flatMap(({ hits }) => hits.map(({ entry }) => entry)))] : [])

  const summary = emptySummary()
  summary.total = parsed.length

  const rows: UnderlagPlanRow[] = resolved.map(({ fileName, refs, hits }) => {
    const leftToAPerson = !refs.some((ref) => ref.autoSelectable)
    if (refs.length === 0) {
      summary.unparsed++
      return {
        file_name: fileName,
        status: 'unparsed',
        parsed_ref: null,
        journal_entry_id: null,
        candidates: [],
        can_place_by_hand: true,
      }
    }

    // The reading that found the verifikat, or the first when none did.
    const ref = hits[0]?.ref ?? refs[0]
    const parsedRef = { series: ref.series, number: ref.number }
    const candidates = [...new Map(hits.map(({ entry }) => [entry.id, entry])).values()]
      .map((entry) => toCandidate(entry, periods, otherParts))

    if (candidates.length === 0) {
      summary.no_match++
      return {
        file_name: fileName,
        status: 'no_match',
        parsed_ref: parsedRef,
        journal_entry_id: null,
        candidates: [],
        can_place_by_hand: true,
      }
    }

    if (candidates.length > 1) {
      // Inside one fiscal year a source ref should be unique, so this is a
      // re-imported year, a series-less filename hitting several series, or a
      // name that reads two ways (`TR11-1`: TR11 number 1, or TR number 11).
      // Hand the choice back rather than pick.
      summary.ambiguous++
      return {
        file_name: fileName,
        status: 'ambiguous',
        parsed_ref: parsedRef,
        journal_entry_id: null,
        candidates,
        can_place_by_hand: leftToAPerson,
      }
    }

    const only = candidates[0]
    if (only.period_locked) {
      summary.period_locked++
      return {
        file_name: fileName,
        status: 'period_locked',
        parsed_ref: parsedRef,
        journal_entry_id: only.journal_entry_id,
        candidates,
        can_place_by_hand: leftToAPerson,
      }
    }

    if (!ref.autoSelectable) {
      summary.needs_confirmation++
      return {
        file_name: fileName,
        status: 'needs_confirmation',
        parsed_ref: parsedRef,
        journal_entry_id: only.journal_entry_id,
        candidates,
        can_place_by_hand: leftToAPerson,
      }
    }

    summary.matched++
    return {
      file_name: fileName,
      status: 'matched',
      parsed_ref: parsedRef,
      journal_entry_id: only.journal_entry_id,
      candidates,
      can_place_by_hand: leftToAPerson,
    }
  })

  // Only worth a round-trip when nothing landed: the answer distinguishes
  // "wrong filenames" from "this year holds no source refs to match against",
  // which most often means the wrong year is selected.
  const no_source_refs =
    summary.matched + summary.needs_confirmation + summary.ambiguous + summary.period_locked === 0
      ? !(await hasSourceRefVouchers(supabase, companyId, fiscalPeriodId))
      : false

  return { rows, summary, fiscal_period_id: fiscalPeriodId, no_source_refs }
}

/**
 * Whether attaching `fileName` to `journalEntryId` is permitted by the plan.
 *
 * Guards the attach route against a stale or wrong client: the file the browser
 * uploads must land on a verifikat the preview would propose for that name.
 * `fiscalPeriodId` is the caller-supplied declared year, which the route has
 * ALREADY asserted equal to the target entry's own period before calling this;
 * this function only decides the filename-to-target question inside that year.
 *
 * `override` marks a deliberate manual assignment. It is honored ONLY for a
 * filename a person may place (can_place_by_hand): one that finds nothing in
 * the declared year, or whose reading the parser leaves to a person. A filename
 * the resolver places on its own must land where it points, override or not,
 * otherwise a lying client could scatter cleanly-named underlag across
 * arbitrary same-year verifikat.
 */
export async function planPermitsAttach(
  supabase: SupabaseClient,
  companyId: string,
  fileName: string,
  journalEntryId: string,
  fiscalPeriodId: string,
  override: boolean,
): Promise<boolean> {
  const plan = await buildUnderlagPlan(supabase, companyId, [fileName], fiscalPeriodId, { withParts: false })
  const row = plan.rows[0]
  if (!row) return false
  if (row.candidates.some((candidate) => candidate.journal_entry_id === journalEntryId)) {
    return true
  }
  return override && row.can_place_by_hand
}

/** The rule every link this import makes by a filename records (link_evidence.rule_id). */
export const UNDERLAG_FILENAME_RULE_ID = 'underlag_filename_reference'

/** The verifikat a file is about to be attached to, as the attach route read it. */
export interface UnderlagAttachTarget {
  id: string
  fiscal_period_id: string | null
  source_voucher_series: string | null
  source_voucher_number: number | null
}

/**
 * The verifikat that already holds the file's bytes, named the way the receipt
 * hunt names one (UnderlagElsewhere, lib/receipt-hunt/underlag-elsewhere.ts).
 */
export interface UnderlagHeldElsewhere {
  /** Accounted's own label for it ("A12"), '-' when it cannot be read. */
  voucher: string
  journal_entry_id: string
  entry_date: string | null
  /** The current document on it that has these bytes. */
  document_id: string
}

interface HeldCopy {
  id: string
  journal_entry_id: string
  link_evidence: unknown
}

function sourceRefOf(entry: Pick<VoucherRow, 'source_voucher_series' | 'source_voucher_number'>): string | null {
  return entry.source_voucher_series && entry.source_voucher_number != null
    ? sourceRefKey(entry.source_voucher_series, entry.source_voucher_number)
    : null
}

/** Whether this import put the copy where it is, on the word of its filename. */
function isPlacedByFilename(copy: HeldCopy): boolean {
  return readLinkBasis({ link_evidence: copy.link_evidence }).evidence?.rule_id === UNDERLAG_FILENAME_RULE_ID
}

/**
 * Whether the copy on `holder` and the one about to go on `target` are both
 * the old system's own word. An export lists a file once per verifikat that
 * had it (an invoice and its payment, a statement covering several fees),
 * each copy named after its own verifikat with its series, so two copies this
 * import placed by two such names are both the source's. A bare number is
 * not such a name: it can be a supplier invoice number (`42_...`), and one
 * bare name confirmed against two series is one name read twice, as is
 * `TR11-1` confirmed as TR number 11 and as TR11 number 1. The same
 * source verifikat in another year is not the export's word either: the
 * numbering restarts every year and the filename carries no year, so that is
 * one file from one year's export resolved again in another year. The same
 * source verifikat in the same year is the copy a year imported again carries
 * (isLiveCopy, voucher-ref-resolver.ts).
 */
function isTheExportsOwnCopy(
  copy: HeldCopy,
  holder: VoucherRow | undefined,
  target: UnderlagAttachTarget,
  filename: string | null,
): boolean {
  if (!filename || !holder) return false
  if (parseVoucherRefFromFileName(filename)?.series == null) return false
  if (!isPlacedByFilename(copy)) return false
  const held = sourceRefOf(holder)
  const wanted = sourceRefOf(target)
  if (!held || !wanted) return false
  if (held === wanted) return holder.fiscal_period_id === target.fiscal_period_id
  const series = [holder, target].map((entry) => normalizeSeries(entry.source_voucher_series ?? ''))
  return !parseVoucherRefsFromFileName(filename, new Set(series))
    .some((ref) => ref.series !== null && sourceRefKey(ref.series, ref.number) === held)
}

/**
 * The verifikat that keeps a file off `target`, or null when it may be
 * attached: one that already holds the same bytes (SHA-256) as current
 * underlag in the company. A link a person has struck is not underlag
 * (strike-link.ts), so it holds nothing: the file is free to go where it belongs.
 *
 * The plan sees only filenames, and a filename is weak evidence: its number
 * may be another year's verifikat or a supplier invoice number. A link to a
 * posted verifikat can never be moved (enforce_document_journal_entry_immutability),
 * so where the bytes already sit is the stronger word. It wins over the
 * filename unless both copies are the export's own (isTheExportsOwnCopy): a
 * copy the provider migration carried over, one a person placed, one from the
 * inbox, one from before links recorded their basis, or one this import made
 * from the same number in another year keeps the file where it is.
 *
 * `filename` is the name the target was resolved from, or null for a target
 * the person picked by hand (override): their word on which verifikat, given
 * without knowing the file already has one, is never the export's.
 *
 * Bytes already on `target` itself answer null: a re-run converges on the
 * row already there, as before. Nor is another verifikat of the same source
 * voucher elsewhere (`sameVoucher`): its other parts, and what corrects any of
 * them. The file is the underlag of them all.
 *
 * Reads only. A copy placed between this read and the attach is not seen, as
 * with every SELECT-then-insert dedupe (dedupeByContent in document-service.ts).
 * Throws when a read fails, so a failure never reads as "nowhere else".
 */
export async function underlagHeldElsewhere(
  supabase: SupabaseClient,
  companyId: string,
  sha256Hash: string,
  target: UnderlagAttachTarget,
  options: { filename: string | null; sameVoucher?: readonly string[] },
): Promise<UnderlagHeldElsewhere | null> {
  const ownVoucher = new Set(options.sameVoucher)
  const held = await fetchAllRows<HeldCopy>(({ from, to }) =>
    supabase
      .from('document_attachments')
      .select('id, journal_entry_id, link_evidence, created_at')
      .eq('company_id', companyId)
      .eq('sha256_hash', sha256Hash)
      .eq('is_current_version', true)
      .is('link_struck_at', null)
      .not('journal_entry_id', 'is', null)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to),
  )
  const copies = held.filter((copy) => !ownVoucher.has(copy.journal_entry_id))
  if (copies.length === 0 || copies.some((copy) => copy.journal_entry_id === target.id)) return null

  const { data: holderRows, error: holderError } = await vouchersById(
    supabase, companyId, [...new Set(copies.map((copy) => copy.journal_entry_id))])
  if (holderError) throw dbError(holderError, 'underlag attach: holder lookup failed')
  const holders = new Map(holderRows.map((row) => [row.id, row]))
  // The other parts of a holder's voucher have no number of the file's to be judged by: what this import put there follows the holder's copy.
  const partsOfHolders = await fetchOtherParts(supabase, companyId, holderRows)
  const following = new Set([...partsOfHolders.values()].flatMap(({ parts }) => parts.map((part) => part.id)))

  for (const copy of copies) {
    if (following.has(copy.journal_entry_id) && isPlacedByFilename(copy)) continue
    const holder = holders.get(copy.journal_entry_id)
    if (isTheExportsOwnCopy(copy, holder, target, options.filename)) continue
    return {
      voucher: holder ? formatVoucher(holder) : '-',
      journal_entry_id: copy.journal_entry_id,
      entry_date: holder?.entry_date ?? null,
      document_id: copy.id,
    }
  }
  return null
}

/**
 * What a verifikat already has of these bytes. `live` is its underlag: a new
 * link of them there adds nothing, so that row is the answer. `struckIds` are
 * the rows a person struck there (strike-link.ts). They are not underlag, but
 * an upload keyed on the verifikat alone answers with one as if it were, so a
 * key for a new row names them (keyAfterStrikes). `corrections` are what
 * corrects the verifikat (correctionsOf): its underlag went along to them.
 */
export async function sameBytesOnVoucher(
  supabase: SupabaseClient,
  companyId: string,
  journalEntryId: string,
  sha256Hash: string,
  corrections: readonly string[] = [],
): Promise<{ live: DocumentAttachment | null; struckIds: string[] }> {
  const { data, error } = await supabase
    .from('document_attachments')
    .select('*')
    .eq('company_id', companyId)
    .in('journal_entry_id', [journalEntryId, ...corrections])
    .eq('sha256_hash', sha256Hash)
    .eq('is_current_version', true)
    .limit(50)
  if (error) throw dbError(error, 'underlag on verifikat: lookup failed')
  const rows = (data ?? []) as Array<DocumentAttachment & { link_struck_at?: string | null }>
  return {
    live: rows.find((row) => !row.link_struck_at) ?? null,
    struckIds: rows.filter((row) => row.link_struck_at).map((row) => row.id).sort(),
  }
}

/** An idempotency key past the rows struck there: a new row of its own, and a retry still converges on it. */
export function keyAfterStrikes(key: string, struckIds: readonly string[]): string {
  return struckIds.length > 0 ? `${key}:after:${struckIds.join(',')}` : key
}

/** "A12 (2023-03-14)", or null when the verifikat has no number to show. */
function namedVoucher(voucher: string, entryDate: string | null): string | null {
  if (voucher === '-') return null
  return entryDate ? `${voucher} (${entryDate})` : voucher
}

/**
 * The refusal, naming where the file already is and where the import would
 * have put it: the result list shows only the file, and the two dates are
 * what tell a file from another year's export. Unnamed, it is the
 * registry's UNDERLAG_ALREADY_ELSEWHERE text word for word.
 */
export function underlagHeldElsewhereMessages(
  held: Pick<UnderlagHeldElsewhere, 'voucher' | 'entry_date'>,
  target: { voucher_series?: string | null; voucher_number?: number | null; entry_date?: string | null },
): { message_sv: string; message_en: string } {
  const holder = namedVoucher(held.voucher, held.entry_date)
  const targetLabel = formatVoucher(target)
  const here = namedVoucher(targetLabel, target.entry_date ?? null)
  return {
    message_sv:
      `Filen är redan underlag på ${holder ? `verifikation ${holder}` : 'en annan verifikation'} ` +
      `och kopplas därför inte till ${here ?? 'den här verifikationen'}. ` +
      `Hör filen till båda, öppna ${here ? targetLabel : 'verifikationen'} och lägg till filen med Lägg till underlag.`,
    message_en:
      `The file is already underlag on ${holder ? `verifikat ${holder}` : 'another verifikat'}, ` +
      `so it was not attached to ${here ?? 'this verifikat'}. ` +
      `If it belongs to both, open ${here ? targetLabel : 'the verifikat'} and add the file with Add document.`,
  }
}

/** The refusal of a filename that points at a verifikat its link was struck from, in both languages. */
export function underlagStruckHereMessages(
  target: { voucher_series?: string | null; voucher_number?: number | null; entry_date?: string | null },
): { message_sv: string; message_en: string } {
  const here = namedVoucher(formatVoucher(target), target.entry_date ?? null)
  return {
    message_sv: `Filen kopplades inte: dess koppling till ${here ? `verifikation ${here}` : 'verifikationen'} är struken.`,
    message_en: `The file was not attached: its link to ${here ? `verifikat ${here}` : 'the verifikat'} is struck.`,
  }
}
