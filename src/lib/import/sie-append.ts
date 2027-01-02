import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { roundOre, sumOre } from '@/lib/money'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { distinctFiledVatPeriods, filedVatPeriodsOfDates } from '@/lib/vat/filed-period-for-date'
import { resolveCompanyEntityType, resultClosingAccounts } from '@/lib/company/entity-type'
import { isYearEndAccount } from '@/lib/bookkeeping/bas-data/result-accounts'
import { fetchOtherParts, vouchersById, type VoucherRow } from '@/lib/documents/voucher-ref-resolver'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { resolvePeriodLockForDate } from '@/lib/core/bookkeeping/period-status'
import { whereSieImportInPlace } from '@/lib/bookkeeping/sie-import-in-place'
import { internalAccountingNet } from '@/lib/reports/internal-accounting'
import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { isIsoDateShaped } from '@/lib/invariants'
import { isBasInternalAccount, OBS_ACCOUNT } from '@/lib/bookkeeping/result-account-ranges'
import { mappingsToMap } from './account-mapper'
import { findExistingOpeningBalance, OPENING_BALANCE_EXISTS_CODE, type ExistingOpeningBalance } from './opening-balance/existing'
import { class9AsTheYear, class9KeepRefusalSentence, class9MovementsOf, class9OffZeroNotice, class9RefusalOf, class9YearOf,
  usesClass9, type Class9Movements } from './sie-class9'
import { closedPeriodRefusal, prepareSIEVouchers, sourceVoucherKey } from './sie-import'
import { formatVoucherRef, getEffectiveOpeningBalances, OPENING_BALANCE_DESCRIPTION_RE } from './sie-parser'
import { appendOpeningBalanceDifferences, booksMatchFilePreviousYearWithResult, FILE_OPENING_OFF_CAUSES, openingBalanceLackBooked } from './sie-continuity'
import { monthVouchersOf, outsideYearRefusal, voucherMonthsOf } from './sie-voucher-months'
import type { SIEPreparedEntry, SIEPreparedLine } from './sie-job-contract'
import type { AccountMapping, OpeningBalanceDifference, ParsedSIEFile, SIEVoucher, SIEVoucherMonthsAsBooked } from './types'

const log = createLogger('sie-append')

/**
 * Top up an imported fiscal year with only the file's new vouchers (issue
 * #108; crm#1338, crm#1297, crm#1049).
 *
 * A company that switches system mid-year keeps booking the last weeks in
 * the old system, and a card provider, payroll or POS system exports its own
 * verifikat as a SIE 4I file for a year that is already imported. The append
 * is its own import batch beside the year's import (its base), written by the
 * same job and writer as any import (write_sie_job_entries), so voucher
 * numbers continue in each series and no posted entry is touched. It undoes
 * alone; the base cannot be undone or replaced while an append is live.
 *
 * Every file voucher gets one verdict, from the books (sie_append_plan,
 * migration 20261030131447):
 *
 *   present             same source series and number, same content: skipped
 *   conflict            same source series and number, other content: the
 *                       whole append is refused with the list (a top-up
 *                       cannot change history; replacing the year can). Also
 *                       one the file has no amounts on any more, unless the
 *                       company has reversed it in the books too
 *                       (changedLeftOutVouchers), and one whose number
 *                       another program's file has (below)
 *   possible_duplicate  no such source number, but a posted entry on the
 *                       same date with the same lines: skipped unless the
 *                       user includes it. Not when it has a number of its
 *                       own and every such entry is another voucher of the
 *                       same file, by its number, date and rows: the source
 *                       system has both (two equal sales on one day)
 *   new                 added
 *
 * A number is matched within the file's own program: a card provider's A1 is
 * not Fortnox's. But the year takes it once, whatever program its file came
 * from (journal_import_source_owned_idx), since one voucher can be in two
 * programs' files in two versions. So a voucher that would be added, and whose
 * number a posted verifikat from another program's file has, is a conflict
 * that names that file (numberHeld, migration 20270101113655).
 *
 * An imported voucher the company has reversed itself (storno) still counts
 * as booked when the year holds no posted copy of it: by number it is present
 * or a conflict, and it and its storno (on its own date and the voucher's)
 * make a voucher with the same lines a possible duplicate, so the append
 * never books it again (migration 20261215043100). One the undo of its own
 * batch reversed, as that undo's receipts name it, counts for nothing: an
 * undone append can be made again.
 *
 * Refused as a whole besides: an #IB that differs from what the year opens
 * on (only a warning when the books open on the file's own #UB -1, see
 * booksMatchFilePreviousYearWithResult, or hold what the #IB lacks to balance
 * where the year's import books it, see openingBalanceLackBooked; never asked
 * when the file holds nothing new), a new voucher that does not balance to the öre (no 1 kr öresutjämning,
 * a top-up must match its source) or uses an unmapped account, and a new
 * voucher dated outside the file's year, in a closed or locked year or behind
 * the company lock date.
 * #UB and #RES are never booked. Other warnings: a filed VAT period gets new
 * vouchers; year-end vouchers (88xx, 89xx, the form's result account) land
 * while the next year already has a posted IB.
 *
 * A voucher whose rows are dated in other months (sie-voucher-months.ts) is
 * judged as one, whichever way the books hold it: whole on its date, or as a
 * verifikat per month. All of it is added or none, by month when the caller
 * says so, else as the year's last import of the same program did
 * (yearRowMonths). A part alone proves nothing: it can look like the same
 * month of another voucher. Of one without a number, which only its content
 * tells, it is said when it is added (partlyBookedWarning).
 *
 * The plan runs on the same rule in the preview (the wizard's append-plan
 * route, the MCP preflight and staging), at submit (submitSIEJob refuses
 * before anything is archived or queued) and in the job's preparation per
 * voucher group, which decides what is written: the books can change between
 * preview and job, and the job's plan is the one that holds.
 */

export type SIEAppendVerdict = 'present' | 'conflict' | 'possible_duplicate' | 'new'

/** The posted verifikat from another program's file that has a voucher's source series and number. */
export interface SIEAppendNumberHolder {
  entryId: string
  /** The verifikat, or several: what stands of one booked by its rows' months (readSIEAppendVerdicts). */
  voucher: string
  importId: string
  filename: string
}

export interface SIEAppendVerdictRow {
  sourceOrdinal: number
  verdict: SIEAppendVerdict
  entryId: string | null
  /** The booked verifikat the voucher matched, e.g. "A12". */
  voucher: string | null
  /** The booked verifikat that some of its months look like, when it has no number of its own and is not taken for booked. */
  partsLike?: string[]
  /**
   * Of a possible duplicate, the source numbers of all the verifikat it looks like, when an import of the same program
   * booked every one of them under its own. Only from sie_append_plan to readSIEAppendVerdicts.
   */
  alikeSources?: Array<{ series: string | null; number: number }>
  /** Who has the number of a voucher that no import of its own program booked: it cannot be written. */
  numberHeld?: SIEAppendNumberHolder
}

export interface SIEAppendVoucher {
  sourceOrdinal: number
  /** The voucher's source reference ("A12"; "#5" without a number). */
  sourceId: string
  date: string
  description: string
  /** Sum of the debits, kronor. */
  amount: number
  verdict: SIEAppendVerdict
  /** Booked as (after the series map). */
  series: string
  /** The booked verifikat it matched (present, conflict, possible_duplicate). */
  matchedVoucher: string | null
  /** Carries a year-end line (88xx, 89xx or the form's result account). */
  yearEnd: boolean
  /** The lines as the job books them. Only with SIEAppendOptions.includeLines. */
  lines?: SIEPreparedLine[]
}

export interface SIEAppendSeries {
  /** The series the file's vouchers would be booked in (the file's own, or voucherSeries, default B, for series-less ones). */
  source: string
  /** The series they are booked in. */
  target: string
  /** The year already uses `source`. */
  exists: boolean
  vouchers: number
}

export interface SIEAppendRefusal {
  code:
    | 'SIE_IMPORT_APPEND_NO_BASE'
    | 'SIE_IMPORT_APPEND_CONFLICT'
    | 'SIE_IMPORT_APPEND_OPENING_BALANCE_DIFFERS'
    | 'SIE_IMPORT_APPEND_INVALID_VOUCHERS'
    | 'SIE_IMPORT_APPEND_NOTHING_NEW'
    | 'SIE_IMPORT_PERIOD_LOCKED'
    | 'SIE_IMPORT_UNSUPPORTED_ACCOUNT_CLASS'
    | typeof OPENING_BALANCE_EXISTS_CODE
    | 'VALIDATION_ERROR'
  /** Finished Swedish sentence naming what is in the way. */
  message: string
  /** The same in English, where the refusal has it. Elsewhere English is the registry's sentence for the code. */
  messageEn?: string
  details: Record<string, unknown>
}

