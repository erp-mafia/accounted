import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { roundOre, sumOre } from '@/lib/money'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { distinctFiledVatPeriods, filedVatPeriodsOfDates } from '@/lib/vat/filed-period-for-date'
import { resolveCompanyEntityType, resultClosingAccounts } from '@/lib/company/entity-type'
import { isYearEndAccount } from '@/lib/bookkeeping/bas-data/result-accounts'
import { resolvePeriodLockForDate } from '@/lib/core/bookkeeping/period-status'
import { whereSieImportInPlace } from '@/lib/bookkeeping/sie-import-in-place'
import { internalAccountingNet } from '@/lib/reports/internal-accounting'
import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { isIsoDateShaped } from '@/lib/invariants'
import { isBasInternalAccount, OBS_ACCOUNT } from '@/lib/bookkeeping/result-account-ranges'
import { mappingsToMap } from './account-mapper'
import { class9AsTheYear, class9KeepRefusalSentence, class9MovementsOf, class9OffZeroNotice, class9RefusalOf, class9YearOf,
  usesClass9, type Class9Movements } from './sie-class9'
import { closedPeriodRefusal, prepareSIEVouchers } from './sie-import'
import { getEffectiveOpeningBalances } from './sie-parser'
import { appendOpeningBalanceDifferences, booksMatchFilePreviousYearWithResult, FILE_OPENING_OFF_CAUSES } from './sie-continuity'
import type { SIEPreparedEntry, SIEPreparedLine } from './sie-job-contract'
import type { AccountMapping, OpeningBalanceDifference, ParsedSIEFile, SIEVoucher } from './types'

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
 *                       cannot change history; replacing the year can)
 *   possible_duplicate  no such source number, but a posted entry on the
 *                       same date with the same lines: skipped unless the
 *                       user includes it
 *   new                 added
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
 * booksMatchFilePreviousYearWithResult; never asked when the file holds
 * nothing new), a new voucher that does not balance to the öre (no 1 kr öresutjämning,
 * a top-up must match its source) or uses an unmapped account, and a new
 * voucher dated in a closed or locked year or behind the company lock date.
 * #UB and #RES are never booked. Other warnings: a filed VAT period gets new
 * vouchers; year-end vouchers (88xx, 89xx, the form's result account) land
 * while the next year already has a posted IB.
 *
 * The plan runs on the same rule in the preview (the wizard's append-plan
 * route, the MCP preflight and staging), at submit (submitSIEJob refuses
 * before anything is archived or queued) and in the job's preparation per
 * voucher group, which decides what is written: the books can change between
 * preview and job, and the job's plan is the one that holds.
 */

export type SIEAppendVerdict = 'present' | 'conflict' | 'possible_duplicate' | 'new'

export interface SIEAppendVerdictRow {
  sourceOrdinal: number
  verdict: SIEAppendVerdict
  entryId: string | null
  /** The booked verifikat the voucher matched, e.g. "A12". */
  voucher: string | null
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
  /** Finished Swedish sentence naming what is in the way. */
  message: string
  details: Record<string, unknown>
}

export interface SIEAppendPlan {
  fiscalPeriodId: string | null
  baseImportId: string | null
  fiscalYear: { start: string; end: string } | null
  counts: { total: number; present: number; conflicts: number; possibleDuplicates: number; new: number; toAdd: number }
  /** What the vouchers are booked by, for the submit to seal: the reviewed mappings, with class 9 where the year has it.
   * Absent in a plan refused before that. */
  mappings?: AccountMapping[]
  /** Every voucher that is not already booked, in file order (at most LIST_LIMIT). */
  vouchers: SIEAppendVoucher[]
  vouchersTruncated: boolean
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
export function namedRefs(refs: string[]): string {
  const shown = refs.slice(0, NAMED_LIMIT).join(', ')
  return refs.length > NAMED_LIMIT ? `${shown} och ${refs.length - NAMED_LIMIT} till` : shown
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

/**
 * The verdicts for prepared entries, read from the books in bounded requests.
 * `program` is the file's #PROGRAM: a source number is matched only within
 * batches of the same program.
 */
export async function readSIEAppendVerdicts(
  supabase: SupabaseClient,
  companyId: string,
  periodId: string,
  program: string | null,
  entries: SIEPreparedEntry[],
): Promise<Map<number, SIEAppendVerdictRow>> {
  const verdicts = new Map<number, SIEAppendVerdictRow>()
  let batch: SIEPreparedEntry[] = []
  let bytes = 2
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
  for (const entry of entries) {
    const size = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 1
    if (batch.length && (bytes + size > PLAN_REQUEST_BYTES || batch.length >= PLAN_REQUEST_ENTRIES)) await flush()
    batch.push(entry)
    bytes += size
  }
  await flush()
  return verdicts
}

export interface SIEAppendGroupResult {
  /** The entries to write, the series map applied. */
  entries: SIEPreparedEntry[]
  present: number
  possibleDuplicatesSkipped: number
  possibleDuplicatesIncluded: number
  conflicts: Array<{ sourceId: string; voucher: string | null }>
  invalid: Array<{ sourceId: string; reason: 'unbalanced' | 'unmapped' }>
}

/**
 * What one group of prepared entries contributes to an append: the verdicts
 * applied, the strict balance checked on what would be written, the series
 * map applied. Pure; the job throws on conflicts or invalid vouchers.
 */
export function selectSIEAppendEntries(
  entries: SIEPreparedEntry[],
  verdicts: ReadonlyMap<number, SIEAppendVerdictRow>,
  voucherAt: (sourceOrdinal: number) => Pick<SIEVoucher, 'lines'> | undefined,
  accountMap: ReadonlyMap<string, string>,
  options: Pick<SIEAppendOptions, 'includePossibleDuplicates' | 'seriesMap'>,
): SIEAppendGroupResult {
  const result: SIEAppendGroupResult = { entries: [], present: 0, possibleDuplicatesSkipped: 0,
    possibleDuplicatesIncluded: 0, conflicts: [], invalid: [] }
  for (const entry of entries) {
    const verdict = verdicts.get(entry.sourceOrdinal)
    if (!verdict) throw new Error(`SIE append plan has no verdict for ${entry.sourceId}`)
    if (verdict.verdict === 'present') { result.present++; continue }
    if (verdict.verdict === 'conflict') { result.conflicts.push({ sourceId: entry.sourceId, voucher: verdict.voucher }); continue }
    if (verdict.verdict === 'possible_duplicate') {
      if (!options.includePossibleDuplicates) { result.possibleDuplicatesSkipped++; continue }
      result.possibleDuplicatesIncluded++
    }
    const voucher = voucherAt(entry.sourceOrdinal)
    if (!voucher || appendVoucherImbalance(voucher, accountMap) !== 0) {
      result.invalid.push({ sourceId: entry.sourceId, reason: 'unbalanced' })
      continue
    }
    // An append holds no numbers for skipped vouchers (crm#1599): its numbers
    // continue the year's series, and a skipped voucher may be one the books
    // already hold (cancelled in the source after it was imported), which
    // only the books could tell. A hold here could document a booked voucher
    // as never booked.
    const { numberGap: _held, ...appended } = entry
    const target = options.seriesMap?.[entry.series]
    result.entries.push(target && target !== entry.series ? { ...appended, series: target } : appended)
  }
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
 * the source to move none. Asked for without lines, so one that is booked never reads as the same.
 */
export async function changedLeftOutVouchers(
  supabase: SupabaseClient, companyId: string, periodId: string, program: string | null,
  skipped: ReturnType<typeof prepareSIEVouchers>['skippedDetails'],
): Promise<SIEAppendGroupResult['conflicts']> {
  const asked = skipped.flatMap((s): SIEPreparedEntry[] => s.leftOut
    ? [{ ...s.leftOut, sourceId: s.voucherId, date: s.date, description: s.description, sourceType: 'import', sieImportId: PREVIEW_IMPORT_ID, lines: [] }] : [])
  const verdicts = await readSIEAppendVerdicts(supabase, companyId, periodId, program, asked)
  return asked.flatMap(({ sourceOrdinal, sourceId }) => {
    const row = verdicts.get(sourceOrdinal)
    if (!row) throw new Error(`SIE append plan has no verdict for ${sourceId}`)
    return row.verdict === 'new' ? [] : [{ sourceId, voucher: row.voucher }]
  })
}

/** What a preview says of the vouchers left out because an account on them has no target; none of them moves a balance. */
export function leftOutWithoutTargetWarnings(refs: string[]): string[] {
  if (!refs.length) return []
  return [refs.length === 1
    ? `Verifikation ${refs[0]} bokförs inte: den är på ett konto utan målkonto och ändrar inget saldo.`
    : `${refs.length} verifikationer bokförs inte: ${namedRefs(refs)}. De är på konton utan målkonto och ändrar inga saldon.`]
}

export function appendConflictRefusal(conflicts: SIEAppendGroupResult['conflicts']): SIEAppendRefusal {
  return {
    code: 'SIE_IMPORT_APPEND_CONFLICT',
    message: `${conflicts.length} av filens verifikationer har samma nummer som bokförda verifikationer men annat innehåll: ` +
      `${namedRefs(conflicts.map(c => c.voucher && c.voucher !== c.sourceId ? `${c.sourceId} (bokförd som ${c.voucher})` : c.sourceId))}. ` +
      'En påfyllnad lägger bara till nya verifikationer och ändrar aldrig bokförda. Är filen den rätta: ersätt räkenskapsårets import i stället.',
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

export function lockDateRefusal(lockedThrough: string, first: string): SIEAppendRefusal {
  return {
    code: 'SIE_IMPORT_PERIOD_LOCKED',
    message: `Bokföringen är låst t.o.m. ${lockedThrough}, och filens första nya verifikation är daterad ${first}. ` +
      'Lås upp under Inställningar > Bokföring (Bokföring låst t.o.m.) och försök igen. Lås bokföringen igen när verifikationerna är tillagda.',
    details: { locked_through: lockedThrough, first_voucher_date: first },
  }
}

function emptyPlan(refusal: SIEAppendRefusal, fields: Partial<SIEAppendPlan> = {}): SIEAppendPlan {
  return { fiscalPeriodId: null, baseImportId: null, fiscalYear: null,
    counts: { total: 0, present: 0, conflicts: 0, possibleDuplicates: 0, new: 0, toAdd: 0 },
    vouchers: [], vouchersTruncated: false, series: [], yearSeries: [], warnings: [], refusal, ...fields }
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
  const { fiscalYearStart: start, fiscalYearEnd: end } = parsed.stats
  const used = class9MovementsOf(parsed)
  if (!start || !end || !usesClass9(used)) return mappings
  const { data, error } = await supabase.from('fiscal_periods').select('id')
    .eq('company_id', companyId).lte('period_start', start).gte('period_end', end).limit(1).maybeSingle()
  if (error) throw new Error(error.message)
  const periodId = (data as { id: string } | null)?.id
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
 * matches source numbers within one program only, so every voucher of it
 * would read as new. The company lock date is the plan's to check: it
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
  const prepared = prepareSIEVouchers(parsed, accountMap, options.voucherSeries ?? 'B', PREVIEW_IMPORT_ID,
    { startOrdinal: 0, accountIds })
  const verdicts = await readSIEAppendVerdicts(supabase, companyId, period.id, parsed.header.program ?? null,
    prepared.preparedEntries)
  const selection = selectSIEAppendEntries(prepared.preparedEntries, verdicts, ordinal => parsed.vouchers[ordinal],
    accountMap, options)
  selection.conflicts.push(...await changedLeftOutVouchers(supabase, companyId, period.id, parsed.header.program ?? null, prepared.skippedDetails))
  const invalid = [...invalidSkippedVouchers(prepared.skippedDetails), ...selection.invalid]

  const resultAccount = resultClosingAccounts(await resolveCompanyEntityType(supabase, companyId)).closing
  const toAdd = new Set(selection.entries.map(entry => entry.sourceOrdinal))
  const vouchers: SIEAppendVoucher[] = []
  for (const entry of prepared.preparedEntries) {
    const verdict = verdicts.get(entry.sourceOrdinal)!
    if (verdict.verdict === 'present') continue
    vouchers.push({
      sourceOrdinal: entry.sourceOrdinal, sourceId: entry.sourceId, date: entry.date, description: entry.description,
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
    new: vouchers.filter(v => v.verdict === 'new').length,
    toAdd: selection.entries.length,
  }

  const existingSeries = new Set((await fetchAllRows<{ voucher_series: string }>(({ from, to }) => supabase
    .from('voucher_sequences').select('voucher_series').eq('company_id', companyId).eq('fiscal_period_id', period.id)
    .order('voucher_series').range(from, to))).map(row => row.voucher_series))
  const bySeries = new Map<string, number>()
  for (const entry of prepared.preparedEntries) if (toAdd.has(entry.sourceOrdinal)) bySeries.set(entry.series, (bySeries.get(entry.series) ?? 0) + 1)
  const series = [...bySeries].sort(([a], [b]) => a.localeCompare(b, 'sv'))
    .map(([source, count]) => ({ source, target: options.seriesMap?.[source] ?? source, exists: existingSeries.has(source), vouchers: count }))

  const plan: SIEAppendPlan = { ...located, counts, mappings, vouchers: vouchers.slice(0, LIST_LIMIT),
    vouchersTruncated: vouchers.length > LIST_LIMIT, series,
    yearSeries: [...existingSeries].sort((a, b) => a.localeCompare(b, 'sv')), warnings: [
      ...class9Warning(mappings, reviewedMappings),
      ...leftOutWithoutTargetWarnings(prepared.skippedDetails.filter(s => s.leftOut).map(s => s.voucherId)),
    ], refusal: null }

  if (selection.conflicts.length) return { ...plan, refusal: appendConflictRefusal(selection.conflicts) }
  // Before the #IB: what adds nothing cannot add on top of a wrong opening
  // balance, and a source system that has created the next year ahead of time
  // exports it without vouchers, on the balance of that day.
  if (!selection.entries.length && !invalid.length) {
    return { ...plan, refusal: appendNothingNewRefusal(selection.present, selection.possibleDuplicatesSkipped) }
  }
  const opening = getEffectiveOpeningBalances(parsed).balances
  if (opening.length) {
    const differences = await appendOpeningBalanceDifferences(supabase, companyId,
      { periodId: period.id, start: period.period_start }, parsed, mappings)
    if (differences.length) {
      if (!booksMatchFilePreviousYearWithResult(differences, { opening, closing: parsed.closingBalances }, mappings, resultAccount)) {
        return { ...plan, refusal: openingBalanceRefusal(differences) }
      }
      plan.warnings.push(openingBalanceWarning(differences, resultAccount))
    }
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
      warnings.push(`${yearEnd.length} av de nya verifikationerna är bokslutsverifikationer (${namedRefs(yearEnd.map(v => v.sourceId))}). ` +
        `Räkenskapsåret ${nextYear.name} har redan en bokförd ingående balans, som inte längre stämmer med årets utgående ` +
        `balans när de är tillagda. Rätta den ingående balansen för ${nextYear.name} efteråt (med följdändring till senare år).`)
    }
  }
  return warnings
}

