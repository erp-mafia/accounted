import type { SupabaseClient } from '@supabase/supabase-js'
import { sumOre } from '@/lib/money'
import { PREVIEW_IMPORT_ID } from './sie-append'
import { sourceVoucherKey } from './sie-import'
import { hashSIEPayload, type SIEJobPhase, type SIEPreparedEntry, type SIEPreparedLine } from './sie-job-contract'
import {
  encodeSIEStep, prepareSIEEntries, SIE_CHECKPOINTS, type PreparedSummary, type SIEPreparationJob, type SIEPreparationStore,
} from './sie-job-preparation'
import { SIEJobValidationError, type SIEJobInput } from './sie-jobs'
import type { SIEVoucher } from './types'

/**
 * The verifikat a plain import would book, a page at a time: what the dry run
 * (sie-job-preview.ts) shows of a whole year. Nothing here decides what a
 * verifikat looks like. The job's own preparation (prepareSIEEntries) runs
 * with its work in memory instead of in the job's rows, and a page is cut from
 * the entries it saved there: the ones the job hands the database to book.
 */

/** One line as the import would book it, in SEK, named as GET /journal-entries names a booked one. */
export interface SIEPreviewLine {
  /** After the account mapping. */
  account_number: string
  debit_amount: number
  credit_amount: number
  line_description: string | null
  /** SIE dimension tags, { "<dim_no>": "<code>" }: "1" kostnadsställe, "6" projekt. */
  dimensions: Record<string, string>
}

export interface SIEPreviewVoucher {
  /** The file's reference ("A12"). Null on a verifikat the import adds itself. */
  source_voucher: string | null
  /** The two as the booked verifikat keeps them (sourceVoucherKey). */
  source_voucher_series: string | null
  source_voucher_number: number | null
  /** Null on a skipped one. */
  source_type: SIEPreparedEntry['sourceType'] | null
  /** The series it is booked in; the number is given when it is booked. Null on a skipped one. */
  series: string | null
  date: string
  description: string
  /** Sum of the debits. Null on a skipped one. */
  amount: number | null
  would_add: boolean
  /** Why the import leaves the file's voucher out. */
  skip_reason: PreparedSummary['skipped'][number]['reason'] | null
  /** None on a skipped one. Null on one whose lines alone are more than an answer may be. */
  lines: SIEPreviewLine[] | null
}

export interface SIEVoucherPage {
  /** Of the whole import, not of the page. Together the number of verifikat all pages list. */
  voucher_counts: {
    /** The file's vouchers it books. */
    to_add: number
    /** The file's vouchers it leaves out. */
    skipped: number
    /** The ones it adds itself: the opening balance or the approved difference from it, the adjustment for what was left out. */
    generated: number
  }
  /** The file's vouchers in file order, then the generated ones. */
  vouchers: SIEPreviewVoucher[]
  nextCursor?: string
}

/** Every page prepares the whole file again, so one may hold more than a list's page does. */
export const VOUCHER_PAGE_MAX = 2000

export function previewLine(line: SIEPreparedLine): SIEPreviewLine {
  return {
    account_number: line.account_number,
    debit_amount: line.debit_amount,
    credit_amount: line.credit_amount,
    line_description: line.line_description,
    dimensions: line.dimensions,
  }
}

function bookedVoucher(entry: SIEPreparedEntry, fromFile: boolean): SIEPreviewVoucher {
  return {
    source_voucher: fromFile ? entry.sourceId : null,
    source_voucher_series: entry.sourceSeries,
    source_voucher_number: entry.sourceNumber,
    source_type: entry.sourceType,
    series: entry.series,
    date: entry.date,
    description: entry.description,
    amount: sumOre(entry.lines.map((line) => line.debit_amount)),
    would_add: true,
    skip_reason: null,
    lines: entry.lines.map(previewLine),
  }
}

function skippedVoucher(skipped: PreparedSummary['skipped'][number], voucher: SIEVoucher): SIEPreviewVoucher {
  const { sourceSeries, sourceNumber } = sourceVoucherKey(voucher)
  return {
    source_voucher: skipped.voucherId,
    source_voucher_series: sourceSeries,
    source_voucher_number: sourceNumber,
    source_type: null,
    series: null,
    date: skipped.date,
    description: skipped.description,
    amount: null,
    would_add: false,
    skip_reason: skipped.reason,
    lines: [],
  }
}

/** The job's rows, in memory: what sie_import_chunks would hold, as the JSON it would hold it in. */
function memoryStore(content: string) {
  const chunks = new Map<string, string>()
  const saved = <T>(phase: SIEJobPhase, chunkNo: number): T | null => {
    const chunk = chunks.get(`${phase}:${chunkNo}`)
    return chunk === undefined ? null : (JSON.parse(chunk) as { p_payload: T }).p_payload
  }
  const store: SIEPreparationStore = {
    source: async () => content,
    read: async <T>(chunkNo: number) => saved<[T]>('prepare', chunkNo)?.[0] ?? null,
    write: async (step, args) => {
      // The manifest only grows to the one that is sealed, whose size is checked then.
      if (step === 'checkpoint_sie_preparation') return
      const encoded = encodeSIEStep(step, args)
      if (step === 'save_sie_import_chunk') chunks.set(`${args.p_phase}:${args.p_chunk_no}`, encoded)
    },
    announce: async () => true,
  }
  return { store, saved }
}