export interface SIEAppendPlan {
  fiscalPeriodId: string | null
  baseImportId: string | null
  fiscalYear: { start: string; end: string } | null
  /** Of the file's vouchers, but for toAdd: how many verifikat they become, more than the vouchers when some are booked by month. */
  counts: { total: number; present: number; conflicts: number; possibleDuplicates: number; new: number; toAdd: number }
  /** What the vouchers are booked by, for the submit to seal: the reviewed mappings, with class 9 where the year has it.
   * Absent in a plan refused before that. */
  mappings?: AccountMapping[]
  /** Every voucher that is not already booked, in file order (at most LIST_LIMIT). One added by month has a row per verifikat. */
  vouchers: SIEAppendVoucher[]
  vouchersTruncated: boolean
  /** How many rows `vouchers` has without that limit. */
  voucherRows: number
  /** The added vouchers with rows dated in another month, and how they are booked (sie-voucher-months.ts). Absent when there are none. */
  voucherMonths?: SIEVoucherMonthsAsBooked
  series: SIEAppendSeries[]
  /** The series the year already uses: where a new series can be mapped to. */
  yearSeries: string[]
  /** Swedish. */
  warnings: string[]
  refusal: SIEAppendRefusal | null
}

export interface SIEAppendOptions {
  includePossibleDuplicates?: boolean
  /** The series for a voucher the file gives none (default B), as in a first import (crm#1751). */
  voucherSeries?: string
  /** Keyed by the series a voucher would be booked in: its own, or voucherSeries. */
  seriesMap?: Record<string, string>
  /** Book a voucher's rows in the month the file dates them, or not. Left out, as the year's last import of the program did. */
  splitVouchersByMonth?: boolean
  /** Put each listed voucher's lines in the plan. What a preview shows, never a job option. */
  includeLines?: boolean
}

const LIST_LIMIT = 500
const NAMED_LIMIT = 10
/** Placeholder batch id for a preview: the content hash leaves it out. */
export const PREVIEW_IMPORT_ID = '00000000-0000-0000-0000-000000000000'
/** Bound one sie_append_plan request below the job's 1 MB chunk. */
const PLAN_REQUEST_BYTES = 900_000
const PLAN_REQUEST_ENTRIES = 1_000

/** The first ten refs of a refusal, and how many more there are. */
export function namedRefs(refs: string[], more = (count: number) => `och ${count} till`): string {
  const shown = refs.slice(0, NAMED_LIMIT).join(', ')
  return refs.length > NAMED_LIMIT ? `${shown} ${more(refs.length - NAMED_LIMIT)}` : shown
}

/** The file voucher's own balance, mapped lines only: exactly zero under roundOre, or not. */
export function appendVoucherImbalance(voucher: Pick<SIEVoucher, 'lines'>, accountMap: ReadonlyMap<string, string>): number {
  let sum = 0
  for (const line of voucher.lines) {
    if (!accountMap.get(line.account)) continue
    sum = roundOre(sum + roundOre(line.amount))
  }
  return sum
}

/** The entries of each voucher that is booked by its rows' months, first part first, by the voucher's ordinal. */
export type SIEAppendParts = ReadonlyMap<number, SIEPreparedEntry[]>

/**
 * What the prepared vouchers with rows in other months (`entries`, whole) are
 * as a verifikat per month (monthVouchersOf). The first part has its voucher's
 * ordinal. Each further one has a place after the file's last voucher, from
 * `partOrdinal` on, whether it is added or not: the same place in the plan of
 * the whole file as in the job, which reads it group by group.
 */
export function prepareSIEAppendParts(
  parsed: Pick<ParsedSIEFile, 'stats' | 'openingBalances' | 'vouchers'>,
  entries: SIEPreparedEntry[],
  { mapped, startOrdinal, partOrdinal }: { mapped: ReadonlyMap<string, string>; startOrdinal: number; partOrdinal: number },
  prepare: (vouchers: SIEVoucher[], startOrdinal: number) => SIEPreparedEntry[],
): { parts: SIEAppendParts; further: number } {
  const wholes = new Set(entries.map(({ sourceOrdinal }) => sourceOrdinal))
  const parts = new Map<number, SIEPreparedEntry[]>()
  let further = 0
  for (const [index, voucher] of parsed.vouchers.entries()) {
    const months = monthVouchersOf(voucher, parsed, mapped)
    if (!months) continue
    const ordinal = startOrdinal + index
    const [first, ...others] = months
    if (wholes.has(ordinal)) {
      const prepared = [...prepare([first], ordinal), ...prepare(others, partOrdinal + further)]
      // A voucher is booked with all of its months or not at all.
      if (prepared.length !== months.length) throw new Error(`SIE voucher ${formatVoucherRef(voucher, ordinal + 1)} cannot be prepared by month`)
      parts.set(ordinal, prepared)
    }
    further += others.length
  }
  return { parts, further }
}

/** What the year's completed imports did with rows dated in another month than their voucher (sie-voucher-months.ts). */
interface YearRowMonths {
  /** The last import from the program that had such rows booked them by month, or not. Null when none had any. */
  answer: boolean | null
  /** Some import, from whatever program, booked them by month: the year can hold a voucher as several verifikat. */
  booked: boolean
}

export async function yearRowMonths(
  supabase: SupabaseClient, companyId: string, periodId: string, program: string | null,
): Promise<YearRowMonths> {
  const imports = await fetchAllRows<{ program: string | null; by_month: unknown }>(({ from, to }) => supabase.from('sie_imports')
    .select('program:migration_documentation->>sourceSystem,by_month:migration_documentation->voucherMonths->byMonth')
    .eq('company_id', companyId).eq('fiscal_period_id', periodId).eq('job_kind', 'import').eq('job_state', 'completed')
    .not('migration_documentation->voucherMonths', 'is', null)
    .order('created_at', { ascending: false }).order('id').range(from, to))
  const last = imports.find((row) => row.program === program)
  return { answer: last ? last.by_month === true : null, booked: imports.some((row) => row.by_month === true) }
}

/** Whether an append of the file books rows in the month they are dated: as asked, else as planSIEAppend finds. */
export async function appendBooksByMonth(
  supabase: SupabaseClient, companyId: string, parsed: Pick<ParsedSIEFile, 'stats' | 'openingBalances' | 'vouchers' | 'header'>, asked?: boolean,
): Promise<boolean> {
  // Most files have no such rows, and nothing to ask the books for.
  if (!voucherMonthsOf(parsed)) return false
  if (asked !== undefined) return asked
  const periodId = await periodIdOfFile(supabase, companyId, parsed)
  return periodId !== null && (await yearRowMonths(supabase, companyId, periodId, parsed.header.program ?? null)).answer === true
}

const sourceNumberKey = (series: string | null, number: number) => JSON.stringify([series, number])

/** A file's vouchers by source number, as their verifikat keep it (sourceVoucherKey): the date and rows of each, to tell two equal ones. */
export function numberedVouchersOf(vouchers: readonly SIEVoucher[]): ReadonlyMap<string, string> {
  return new Map(vouchers.flatMap((voucher): Array<[string, string]> => {
    const { sourceSeries, sourceNumber } = sourceVoucherKey(voucher)
    const rows = voucher.lines.map((line) => `${line.account} ${roundOre(line.amount)}`).sort()
    return sourceNumber === null ? [] : [[sourceNumberKey(sourceSeries, sourceNumber), JSON.stringify([voucher.date, rows])]]
  }))
}

/**
 * The verdicts for prepared entries, read from the books in bounded requests.
 * `program` is the file's #PROGRAM: a source number is matched only within
 * batches of the same program. One that another program's verifikat has makes
 * a new voucher a conflict; one that looks booked keeps its verdict, and the
 * holder on it. Of a holder booked by its rows' months only the first has the
 * number, and every month is named: reversing that one alone would leave the
 * others beside the voucher that takes its number.
 *
 * With `parts`, a voucher the books may hold as a verifikat per month is asked
 * about whole and part by part, and gets one verdict (verdictOfVoucher).
 *
 * `fileVouchers` answers the vouchers of the whole file, also when `entries`
 * are a part of it (numberedVouchersOf). It is asked only when a voucher with a
 * number of its own looks like nothing but verifikat booked from other
 * numbers: one the file still holds with the same date and rows is another
 * voucher. One it no longer holds may be this one under a new number, and one
 * it holds with other rows was corrected here since: still a possible
 * duplicate, as is a voucher without a number of its own.
 */
export async function readSIEAppendVerdicts(
  supabase: SupabaseClient,
  companyId: string,
  periodId: string,
  program: string | null,
  entries: SIEPreparedEntry[],
  fileVouchers: () => Promise<ReadonlyMap<string, string>>,
  parts?: SIEAppendParts,
): Promise<Map<number, SIEAppendVerdictRow>> {
  const verdicts = new Map<number, SIEAppendVerdictRow>()
  let batch: SIEPreparedEntry[] = []
  let bytes = 2
  /** The source number each question was asked with. */
  const numbers = new Map<number, string>()
  const flush = async () => {
    if (!batch.length) return
    const { data, error } = await supabase.rpc('sie_append_plan', {
      p_company_id: companyId, p_period_id: periodId, p_source_program: program, p_entries: batch,
    })
    if (error) throw new Error(`SIE append plan failed: ${error.message}`)
    for (const row of (data ?? []) as SIEAppendVerdictRow[]) verdicts.set(row.sourceOrdinal, row)
    batch = []
    bytes = 2
  }
  const ask = async (entry: SIEPreparedEntry) => {
    const size = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 1
    if (batch.length && (bytes + size > PLAN_REQUEST_BYTES || batch.length >= PLAN_REQUEST_ENTRIES)) await flush()
    batch.push(entry)
    bytes += size
    if (entry.sourceNumber !== null) numbers.set(entry.sourceOrdinal, sourceNumberKey(entry.sourceSeries, entry.sourceNumber))
  }
  // A part is asked about by a number below zero, which no voucher of a file has.
  const askedInParts = new Map<SIEPreparedEntry, number[]>()
  let question = 0
  for (const entry of entries) {
    await ask(entry)
    const questions: number[] = []
    for (const part of eitherOpening(parts?.get(entry.sourceOrdinal) ?? [])) {
      questions.push(--question)
      await ask({ ...part, sourceOrdinal: question })
    }
    if (questions.length) askedInParts.set(entry, questions)
  }
  await flush()
  let file: ReadonlyMap<string, string> | undefined
  for (const [asked, { alikeSources, ...row }] of verdicts) {
    if (!alikeSources) continue
    const number = numbers.get(asked)
    if (number !== undefined) file ??= await fileVouchers()
    const own = number === undefined ? undefined : file?.get(number)
    const others = own !== undefined && alikeSources.every((source) => file?.get(sourceNumberKey(source.series, source.number)) === own)
    verdicts.set(asked, others ? { ...row, verdict: 'new', entryId: null, voucher: null } : row)
  }
  for (const [{ sourceOrdinal, sourceNumber }, questions] of askedInParts) {
    const [whole, ...inParts] = [sourceOrdinal, ...questions].map((asked) => {
      const verdict = verdicts.get(asked)
      if (!verdict) throw new Error('SIE append plan has no verdict for a voucher asked about in parts')
      return verdict
    })
    const verdict = verdictOfVoucher(whole, inParts)
    const like = verdict.verdict === 'new' && sourceNumber === null
      ? inParts.flatMap((part) => part.verdict === 'possible_duplicate' && part.voucher ? [part.voucher] : []) : []
    // The whole and its first part have the same number.
    const numberHeld = [whole, ...inParts].find((form) => form.numberHeld)?.numberHeld
    verdicts.set(sourceOrdinal, { ...verdict, sourceOrdinal, ...(like.length ? { partsLike: like } : {}), ...(numberHeld ? { numberHeld } : {}) })
    for (const asked of questions) verdicts.delete(asked)
  }
  const standing = await standingVerifikat(supabase, companyId, [...verdicts.values()].flatMap(({ numberHeld }) => numberHeld?.entryId ?? []))
  for (const [sourceOrdinal, row] of verdicts) {
    if (!row.numberHeld) continue
    const { entryId } = row.numberHeld
    const stands = standing.get(entryId)
    // One reversed from behind a lock stays posted and keeps its number: to reverse what stands in its place frees nothing.
    const voucher = stands?.itself ? stands.vouchers.join(', ') : row.numberHeld.voucher
    verdicts.set(sourceOrdinal, { ...row, ...(row.verdict === 'new' ? { verdict: 'conflict', entryId, voucher } : {}), numberHeld: { ...row.numberHeld, voucher } })
  }
  return verdicts
}

/**
 * What the books are asked of a voucher's parts. A voucher moved whole that is
 * worded as an ingående balans is asked about both as the year's opening
 * balance and as an ordinary verifikat: the import books it as one or the
 * other (isMovedByMonth), and the comparison counts which.
 */
function eitherOpening(parts: SIEPreparedEntry[]): SIEPreparedEntry[] {
  const [whole, ...others] = parts
  if (!whole || others.length || !OPENING_BALANCE_DESCRIPTION_RE.test(whole.description)) return parts
  return [whole, { ...whole, sourceType: whole.sourceType === 'import' ? 'opening_balance' : 'import' }]
}

/**
 * One verdict for a voucher the books may hold whole or as a verifikat per
 * month. Its number says which, and whether it has changed: the first part is
 * booked with it, and covers what the others hold (SIEPreparedEntry.otherParts).
 * A further part has no number, so only another form of a voucher moved whole
 * (eitherOpening) is found by one after the first.
 * Without a match on the number, the whole of it must look booked, or every
 * part. A part that alone looks like a booked entry says nothing.
 */
function verdictOfVoucher(whole: SIEAppendVerdictRow, parts: SIEAppendVerdictRow[]): SIEAppendVerdictRow {
  for (const byNumber of ['present', 'conflict'] as const) {
    const found = [whole, ...parts].find(({ verdict }) => verdict === byNumber)
    if (found) return found
  }
  return whole.verdict === 'new' && parts.every(({ verdict }) => verdict === 'possible_duplicate') ? parts[0] : whole
}

/** A file voucher whose number the books hold with other content, or from another program's file. */
export interface SIEAppendConflict {
  sourceId: string
  /** The booked verifikat, or several: one booked by its rows' months. */
  voucher: string | null
  /** The file has no amount on it any more, as on one the source system has cancelled. */
  emptied?: true
  /** The import of another program's file that the booked verifikat came with. */
  otherImport?: Pick<SIEAppendNumberHolder, 'importId' | 'filename'>
}

function conflictOf(sourceId: string, { voucher, numberHeld }: SIEAppendVerdictRow): SIEAppendConflict {
  if (!numberHeld) return { sourceId, voucher }
  const { importId, filename } = numberHeld
  return { sourceId, voucher: numberHeld.voucher, otherImport: { importId, filename } }
}

export interface SIEAppendGroupResult {
  /** The entries to write, the series map applied. */
  entries: SIEPreparedEntry[]
  present: number
  possibleDuplicatesSkipped: number
  possibleDuplicatesIncluded: number
  conflicts: SIEAppendConflict[]
  invalid: Array<{ sourceId: string; reason: 'unbalanced' | 'unmapped' }>
  /** Of the vouchers added: those without a number of their own that some booked verifikat look like a part of. */
  partlyBooked: SIEPartlyBooked[]
}

export interface SIEPartlyBooked { sourceId: string; vouchers: string[] }
export interface SIEPartlyBookedCount { count: number; first: SIEPartlyBooked[] }

/**
 * What one group of prepared entries contributes to an append: the verdicts
 * applied, the strict balance checked on what would be written, the series
 * map applied. Pure; the job throws on conflicts or invalid vouchers. With
 * `parts` the vouchers added are booked by month: each first part in its
 * voucher's place, the further ones last.
 */
export function selectSIEAppendEntries(
  entries: SIEPreparedEntry[],
  verdicts: ReadonlyMap<number, SIEAppendVerdictRow>,
  voucherAt: (sourceOrdinal: number) => Pick<SIEVoucher, 'lines'> | undefined,
  accountMap: ReadonlyMap<string, string>,
  options: Pick<SIEAppendOptions, 'includePossibleDuplicates' | 'seriesMap'>,
  parts?: SIEAppendParts,
): SIEAppendGroupResult {
  const result: SIEAppendGroupResult = { entries: [], present: 0, possibleDuplicatesSkipped: 0,
    possibleDuplicatesIncluded: 0, conflicts: [], invalid: [], partlyBooked: [] }
  // An append holds no numbers for skipped vouchers (crm#1599): its numbers
  // continue the year's series, and a skipped voucher may be one the books
  // already hold (cancelled in the source after it was imported), which
  // only the books could tell. A hold here could document a booked voucher
  // as never booked.
  const appended = ({ numberGap: _held, ...entry }: SIEPreparedEntry): SIEPreparedEntry => {
    const target = options.seriesMap?.[entry.series]
    return target && target !== entry.series ? { ...entry, series: target } : entry
  }
  const further: SIEPreparedEntry[] = []
  for (const entry of entries) {
    const verdict = verdicts.get(entry.sourceOrdinal)
    if (!verdict) throw new Error(`SIE append plan has no verdict for ${entry.sourceId}`)
    if (verdict.verdict === 'present') { result.present++; continue }
    if (verdict.verdict === 'conflict') { result.conflicts.push(conflictOf(entry.sourceId, verdict)); continue }
    if (verdict.verdict === 'possible_duplicate') {
      if (!options.includePossibleDuplicates) { result.possibleDuplicatesSkipped++; continue }
      // Counted also when it cannot be added: by this count the choice to include them is shown, and can be taken back.
      result.possibleDuplicatesIncluded++
      if (verdict.numberHeld) { result.conflicts.push(conflictOf(entry.sourceId, verdict)); continue }
    }
    const voucher = voucherAt(entry.sourceOrdinal)
    if (!voucher || appendVoucherImbalance(voucher, accountMap) !== 0) {
      result.invalid.push({ sourceId: entry.sourceId, reason: 'unbalanced' })
      continue
    }
    if (verdict.partsLike) result.partlyBooked.push({ sourceId: entry.sourceId, vouchers: verdict.partsLike })
    const [first, ...others] = parts?.get(entry.sourceOrdinal) ?? [entry]
    result.entries.push(appended(first))
    for (const part of others) further.push(appended(part))
  }
  for (const part of further) result.entries.push(part)
  return result
}