/** The file's vouchers from one place in the file to another, booked or skipped. */
function fileVouchers(saved: ReturnType<typeof memoryStore>['saved'], groups: number, from: number, to: number): SIEPreviewVoucher[] {
  const vouchers: SIEPreviewVoucher[] = []
  for (let group = 0, first = 0; group < groups && first < to; group++) {
    const [summary] = saved<[PreparedSummary]>('prepare', SIE_CHECKPOINTS.prepared + group)!
    const size = summary.entries + summary.skipped.length
    if (first + size > from) {
      const booked = new Map<number, SIEPreparedEntry>()
      for (let n = 0; n < summary.chunkCount; n++) {
        for (const entry of saved<SIEPreparedEntry[]>('vouchers', summary.firstChunk + n)!) booked.set(entry.sourceOrdinal, entry)
      }
      const [source] = saved<[SIEVoucher[]]>('prepare', SIE_CHECKPOINTS.snapshot + 1 + group)!
      // The skipped are named in file order: they are the places no entry has.
      let skipped = 0
      for (let n = 0; n < size; n++) {
        const entry = booked.get(first + n)
        const voucher = entry ? bookedVoucher(entry, true) : skippedVoucher(summary.skipped[skipped++], source[n])
        if (first + n >= from && first + n < to) vouchers.push(voucher)
      }
    }
    first += size
  }
  return vouchers
}

/** Where the import goes: the year's period when it exists, and whether the job would seal prior_activity. */
export interface SIEPreviewYear { periodId: string | null; priorActivity: boolean }

/**
 * A cursor is a place in one preview: the company, its year, the file, the
 * account mapping and the options of the request that gave it. The file is
 * sent again for every page, so a page of another preview is refused rather
 * than answered from there.
 */
const cursorAt = (place: number, preview: string) =>
  Buffer.from(JSON.stringify({ place, preview }), 'utf8').toString('base64url')

function placeOf(cursor: string, preview: string): number {
  let at: { place?: unknown; preview?: unknown } | null = null
  try { at = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) } catch { /* Refused below. */ }
  if (at?.preview !== preview || !Number.isInteger(at.place) || (at.place as number) < 0) {
    throw new SIEJobValidationError('cursor hör till en annan fil eller andra inställningar, eller så har bokföringen ändrats sedan dess. ' +
      'Hämta första sidan igen, utan cursor.', 'VALIDATION_ERROR', { field: 'cursor' })
  }
  return at.place as number
}

/**
 * One page of the verifikat the import would book, at most `page.limit` of them
 * and `page.bytes` of JSON. Refuses what the job's preparation refuses.
 * Reads only: `supabase` is asked for the company's chart, legal form and
 * dimensions.
 */
export async function previewSIEVouchers(
  supabase: SupabaseClient, companyId: string, content: string, input: SIEJobInput, year: SIEPreviewYear,
  page: { cursor?: string | null; limit: number; bytes: number },
): Promise<SIEVoucherPage> {
  const preview = hashSIEPayload({ companyId, year, input }).slice(0, 16)
  const from = page.cursor ? placeOf(page.cursor, preview) : 0
  const { start, end } = input.fiscalYear!
  const job: SIEPreparationJob = {
    id: PREVIEW_IMPORT_ID, company_id: companyId, user_id: PREVIEW_IMPORT_ID, fiscal_period_id: year.periodId ?? PREVIEW_IMPORT_ID,
    fiscal_year_start: start, fiscal_year_end: end, file_hash: input.sourceHash, prepared_through: 0,
    manifest: { input, prior_activity: year.priorActivity },
  }
  const { store, saved } = memoryStore(content)
  if (!await prepareSIEEntries(supabase, job, Infinity, store)) throw new Error('SIE preview: the preparation did not finish')

  const sealed = job.manifest as { preparedGroups?: number; preparedEntries: number; finalChunks: number; skippedCounts: { total: number } }
  const generated = Array.from({ length: sealed.finalChunks }, (_, n) => saved<SIEPreparedEntry[]>('finalize', n)!).flat()
  const inFile = sealed.preparedEntries + sealed.skippedCounts.total
  const to = from + page.limit
  const listed = [
    ...fileVouchers(saved, sealed.preparedGroups ?? 0, from, to),
    ...generated.slice(Math.max(from - inFile, 0), Math.max(to - inFile, 0)).map((entry) => bookedVoucher(entry, false)),
  ]

  const vouchers: SIEPreviewVoucher[] = []
  let left = page.bytes
  for (const voucher of listed) {
    let bytes = Buffer.byteLength(JSON.stringify(voucher), 'utf8') + 1
    if (bytes > left) {
      if (vouchers.length) break
      voucher.lines = null
      bytes = Buffer.byteLength(JSON.stringify(voucher), 'utf8') + 1
    }
    left -= bytes
    vouchers.push(voucher)
  }
  const next = from + vouchers.length
  return {
    voucher_counts: { to_add: sealed.preparedEntries, skipped: sealed.skippedCounts.total, generated: generated.length },
    vouchers,
    ...(vouchers.length && next < inFile + generated.length ? { nextCursor: cursorAt(next, preview) } : {}),
  }
}