/**
 * The skipped vouchers an append cannot leave out: an unbalanced one, or one
 * that moves a balance on an unmapped account. One that moves none (Fortnox
 * 0099, the same amount in debit and credit) is left out as an import leaves
 * it out: no door offers such an account a target, so refusing it would refuse
 * every append of a file that has one.
 */
export function invalidSkippedVouchers(skipped: ReturnType<typeof prepareSIEVouchers>['skippedDetails']): SIEAppendGroupResult['invalid'] {
  return skipped.flatMap((s): SIEAppendGroupResult['invalid'] => s.reason === 'unmapped'
    ? (s.leftOut ? [] : [{ sourceId: s.voucherId, reason: 'unmapped' }])
    : s.reason === 'unbalanced' || s.reason === 'single_line' ? [{ sourceId: s.voucherId, reason: 'unbalanced' }] : [])
}

/**
 * The vouchers left out of an append (`leftOut`) whose number the books hold: booked with amounts, and since changed in
 * the source to move none, or cancelled there. Asked for without lines, so one that is booked never reads as the same.
 * One the company has reversed itself, with no correction standing in its place, moves nothing in the books either: no
 * conflict.
 */
export async function changedLeftOutVouchers(
  supabase: SupabaseClient, companyId: string, periodId: string, program: string | null,
  skipped: ReturnType<typeof prepareSIEVouchers>['skippedDetails'],
): Promise<SIEAppendGroupResult['conflicts']> {
  const left = skipped.filter(s => s.leftOut)
  const asked = left.map((s): SIEPreparedEntry => ({ ...s.leftOut!, sourceId: s.voucherId, date: s.date, description: s.description,
    sourceType: 'import', sieImportId: PREVIEW_IMPORT_ID, lines: [] }))
  const verdicts = await readSIEAppendVerdicts(supabase, companyId, periodId, program, asked, async () => new Map<string, string>())
  const booked = left.flatMap((s) => {
    const row = verdicts.get(s.leftOut!.sourceOrdinal)
    if (!row) throw new Error(`SIE append plan has no verdict for ${s.voucherId}`)
    return row.verdict === 'new' ? [] : [{ row, sourceId: s.voucherId,
      emptied: (s.sourceLines ?? []).every(line => roundOre(line.amount) === 0) }]
  })
  const standing = await standingVerifikat(supabase, companyId, booked.flatMap(({ row }) => row.entryId ?? []))
  return booked.flatMap(({ row, sourceId, emptied }): SIEAppendConflict[] => {
    const stands = row.entryId ? standing.get(row.entryId) : undefined
    // A month of it that is not found may still stand: reversing those that are would not be enough.
    if (!stands?.all) return [{ sourceId, voucher: row.voucher }]
    if (!stands.vouchers.length) return []
    return [{ sourceId, voucher: stands.vouchers.join(', '), ...(emptied ? { emptied: true } : {}) }]
  })
}

type BookedEntry = Pick<VoucherRow, 'id' | 'status' | 'voucher_series' | 'voucher_number'>

/**
 * What still stands in the books of the source voucher each entry was booked
 * from: the entry, or the correction in its place, and the same for the other
 * months of one booked by its rows' months (fetchOtherParts). `all` is false
 * when some of those months are not found, and `itself` true when the entry is
 * one of those that stand.
 */
async function standingVerifikat(
  supabase: SupabaseClient, companyId: string, entryIds: string[],
): Promise<Map<string, { vouchers: string[]; all: boolean; itself: boolean }>> {
  const standing = new Map<string, { vouchers: string[]; all: boolean; itself: boolean }>()
  if (!entryIds.length) return standing
  /** The posted or reversed verifikat that point at one of these. */
  const pointingAt = async (column: 'reverses_id' | 'correction_of_id', ids: string[]) => {
    const rows = await readInSlices<BookedEntry & Record<typeof column, string>>(ids, (slice) => supabase.from('journal_entries')
      .select('id, status, voucher_series, voucher_number, reverses_id, correction_of_id')
      .eq('company_id', companyId).in('status', ['posted', 'reversed']).in(column, slice))
    if (rows.error) throw new Error(rows.error.message)
    return rows.data
  }
  const booked = await vouchersById(supabase, companyId, entryIds)
  if (booked.error) throw new Error(booked.error.message)
  const otherParts = await fetchOtherParts(supabase, companyId, booked.data)
  // Each entry on the way, with the one it is asked for.
  let entries: Array<{ entry: BookedEntry; asked: string }> = []
  for (const entry of booked.data) {
    const others = otherParts.get(entry.id)
    standing.set(entry.id, { vouchers: [], all: !others?.notFound, itself: false })
    for (const each of [entry, ...others?.parts ?? []]) entries.push({ entry: each, asked: entry.id })
  }
  while (entries.length > 0) {
    // One reversed out of a locked month stays posted, with its storno against it (postedStornosOf, correction-chain.ts).
    const stornos = await pointingAt('reverses_id', entries.flatMap(({ entry }) => entry.status === 'posted' ? entry.id : []))
    const stornoed = new Set(stornos.flatMap((storno) => storno.status === 'posted' ? storno.reverses_id : []))
    const reversed = new Map<string, string>()
    for (const { entry, asked } of entries) {
      if (entry.status === 'posted' && !stornoed.has(entry.id)) {
        const stands = standing.get(asked)!
        stands.vouchers.push(formatVoucher(entry))
        if (entry.id === asked) stands.itself = true
      } else reversed.set(entry.id, asked)
    }
    entries = (await pointingAt('correction_of_id', [...reversed.keys()])).map((entry) => ({ entry, asked: reversed.get(entry.correction_of_id)! }))
  }
  return standing
}

/** What a preview says of the vouchers left out because an account on them has no target; none of them moves a balance. */
export function leftOutWithoutTargetWarnings(refs: string[]): string[] {
  if (!refs.length) return []
  return [refs.length === 1
    ? `Verifikation ${refs[0]} bokförs inte: den är på ett konto utan målkonto och ändrar inget saldo.`
    : `${refs.length} verifikationer bokförs inte: ${namedRefs(refs)}. De är på konton utan målkonto och ändrar inga saldon.`]
}

/**
 * A voucher without a number of its own is known only by its content. One that
 * is booked by month and has since been corrected in one of them is no longer
 * told from a new one with a month like another's. It is added, and whoever
 * adds it is told which verifikat to compare it with.
 */
export function partlyBookedWarning({ count, first }: SIEPartlyBookedCount): string[] {
  if (!count) return []
  const refs = first.map(({ sourceId, vouchers }) => `${sourceId} (${vouchers.join(', ')})`).join(', ')
  return [`${count} ${count === 1 ? 'verifikation' : 'verifikationer'} utan eget nummer är med i sin helhet, fast en del av ` +
    `${count === 1 ? 'den' : 'dem'} ser ut att redan vara bokförd: ${refs}${count > first.length ? ` och ${count - first.length} till` : ''}. ` +
    'Jämför dem, så att inget bokförs dubbelt.']
}

/** The vouchers counted, with the first of them, group by group. */
export function countPartlyBooked(found: SIEPartlyBooked[], before?: SIEPartlyBookedCount): SIEPartlyBookedCount {
  return { count: (before?.count ?? 0) + found.length, first: [...before?.first ?? [], ...found].slice(0, NAMED_LIMIT) }
}

/** The refusal of the first voucher an append would add on a day outside the file's year. The books may hold others there. */
export function appendOutsideYearRefusal(
  { entries }: Pick<SIEAppendGroupResult, 'entries'>, voucherAt: (sourceOrdinal: number) => SIEVoucher | undefined,
  parsed: Pick<ParsedSIEFile, 'stats' | 'openingBalances'>, byMonth: boolean,
): SIEAppendRefusal | null {
  for (const { sourceOrdinal, date } of entries) {
    // A further part has no voucher of its own in the file, and always lies in the year.
    const voucher = voucherAt(sourceOrdinal)
    const outside = voucher && outsideYearRefusal(voucher, date, parsed, byMonth)
    if (outside) return { code: 'VALIDATION_ERROR', message: outside.message, details: { ...outside.details } }
  }
  return null
}

const conflictRef = (c: SIEAppendConflict) => c.voucher && c.voucher !== c.sourceId ? `${c.sourceId} (bokförd som ${c.voucher})` : c.sourceId

/** The booked verifikat the file has no amounts on any more, and what to do about them. Null when there are none. */
export function emptiedSentence(conflicts: readonly SIEAppendConflict[]): string | null {
  const emptied = conflicts.filter(c => c.emptied)
  if (!emptied.length) return null
  const one = emptied.length === 1
  return `${one ? 'En bokförd verifikation' : `${emptied.length} bokförda verifikationer`} har inga belopp längre i filen: ${namedRefs(emptied.map(conflictRef))}. ` +
    `Är ${one ? 'den makulerad' : 'de makulerade'} i det gamla programmet: återför ${one ? 'den' : 'dem'} i bokföringen också och försök igen.`
}

/** The conflicts over a number that another program's file has, file by file. */
function byOtherFile(conflicts: readonly SIEAppendConflict[]): Array<{ filename: string; taken: SIEAppendConflict[] }> {
  const files = new Map(conflicts.flatMap(({ otherImport: file }) => file ? [[file.importId, file.filename] as const] : []))
  return [...files].map(([importId, filename]) => ({ filename, taken: conflicts.filter(c => c.otherImport?.importId === importId) }))
}

/**
 * The numbers other programs' files have taken, and what to do. A reversed
 * verifikat gives its number back: that serves one event in two versions, of
 * which one may stand, and two events, of which the reversed one is then
 * missing. Only two events may have a series each. Undoing the whole of the
 * other import would take out the vouchers that are only there. Null when
 * there are none.
 */
export function takenNumberSentence(conflicts: readonly SIEAppendConflict[]): string | null {
  const files = byOtherFile(conflicts)
  if (!files.length) return null
  return files.map(({ filename, taken }) => `${taken.length} av filens verifikationer har samma nummer som ` +
    `${taken.length === 1 ? 'en verifikation' : 'verifikationer'} från en annan fil, ${filename}: ${namedRefs(taken.map(conflictRef))}. `).join('') +
    'Ett nummer kan bara användas en gång i varje serie och räkenskapsår. ' +
    'Ska filens verifikation in: återför hela den bokförda och försök igen. Saknas en affärshändelse i bokföringen efter det: bokför den på nytt. ' +
    'Är det olika affärshändelser kan filens verifikation i stället få en egen serie i filen.'
}

/** appendConflictRefusal's sentence in English: the same vouchers, the same way out. */
function conflictEnglish(changed: readonly SIEAppendConflict[], emptied: readonly SIEAppendConflict[], otherFiles: ReturnType<typeof byOtherFile>): string {
  const named = (conflicts: readonly SIEAppendConflict[]) => namedRefs(
    conflicts.map(c => c.voucher && c.voucher !== c.sourceId ? `${c.sourceId} (booked as ${c.voucher})` : c.sourceId),
    count => `and ${count} more`)
  const one = emptied.length === 1
  return [
    changed.length ? `${changed.length} of the file's vouchers ${changed.length === 1 ? 'has the same number as a booked voucher' : 'have the same numbers as booked vouchers'} but different content: ` +
      `${named(changed)}. ` +
      'Appending only adds new vouchers and never changes booked ones. If the file is the correct one, replace the fiscal year\'s import instead.' : null,
    ...otherFiles.map(({ filename, taken }) => `${taken.length} of the file's vouchers ` +
      `${taken.length === 1 ? 'has the same number as a voucher' : 'have the same numbers as vouchers'} from another file, ${filename}: ${named(taken)}.`),
    otherFiles.length ? 'A number can be used only once in each series and fiscal year. ' +
      'If the file\'s voucher is to go in, reverse the whole of the booked one and try again. If an event is then missing from the books, book it anew. ' +
      'If they are different events, the file\'s voucher can be given a series of its own in the file instead.' : null,
    emptied.length ? `${one ? 'A booked voucher has' : `${emptied.length} booked vouchers have`} no amounts in the file any more: ${named(emptied)}. ` +
      `If ${one ? 'it is' : 'they are'} cancelled in the old program, reverse ${one ? 'it' : 'them'} in the books too and try again.` : null,
  ].filter(Boolean).join(' ')
}

export function appendConflictRefusal(conflicts: SIEAppendGroupResult['conflicts']): SIEAppendRefusal {
  const changed = conflicts.filter(c => !c.emptied && !c.otherImport)
  return {
    code: 'SIE_IMPORT_APPEND_CONFLICT',
    message: [
      changed.length ? `${changed.length} av filens verifikationer har samma nummer som bokförda verifikationer men annat innehåll: ` +
        `${namedRefs(changed.map(conflictRef))}. ` +
        'En påfyllnad lägger bara till nya verifikationer och ändrar aldrig bokförda. Är filen den rätta: ersätt räkenskapsårets import i stället.' : null,
      takenNumberSentence(conflicts),
      emptiedSentence(conflicts),
    ].filter(Boolean).join(' '),
    messageEn: conflictEnglish(changed, conflicts.filter(c => c.emptied), byOtherFile(conflicts)),
    details: { conflicts: conflicts.slice(0, 200) },
  }
}

export function appendInvalidRefusal(invalid: SIEAppendGroupResult['invalid']): SIEAppendRefusal {
  const unmapped = invalid.filter(v => v.reason === 'unmapped').map(v => v.sourceId)
  const unbalanced = invalid.filter(v => v.reason === 'unbalanced').map(v => v.sourceId)
  return {
    code: 'SIE_IMPORT_APPEND_INVALID_VOUCHERS',
    message: [
      unbalanced.length ? `${unbalanced.length} nya verifikationer balanserar inte på öret: ${namedRefs(unbalanced)}.` : '',
      unmapped.length ? `${unmapped.length} nya verifikationer har konton utan koppling: ${namedRefs(unmapped)}.` : '',
      'En påfyllnad bokför verifikationerna exakt som i det gamla programmet. Rätta dem där eller koppla kontona, och försök igen.',
    ].filter(Boolean).join(' '),
    details: { vouchers: invalid.slice(0, 200) },
  }
}

export function appendNothingNewRefusal(present: number, skippedDuplicates: number): SIEAppendRefusal {
  return {
    code: 'SIE_IMPORT_APPEND_NOTHING_NEW',
    message: skippedDuplicates
      ? `Filen innehåller inga nya verifikationer: ${present} är redan bokförda och ${skippedDuplicates} ser ut som dubbletter av bokförda. Ta med de möjliga dubbletterna om de ska bokföras.`
      : `Filen innehåller inga nya verifikationer: alla ${present} är redan bokförda.`,
    details: { present, possible_duplicates: skippedDuplicates },
  }
}

const namedDifferences = (differences: OpeningBalanceDifference[]) =>
  namedRefs(differences.map(d => `${d.account} (filen ${d.file}, bokfört ${d.books})`))

function openingBalanceRefusal(differences: OpeningBalanceDifference[]): SIEAppendRefusal {
  return {
    code: 'SIE_IMPORT_APPEND_OPENING_BALANCE_DIFFERS',
    message: `Filens ingående balans skiljer sig från räkenskapsårets bokförda på ${differences.length} konton: ${namedDifferences(differences)}. ` +
      'En påfyllnad kan inte ändra ingående balansen. Är filen den rätta: rätta ingående balansen eller ersätt räkenskapsårets import.',
    details: { differences: differences.slice(0, 200) },
  }
}

/** The causes are left out when only the old year's result, not booked yet, differs. */
function openingBalanceWarning(differences: OpeningBalanceDifference[], resultAccount: string): string {
  return `Filens ingående balans skiljer sig från bokföringens på ${differences.length} ${differences.length === 1 ? 'konto' : 'konton'}: ` +
    `${namedDifferences(differences)}. Bokföringens ingående balans stämmer med filens egen utgående balans för föregående år, ` +
    'med det årets resultat inräknat. Påfyllnaden lägger bara till verifikationerna och ändrar inte ingående balansen.' +
    (differences.some(d => d.account !== resultAccount) ? ` ${FILE_OPENING_OFF_CAUSES}` : '')
}

function unbalancedOpeningWarning(lack: number, resultAccount: string): string {
  return `Filens ingående balans: ${Math.abs(lack)} saknas för att den ska gå jämnt ut, och är bokfört på ${resultAccount}. ` +
    'På alla andra konton stämmer den med bokföringens. Påfyllnaden lägger bara till verifikationerna och ändrar inte ingående balansen.'
}

export function lockDateRefusal(lockedThrough: string, first: string): SIEAppendRefusal {
  return {
    code: 'SIE_IMPORT_PERIOD_LOCKED',
    message: `Bokföringen är låst t.o.m. ${lockedThrough}, och filens första nya verifikation skulle bokföras den ${first}. ` +
      'Lås upp under Inställningar > Bokföring (Bokföring låst t.o.m.) och försök igen. Lås bokföringen igen när verifikationerna är tillagda.',
    details: { locked_through: lockedThrough, first_voucher_date: first },
  }
}

/**
 * The refusal of a second ingående balans in a year that has one
 * (findExistingOpeningBalance). A file without #IB can have its opening
 * balance as a verifikat, which the import books as the year's own.
 */
export function secondOpeningBalanceRefusal(
  voucher: Pick<SIEPreparedEntry, 'sourceId' | 'date'>, existing: ExistingOpeningBalance,
): SIEAppendRefusal {
  const { sourceId, date } = voucher
  // The label is in the v1 API's form ("A-5").
  const booked = existing.voucher_label?.replace('-', '')
  return {
    code: OPENING_BALANCE_EXISTS_CODE,
    message: `Filens verifikation ${sourceId} (${date}) är en ingående balans, och räkenskapsåret har redan en bokförd${booked ? ` (verifikation ${booked})` : ''}. ` +
      `Ett räkenskapsår kan bara ha en, så ingenting har importerats. Importera en fil utan verifikation ${sourceId}. ` +
      'Är det filens ingående balans som stämmer, rätta den bokförda först.',
    messageEn: `The file's voucher ${sourceId} (${date}) is an opening balance, and the fiscal year already has one booked${booked ? ` (voucher ${booked})` : ''}. ` +
      `A fiscal year can only have one, so nothing has been imported. Import a file without voucher ${sourceId}. ` +
      'If the file\'s opening balance is the right one, correct the booked one first.',
    details: { sourceVoucher: sourceId, existingEntryId: existing.journal_entry_id },
  }
}

function emptyPlan(refusal: SIEAppendRefusal, fields: Partial<SIEAppendPlan> = {}): SIEAppendPlan {
  return { fiscalPeriodId: null, baseImportId: null, fiscalYear: null,
    counts: { total: 0, present: 0, conflicts: 0, possibleDuplicates: 0, new: 0, toAdd: 0 },
    vouchers: [], vouchersTruncated: false, voucherRows: 0, series: [], yearSeries: [], warnings: [], refusal, ...fields }
}

interface PeriodRow {
  id: string; name: string; period_start: string; period_end: string; is_closed: boolean | null
  locked_at: string | null; closed_externally: boolean | null; closing_entry_id: string | null
}

/** The filter methods the base reading uses, on any query of sie_imports. */
interface AppendBaseFilter {
  eq(column: string, value: string): AppendBaseFilter
  is(column: string, value: null): AppendBaseFilter
}

/** The imports an append can add to: a durable import that completed, never an append itself. */
function whereSIEAppendBase<Query>(query: Query): Query {
  return (query as unknown as AppendBaseFilter)
    .eq('job_kind', 'import').eq('job_state', 'completed').is('base_import_id', null) as unknown as Query
}

/** The year's completed import an append adds to, or null. Never an append itself. */
async function findSIEAppendBase(supabase: SupabaseClient, companyId: string, periodId: string): Promise<string | null> {
  const { data, error } = await whereSIEAppendBase(supabase.from('sie_imports').select('id')
    .eq('company_id', companyId).eq('fiscal_period_id', periodId))
    .order('created_at', { ascending: false }).limit(1).maybeSingle()
  if (error) throw new Error(error.message)
  return (data as { id: string } | null)?.id ?? null
}

/** The company's fiscal year that holds the file's, or null. */
async function periodIdOfFile(supabase: SupabaseClient, companyId: string, parsed: Pick<ParsedSIEFile, 'stats'>): Promise<string | null> {
  const { fiscalYearStart: start, fiscalYearEnd: end } = parsed.stats
  if (!start || !end) return null
  const { data, error } = await supabase.from('fiscal_periods').select('id')
    .eq('company_id', companyId).lte('period_start', start).gte('period_end', end).limit(1).maybeSingle()
  if (error) throw new Error(error.message)
  return (data as { id: string } | null)?.id ?? null
}

interface YearImportRow {
  id: string; company_id: string; file_hash: string; file_storage_path: string
  /** What the job sealed: Class9Movements (absent in an import from before it did), and the net per account its
   * verifikat booked (absent when the file had none). */
  class9: unknown; movements: unknown
}

/**
 * The mappings the year's class 9 is booked by, read from the input its
 * imports sealed: for each account the first of them to book it, the year's
 * own import before its appends. A mapping counts when the import's verifikat
 * use the account and moved its target: one of an account the file only
 * defines booked nothing. An import from before the job sealed its class 9
 * answers from its archived file, since other accounts share 2999, and by its
 * mappings alone when that cannot be read. Empty when the year has none.
 * `wanted` is what a new file uses: past the first import with class 9, only
 * those accounts are looked for.
 */
export async function yearClass9Mappings(
  supabase: SupabaseClient, companyId: string, periodId: string, wanted: Class9Movements = {},
): Promise<AccountMapping[]> {
  const imports = await fetchAllRows<YearImportRow>(({ from, to }) => supabase.from('sie_imports')
    .select('id,company_id,file_hash,file_storage_path,class9:manifest->class9Movements,movements:manifest->preparationTotals->movements')
    .eq('company_id', companyId).eq('fiscal_period_id', periodId).eq('job_kind', 'import').eq('job_state', 'completed')
    .order('created_at').order('id').range(from, to))
  const booked = new Map<string, AccountMapping>()
  const lookedFor = (account: string) => !booked.size || Object.hasOwn(wanted, account) && !booked.has(account)
  for (const job of imports) {
    if (booked.size && !Object.keys(wanted).some(lookedFor)) break
    const sealed = job.class9 as Class9Movements | null
    if (sealed && !Object.keys(sealed).some(lookedFor)) continue
    const { data, error } = await supabase.from('sie_imports').select('mappings:manifest->input->mappings')
      .eq('company_id', companyId).eq('id', job.id).maybeSingle()
    if (error) throw new Error(error.message)
    const moved = new Set((job.movements as Array<[account: string, net: number]> | null)?.map(([account]) => account))
    const placed = ((data as { mappings?: AccountMapping[] | null } | null)?.mappings ?? [])
      .filter(({ sourceAccount, targetAccount }) => isBasInternalAccount(sourceAccount) && moved.has(targetAccount) && lookedFor(sourceAccount))
    if (!placed.length) continue
    const used = sealed ?? await archivedClass9(supabase, job)
    for (const mapping of placed) if (!used || Object.hasOwn(used, mapping.sourceAccount)) booked.set(mapping.sourceAccount, mapping)
  }
  return [...booked.values()]
}

/** What an import's archived file uses of class 9, or null when it cannot be read. */
async function archivedClass9(supabase: SupabaseClient, job: YearImportRow): Promise<Class9Movements | null> {
  try {
    // Loaded here: sie-jobs.ts imports this file.
    return await (await import('./sie-jobs')).readClass9Movements(supabase, job)
  } catch (err) {
    log.warn('archived SIE file unreadable; where the year has class 9 is read from the import\'s mappings alone',
      { companyId: job.company_id, importId: job.id, message: err instanceof Error ? err.message : String(err) })
    return null
  }
}

/** The mappings with class 9 where the year has it, or null when the file (`used`) has no class 9 or the year has none. */
export async function withClass9OfYear(
  supabase: SupabaseClient, companyId: string, periodId: string, used: Class9Movements, mappings: AccountMapping[],
): Promise<AccountMapping[] | null> {
  if (!usesClass9(used)) return null
  const booked = await yearClass9Mappings(supabase, companyId, periodId, used)
  return booked.length ? class9AsTheYear(mappings, booked, used) : null
}

/** The mappings an append checks and seals: the reviewed ones, with class 9 where the imported year has it, as planSIEAppend books them. */
export async function sieAppendMappings(
  supabase: SupabaseClient, companyId: string, parsed: Pick<ParsedSIEFile, 'stats' | 'vouchers'>, mappings: AccountMapping[],
): Promise<AccountMapping[]> {
  const used = class9MovementsOf(parsed)
  const periodId = usesClass9(used) && await periodIdOfFile(supabase, companyId, parsed)
  return periodId && await withClass9OfYear(supabase, companyId, periodId, used, mappings) || mappings
}

export interface SIEAppendYear {
  fiscalPeriodId: string
  name: string
  start: string
  end: string
  baseImportId: string
  /** The year of the file the base imported (its #RAR), which the source system exports by; null when the import did not record it. */
  sourceYear: { start: string; end: string } | null
}

/**
 * The fiscal years a top-up of files from `program` (a file's #PROGRAM, as
 * the import recorded it) can add vouchers to, oldest first: each year whose
 * base (the one findSIEAppendBase picks, the newest) imported a file of that
 * program, and that is neither closed nor locked (closedPeriodRefusal, the
 * plan's own check). A year from another program is left out: the plan
 * matches source numbers within one program only, so it could not tell which
 * vouchers the year has. The company lock date is the plan's to check: it
 * refuses a new voucher dated behind it and says so. Read-only.
 */
export async function appendableSIEYears(supabase: SupabaseClient, companyId: string, program: string): Promise<SIEAppendYear[]> {
  const bases = await fetchAllRows<{ id: string; fiscal_period_id: string | null; program: string | null; source_year: unknown }>(({ from, to }) =>
    whereSIEAppendBase(supabase.from('sie_imports')
      .select('id,fiscal_period_id,program:migration_documentation->>sourceSystem,source_year:migration_documentation->fiscalYear')
      .eq('company_id', companyId))
      .order('created_at', { ascending: false }).order('id').range(from, to))
  const newest = new Map<string, (typeof bases)[number]>()
  for (const base of bases) if (base.fiscal_period_id && !newest.has(base.fiscal_period_id)) newest.set(base.fiscal_period_id, base)
  const fromProgram = [...newest.values()].filter(base => base.program === program)
  if (!fromProgram.length) return []
  const { data, error } = await supabase.from('fiscal_periods')
    .select('id,name,period_start,period_end,is_closed,locked_at,closed_externally,closing_entry_id')
    .eq('company_id', companyId).in('id', fromProgram.map(base => base.fiscal_period_id!))
  if (error) throw new Error(error.message)
  const isoDate = (value: unknown) => typeof value === 'string' && isIsoDateShaped(value) ? value : null
  return ((data ?? []) as PeriodRow[]).filter(period => !closedPeriodRefusal(period))
    .sort((a, b) => a.period_start.localeCompare(b.period_start))
    .map(period => {
      const base = newest.get(period.id)!
      const sourceYear = (base.source_year ?? {}) as { start?: unknown; end?: unknown }
      const sourceStart = isoDate(sourceYear.start)
      const sourceEnd = isoDate(sourceYear.end)
      return { fiscalPeriodId: period.id, name: period.name, start: period.period_start, end: period.period_end,
        baseImportId: base.id, sourceYear: sourceStart && sourceEnd ? { start: sourceStart, end: sourceEnd } : null }
    })
}

/**
 * Whether the year holds an import from before durable import jobs
 * (job_state NULL, migration 20260911140515) that stands in the books
 * (crm#1816). Such an import is what makes the wizard offer only "Lägg till"
 * for a verifikat-only file (checkDuplicatePeriodImport reads the same rows,
 * by the year's dates), but it is no append base: its verifikat carry no
 * batch identity, so sie_append_plan cannot tell which file vouchers it
 * already booked, and start_sie_append_job refuses it.
 */
async function hasLegacyImportInPlace(supabase: SupabaseClient, companyId: string, period: PeriodRow): Promise<boolean> {
  const { data, error } = await whereSieImportInPlace(supabase.from('sie_imports').select('id')
    .eq('company_id', companyId)).is('job_state', null).is('base_import_id', null)
    .lte('fiscal_year_start', period.period_end).gte('fiscal_year_end', period.period_start).limit(1)
  if (error) throw new Error(error.message)
  return ((data as unknown[] | null) ?? []).length > 0
}

/**
 * The preview and submit-time verdict for appending `parsed` to the year it
 * belongs to. Read-only. `parsed` must carry its fiscal year (resolveSIEFiscalYear).
 */
export async function planSIEAppend(
  supabase: SupabaseClient,
  companyId: string,
  parsed: ParsedSIEFile,
  reviewedMappings: AccountMapping[],
  options: SIEAppendOptions = {},
): Promise<SIEAppendPlan> {
  const start = parsed.stats.fiscalYearStart
  const end = parsed.stats.fiscalYearEnd
  const noBase = (message: string): SIEAppendPlan => emptyPlan({ code: 'SIE_IMPORT_APPEND_NO_BASE', message, details: {} })
  if (!start || !end) return noBase('SIE-filen saknar räkenskapsår.')
  const { data: periodData, error: periodError } = await supabase.from('fiscal_periods')
    .select('id,name,period_start,period_end,is_closed,locked_at,closed_externally,closing_entry_id')
    .eq('company_id', companyId).lte('period_start', start).gte('period_end', end).limit(1).maybeSingle()
  if (periodError) throw new Error(periodError.message)
  const period = periodData as PeriodRow | null
  if (!period) return noBase(`Det finns inget räkenskapsår för ${start} till ${end} att lägga till verifikationer i. Importera filen som en vanlig import.`)
  const fiscalYear = { start: period.period_start, end: period.period_end }
  const baseImportId = await findSIEAppendBase(supabase, companyId, period.id)
  if (!baseImportId) {
    // "Importera filen som en vanlig import" is no way out here: the year is
    // imported, and the wizard offers a verifikat-only file nothing else.
    if (await hasLegacyImportInPlace(supabase, companyId, period)) {
      return emptyPlan({ code: 'SIE_IMPORT_APPEND_NO_BASE', details: { fiscal_period_id: period.id, reason: 'legacy_import' },
        message: `Räkenskapsåret ${period.name} importerades med en äldre import, som inte kan fyllas på med verifikationer från en fil. ` +
          'Bokför filens verifikationer manuellt under Bokföring > Ny verifikation, eller kontakta supporten så hjälper vi dig.' },
      { fiscalPeriodId: period.id, fiscalYear })
    }
    return emptyPlan({ code: 'SIE_IMPORT_APPEND_NO_BASE', details: { fiscal_period_id: period.id },
      message: `Räkenskapsåret ${period.name} har ingen färdig SIE-import att lägga till verifikationer i. Importera filen som en vanlig import.` },
    { fiscalPeriodId: period.id, fiscalYear })
  }
  const located = { fiscalPeriodId: period.id, baseImportId, fiscalYear }
  const closed = closedPeriodRefusal(period)
  if (closed) return emptyPlan({ code: 'SIE_IMPORT_PERIOD_LOCKED', message: closed, details: { fiscal_period_id: period.id } }, located)

  const asTheYear = await withClass9OfYear(supabase, companyId, period.id, class9MovementsOf(parsed), reviewedMappings)
  const mappings = asTheYear ?? reviewedMappings
  // The first class 9 of the year, without the #IB an append does not book.
  const firstClass9 = asTheYear ? null : class9YearOf(parsed)
  const class9 = firstClass9 && class9RefusalOf(mappings, [{ ...firstClass9, opening: [] }])
  if (class9) {
    return emptyPlan({ code: 'SIE_IMPORT_UNSUPPORTED_ACCOUNT_CLASS', message: class9KeepRefusalSentence(class9.targets, class9.refusal),
      details: { account_numbers: class9.targets, class_9: class9.refusal } }, located)
  }
  const accountMap = mappingsToMap(mappings)
  const chart = await fetchAllRows<{ id: string; account_number: string }>(({ from, to }) => supabase.from('chart_of_accounts')
    .select('id,account_number').eq('company_id', companyId).order('account_number').range(from, to))
  const accountIds = new Map(chart.map(row => [row.account_number, row.id]))
  // A voucher without a series is booked in voucherSeries, B without one,
  // the job's own fallback (crm#1751); the series map moves it.
  const opening = getEffectiveOpeningBalances(parsed).balances
  const prepare = (vouchers: SIEVoucher[], startOrdinal: number) => prepareSIEVouchers({ ...parsed, vouchers }, accountMap,
    options.voucherSeries ?? 'B', PREVIEW_IMPORT_ID, { startOrdinal, hasCurrentYearIb: opening.length > 0, accountIds })
  const prepared = prepare(parsed.vouchers, 0)
  const voucherAt = (ordinal: number) => parsed.vouchers[ordinal]
  const program = parsed.header.program ?? null
  // Rows dated in another month than their voucher: what this append does with
  // them, and whether the year may hold such a voucher as several verifikat.
  const rowMonths = voucherMonthsOf(parsed) ? await yearRowMonths(supabase, companyId, period.id, program) : null
  const byMonth = rowMonths !== null && (options.splitVouchersByMonth ?? rowMonths.answer ?? false)
  const parts = rowMonths && (byMonth || rowMonths.booked) ? prepareSIEAppendParts(parsed, prepared.preparedEntries,
    { mapped: accountMap, startOrdinal: 0, partOrdinal: parsed.vouchers.length }, (vouchers, start) => prepare(vouchers, start).preparedEntries).parts : undefined
  const partsToBook = byMonth ? parts : undefined
  const verdicts = await readSIEAppendVerdicts(supabase, companyId, period.id, program, prepared.preparedEntries,
    async () => numberedVouchersOf(parsed.vouchers), parts)
  const selection = selectSIEAppendEntries(prepared.preparedEntries, verdicts, voucherAt, accountMap, options, partsToBook)
  selection.conflicts.push(...await changedLeftOutVouchers(supabase, companyId, period.id, program, prepared.skippedDetails))
  const invalid = [...invalidSkippedVouchers(prepared.skippedDetails), ...selection.invalid]

  const resultAccount = resultClosingAccounts(await resolveCompanyEntityType(supabase, companyId)).closing
  const toAdd = new Set(selection.entries.map(entry => entry.sourceOrdinal))
  const vouchers: SIEAppendVoucher[] = []
  const bySeries = new Map<string, number>()
  for (const voucher of prepared.preparedEntries) {
    const verdict = verdicts.get(voucher.sourceOrdinal)!
    if (verdict.verdict === 'present') continue
    const added = toAdd.has(voucher.sourceOrdinal)
    const verifikat = added && partsToBook?.get(voucher.sourceOrdinal) || [voucher]
    if (added) bySeries.set(voucher.series, (bySeries.get(voucher.series) ?? 0) + verifikat.length)
    for (const entry of verifikat) vouchers.push({
      sourceOrdinal: entry.sourceOrdinal, sourceId: voucher.sourceId, date: entry.date, description: entry.description,
      amount: roundOre(entry.lines.reduce((sum, line) => sum + line.debit_amount, 0)), verdict: verdict.verdict,
      series: options.seriesMap?.[entry.series] ?? entry.series, matchedVoucher: verdict.voucher,
      yearEnd: entry.lines.some(line => isYearEndAccount(line.account_number, resultAccount)),
      ...(options.includeLines ? { lines: entry.lines } : {}),
    })
  }
  const counts = {
    total: parsed.vouchers.length,
    present: selection.present,
    conflicts: selection.conflicts.length,
    possibleDuplicates: selection.possibleDuplicatesSkipped + selection.possibleDuplicatesIncluded,
    new: [...verdicts.values()].filter(({ verdict }) => verdict === 'new').length,
    toAdd: selection.entries.length,
  }
  const addedMonths = rowMonths && voucherMonthsOf(parsed, { among: toAdd })

  const existingSeries = new Set((await fetchAllRows<{ voucher_series: string }>(({ from, to }) => supabase
    .from('voucher_sequences').select('voucher_series').eq('company_id', companyId).eq('fiscal_period_id', period.id)
    .order('voucher_series').range(from, to))).map(row => row.voucher_series))
  const series = [...bySeries].sort(([a], [b]) => a.localeCompare(b, 'sv'))
    .map(([source, count]) => ({ source, target: options.seriesMap?.[source] ?? source, exists: existingSeries.has(source), vouchers: count }))

  const plan: SIEAppendPlan = { ...located, counts, mappings, vouchers: vouchers.slice(0, LIST_LIMIT),
    vouchersTruncated: vouchers.length > LIST_LIMIT, voucherRows: vouchers.length, series,
    ...(addedMonths ? { voucherMonths: { ...addedMonths, byMonth } } : {}),
    yearSeries: [...existingSeries].sort((a, b) => a.localeCompare(b, 'sv')), warnings: [
      ...class9Warning(mappings, reviewedMappings),
      ...leftOutWithoutTargetWarnings(prepared.skippedDetails.filter(s => s.reason === 'unmapped' && s.leftOut).map(s => s.voucherId)),
      ...partlyBookedWarning(countPartlyBooked(selection.partlyBooked)),
    ], refusal: null }

  const outsideYear = appendOutsideYearRefusal(selection, voucherAt, parsed, byMonth)
  if (outsideYear) return { ...plan, refusal: outsideYear }
  if (selection.conflicts.length) return { ...plan, refusal: appendConflictRefusal(selection.conflicts) }
  // Before the #IB: what adds nothing cannot add on top of a wrong opening
  // balance, and a source system that has created the next year ahead of time
  // exports it without vouchers, on the balance of that day.
  if (!selection.entries.length && !invalid.length) {
    return { ...plan, refusal: appendNothingNewRefusal(selection.present, selection.possibleDuplicatesSkipped) }
  }
  if (opening.length) {
    const differences = await appendOpeningBalanceDifferences(supabase, companyId,
      { periodId: period.id, start: period.period_start }, parsed, mappings)
    if (differences.length) {
      const matchesPreviousYear = booksMatchFilePreviousYearWithResult(differences,
        { opening, closing: parsed.closingBalances }, mappings, resultAccount)
      const lack = matchesPreviousYear ? null : openingBalanceLackBooked(differences, opening, mappings, resultAccount)
      if (!matchesPreviousYear && lack === null) return { ...plan, refusal: openingBalanceRefusal(differences) }
      plan.warnings.push(lack === null ? openingBalanceWarning(differences, resultAccount) : unbalancedOpeningWarning(lack, resultAccount))
    }
  }
  // An opening balance that is a verifikat in the file (prepareSIEVouchers), beside the year's own.
  const openingVoucher = selection.entries.find(entry => entry.sourceType === 'opening_balance')
  const bookedOpening = openingVoucher && await findExistingOpeningBalance(supabase, companyId, period.id)
  if (openingVoucher && bookedOpening?.journal_entry_id) {
    return { ...plan, refusal: secondOpeningBalanceRefusal(openingVoucher, bookedOpening) }
  }
  if (invalid.length) return { ...plan, refusal: appendInvalidRefusal(invalid) }

  // The company lock date, read as the triggers read it. The year itself was
  // checked above with the import's own sentence.
  const dates = selection.entries.map(entry => entry.date).sort()
  const lock = await resolvePeriodLockForDate(supabase, companyId, dates[0])
  if (lock.status.lookup_failed) throw new Error('SIE append plan: the company lock date could not be read')
  if (lock.layer === 'company_lock_date') return { ...plan, refusal: lockDateRefusal(lock.status.lock_date ?? dates[0], dates[0]) }

  const class9Left = await class9LeftNotice(supabase, companyId, period.id,
    selection.entries.flatMap(entry => entry.lines.map(line => [line.account_number, line.debit_amount - line.credit_amount] as const)))
  plan.warnings.push(...(class9Left ? [class9Left] : []),
    ...await appendWarnings(supabase, companyId, period, dates, vouchers.filter(v => toAdd.has(v.sourceOrdinal))))
  return plan
}

/** The one thing an append books otherwise than the reviewed mapping says. */
function class9Warning(mappings: AccountMapping[], reviewed: AccountMapping[]): string[] {
  if (mappings === reviewed) return []
  const moved = mappings.filter((mapping, index) => mapping.targetAccount !== reviewed[index].targetAccount)
  const targets = [...new Set(moved.map(mapping => mapping.targetAccount))].sort()
  const where = targets.every(isBasInternalAccount) ? 'konton i klass 9'
    : `klass 9 på ${targets.map(target => target === OBS_ACCOUNT ? `${target} OBS-konto` : target).join(', ')}`
  return [`Räkenskapsåret är bokfört med ${where}, så de nya verifikationerna bokförs också där.`]
}

/** What the year holds on class 9 once an append's lines (net per account) are booked, when any of them is on class 9. */
export async function class9LeftNotice(
  supabase: SupabaseClient, companyId: string, periodId: string, added: Iterable<readonly [account: string, amount: number]>,
): Promise<string | null> {
  const amounts = [...added].filter(([account]) => isBasInternalAccount(account)).map(([, amount]) => amount)
  if (!amounts.length) return null
  const { rows } = await generateTrialBalance(supabase, companyId, periodId, { closingEntry: 'include' })
  return class9OffZeroNotice(sumOre([internalAccountingNet(rows, row => row.closing_debit - row.closing_credit), ...amounts]))
}

async function appendWarnings(
  supabase: SupabaseClient,
  companyId: string,
  period: PeriodRow,
  dates: string[],
  added: SIEAppendVoucher[],
): Promise<string[]> {
  const warnings: string[] = []
  const filedByDate = await filedVatPeriodsOfDates(supabase, companyId, dates)
  for (const filing of distinctFiledVatPeriods(filedByDate)) {
    const inside = dates.filter(date => filedByDate.get(date)?.tax_period === filing.tax_period).length
    warnings.push(`Momsdeklarationen för ${filing.tax_period} är redan inlämnad, och ${inside} av de nya verifikationerna ` +
      'hamnar i den perioden. Kontrollera om deklarationen behöver rättas.')
  }
  const yearEnd = added.filter(v => v.yearEnd)
  if (yearEnd.length) {
    const { data: next, error } = await supabase.from('fiscal_periods').select('id,name,opening_balance_entry_id')
      .eq('company_id', companyId).gt('period_start', period.period_end).order('period_start', { ascending: true })
      .limit(1).maybeSingle()
    if (error) throw new Error(error.message)
    const nextYear = next as { name: string; opening_balance_entry_id: string | null } | null
    if (nextYear?.opening_balance_entry_id) {
      warnings.push(`${yearEnd.length} av de nya verifikationerna är bokslutsverifikationer (${namedRefs([...new Set(yearEnd.map(v => v.sourceId))])}). ` +
        `Räkenskapsåret ${nextYear.name} har redan en bokförd ingående balans, som inte längre stämmer med årets utgående ` +
        `balans när de är tillagda. Rätta den ingående balansen för ${nextYear.name} efteråt (med följdändring till senare år).`)
    }
  }
  return warnings
}

