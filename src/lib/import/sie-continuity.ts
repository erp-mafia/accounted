import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { formatCurrency } from '@/lib/utils'
import { ORE_TOLERANCE, equalOre, isZeroOre, roundOre, sumOre } from '@/lib/money'
import { fetchEntriesWithAccountLines, fetchEntryLines, type EntryLinesQuery } from '@/lib/bookkeeping/entry-lines'
import { whereSieImportInPlace } from '@/lib/bookkeeping/sie-import-in-place'
import { resolveCompanyEntityType } from '@/lib/company/entity-type'
import { resolvePeriodLockForDate } from '@/lib/core/bookkeeping/period-status'
import { isYearStillWorkedOn } from '@/lib/core/bookkeeping/year-still-worked-on'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { getOpeningBalances } from '@/lib/reports/opening-balances'
import { findFiscalYearGaps, type PeriodLike } from '@/lib/bookkeeping/fiscal-year-gaps'
import { isBASEquityGroupAccount } from '@/lib/bookkeeping/bas-data/class-2-equity-liabilities'
import { mappingsToMap } from './account-mapper'
import { findUnlinkedOpeningBalance } from './opening-balance/unlinked'
import { findSIEAmountsWithoutTarget } from './sie-amounts-without-target'
import { getEffectiveOpeningBalances, isBalanceSheetAccount } from './sie-parser'
import { makeNotice, type ImportNotice } from './notices'
import { openingDifferenceBooking, openingDifferenceReason, type OpeningDifferenceOvertaken, type OpeningDifferenceVerdict } from './sie-opening-difference'
import { resultTransferAccounts } from './sie-result-transfer-shape'
import type {
  AccountMapping,
  BookedOpeningBalance,
  ImportResultDetails,
  OpeningBalanceContinuity,
  OpeningBalanceDifference,
  ParsedSIEFile,
  SourceOpeningBalanceEdit,
} from './types'

const log = createLogger('sie-continuity')

/**
 * IB/UB continuity between a SIE file and the books (crm#1099).
 *
 * A year imported on top of earlier bookkeeping does not book the file's
 * #IB: it opens on the balance the books carry forward (balanskontinuitet,
 * ÅRL 2:4 p.7), which is correct. When the source system edited an opening
 * balance by hand, a year is missing, or an earlier export differs, the two
 * disagree, and the user must see by how much before importing, not find out
 * from a balance that differs from the old system. The SIE skill's rule for
 * an IB/UB mismatch: a warning with exact amounts, never a silent proceed and
 * never an automatic adjustment in the opening period. The user can choose to
 * have the difference booked as a verifikat (sie-opening-difference.ts).
 */

const sek = (amount: number) => formatCurrency(amount, 'SEK', { minimumFractionDigits: 2 })

/**
 * Whether an import of the year will skip the file's #IB: the test
 * start_sie_import_job seals into the job manifest as prior_activity
 * (supabase/migrations/20260911141611_sie_job_trust_boundaries.sql:95-99).
 * Any posted entry that is not an IB or a storno, dated on or before the
 * year's last day: earlier years, and also the year's own entries (a bank
 * already synced into it). `replacesImportId` mirrors p_supersedes_import_id:
 * a replacement does not count the import it replaces.
 */
async function willCarryForward(
  supabase: SupabaseClient,
  companyId: string,
  periodEnd: string,
  replacesImportId: string | null,
): Promise<boolean> {
  return hasBookkeeping(supabase, companyId, { to: periodEnd }, replacesImportId)
}

/** Whether any posted entry that is not an IB or a storno is dated in the period. */
async function hasBookkeeping(
  supabase: SupabaseClient,
  companyId: string,
  period: { from?: string; to: string },
  replacesImportId: string | null = null,
): Promise<boolean> {
  let query = supabase
    .from('journal_entries')
    .select('id')
    .eq('company_id', companyId)
    .eq('status', 'posted')
    .not('source_type', 'in', '(opening_balance,storno)')
    .lte('entry_date', period.to)
  if (period.from) query = query.gte('entry_date', period.from)
  if (replacesImportId) query = query.or(`import_batch_id.is.null,import_batch_id.neq.${replacesImportId}`)
  const { data, error } = await query.limit(1)
  if (error) throw new Error(error.message)
  return (data?.length ?? 0) > 0
}

/** The file's IB rows as a job manifest stores them (effectiveOpeningBalances), malformed rows dropped. */
export function storedOpeningBalances(stored: unknown): Array<{ account: string; amount: number; yearIndex?: number }> {
  const rows = (Array.isArray(stored) ? stored : []) as Array<{ account?: unknown; amount?: unknown; yearIndex?: unknown }>
  return rows.flatMap((row) => {
    const amount = Number(row.amount)
    if (typeof row.account !== 'string' || !Number.isFinite(amount)) return []
    return [{ account: row.account, amount, yearIndex: typeof row.yearIndex === 'number' ? row.yearIndex : undefined }]
  })
}

/**
 * The file's #IB per company account: source rows mapped through the
 * import's mappings, several source accounts on one target summed, an
 * unmapped account skipped.
 */
export function fileOpeningBalanceByAccount(
  balances: readonly { account: string; amount: number; yearIndex?: number }[],
  mappings: AccountMapping[],
): Map<string, number> {
  const accountMap = mappingsToMap(mappings)
  const byAccount = new Map<string, number>()
  for (const balance of balances) {
    if (balance.yearIndex !== undefined && balance.yearIndex !== 0) continue
    const target = accountMap.get(balance.account)
    if (!target || !Number.isFinite(balance.amount)) continue
    byAccount.set(target, roundOre((byAccount.get(target) ?? 0) + balance.amount))
  }
  return byAccount
}

/**
 * The file's own previous-year closing balance (#UB -1) per company account,
 * mapped and summed as fileOpeningBalanceByAccount maps the #IB; an account
 * the file leaves out closes at zero (SIE spec 5.17). Null when the file
 * states no #UB -1, or only zeros (a first year written out with empty rows):
 * books without earlier years would match it on every account.
 */
export function filePreviousClosingByAccount(
  closingBalances: readonly { account: string; amount: number; yearIndex: number }[],
  mappings: AccountMapping[],
): Map<string, number> | null {
  const previous = closingBalances.filter((balance) => balance.yearIndex === -1)
  if (previous.every((balance) => !(Math.abs(balance.amount) >= ORE_TOLERANCE))) return null
  return fileOpeningBalanceByAccount(previous.map((balance) => ({ ...balance, yearIndex: 0 })), mappings)
}

/** A file's effective #IB rows and its #UB rows. */
interface OpeningAndClosing {
  opening: readonly { account: string; amount: number; yearIndex?: number }[]
  closing: readonly { account: string; amount: number; yearIndex: number }[]
}

/**
 * Which side of an opening-balance difference is off (crm#1099). True when
 * the books differ from the file's #IB and open on the file's own #UB -1 on
 * every balance-sheet account: the books agree with the source system's
 * previous year, and it is the file's #IB that departs from that year. Two
 * causes leave this and the data cannot tell them apart: the previous year
 * changed after the source system created the year's #IB (the books' opening
 * is the right one), or the #IB was changed by hand there (that change is not
 * in the books). In the 30 days to 2026-11-12, 135 continuation imports
 * differed from the file's #IB on accounts outside equity, and every one was
 * told only "Stäm av mot källsystemet".
 *
 * `file.opening` must be the rows `differences` was computed from (the
 * effective #IB). Every account counts, not only the differing ones: where
 * the books equal the file's #IB, that #IB must equal the #UB -1 as well.
 *
 * Not covered, so the general reconcile text stays:
 * - differences only within equity (BAS kontogrupp 20): a program that moves
 *   2019 to 2010, or 2099 to 2098, in the new year's #IB, which neither cause
 *   describes;
 * - a #UB -1 without the previous year's result booked: the books carry that
 *   result on the result-closing account, so they differ from #UB -1 there.
 */
export function booksMatchFilePreviousYear(
  differences: readonly OpeningBalanceDifference[],
  file: OpeningAndClosing,
  mappings: AccountMapping[],
): boolean {
  if (differences.every((row) => isBASEquityGroupAccount(row.account))) return false
  return opensOnPreviousClosing(differences, file.opening, filePreviousClosingByAccount(file.closing, mappings), mappings)
}

/**
 * booksMatchFilePreviousYear for an append (sie-append.ts), where the answer
 * decides whether vouchers are added: the year before may still be open, its
 * result not booked yet. The books then carry that result on the form's
 * result-closing account (`resultAccount`) and the file's #UB -1 does not, so
 * it is added there: what the #UB -1 rows lack to balance. Every account
 * counts, equity too: a cost the owner paid is booked on an equity account and
 * a result account only, so it shows nowhere else.
 */
export function booksMatchFilePreviousYearWithResult(
  differences: readonly OpeningBalanceDifference[],
  file: OpeningAndClosing,
  mappings: AccountMapping[],
  resultAccount: string,
): boolean {
  const previousClosing = filePreviousClosingByAccount(file.closing, mappings)
  if (!previousClosing) return false
  let sum = 0
  for (const [account, amount] of previousClosing) if (isBalanceSheetAccount(account)) sum = roundOre(sum + amount)
  previousClosing.set(resultAccount, roundOre((previousClosing.get(resultAccount) ?? 0) - sum))
  return opensOnPreviousClosing(differences, file.opening, previousClosing, mappings)
}

/**
 * What the file's #IB lacks to balance, when the books hold exactly that on
 * the form's result-closing account (`resultAccount`) and open on the #IB on
 * every other account; else null. The year's import books it there
 * (validateIBBalance, buildSIEOpeningBalanceEntry), and a year carried forward
 * has the old year's result there. The books always balance, so with every
 * other account equal no other amount is possible. Null too when an #IB row
 * with an amount has no target: then the file may balance, and differ there.
 */
export function openingBalanceLackBooked(
  differences: readonly OpeningBalanceDifference[],
  fileOpening: OpeningAndClosing['opening'],
  mappings: AccountMapping[],
  resultAccount: string,
): number | null {
  if (differences.length !== 1 || differences[0].account !== resultAccount) return null
  const targets = mappingsToMap(mappings)
  if (fileOpening.some((row) => !isZeroOre(row.amount) && !targets.has(row.account))) return null
  const lack = roundOre(-sumOre([...fileOpeningBalanceByAccount(fileOpening, mappings).values()]))
  return equalOre(differences[0].difference, lack) ? lack : null
}

/** Whether the books open on `previousClosing` on every balance-sheet account. */
function opensOnPreviousClosing(
  differences: readonly OpeningBalanceDifference[],
  fileOpening: OpeningAndClosing['opening'],
  previousClosing: ReadonlyMap<string, number> | null,
  mappings: AccountMapping[],
): boolean {
  if (!previousClosing) return false
  const opening = fileOpeningBalanceByAccount(fileOpening, mappings)
  // compareOpeningBalances lists only the accounts where the books differ from
  // the file's #IB: everywhere else the books open on that #IB.
  const books = new Map(differences.map((row) => [row.account, row.books]))
  for (const account of new Set([...opening.keys(), ...previousClosing.keys(), ...books.keys()])) {
    if (!isBalanceSheetAccount(account)) continue
    const opensOn = books.get(account) ?? opening.get(account) ?? 0
    if (Math.abs(roundOre((previousClosing.get(account) ?? 0) - opensOn)) >= ORE_TOLERANCE) return false
  }
  return true
}

/**
 * What each cause booksMatchFilePreviousYear cannot tell apart means for the
 * books. It names no year to book a change in: that is the customer's call.
 */
export const FILE_OPENING_OFF_CAUSES =
  'Om föregående år ändrades efter att det gamla programmet skapade årets ingående balans är det bokföringens ' +
  'ingående balans som stämmer. Om den ingående balansen ändrades för hand i det gamla programmet finns den ' +
  'ändringen inte i bokföringen; ska den med behöver den bokföras som en verifikation i innevarande år.'

/** Balance-sheet accounts where the carried-forward balance and the file's #IB differ, sorted by account. */
export function compareOpeningBalances(
  file: ReadonlyMap<string, number>,
  books: ReadonlyMap<string, { debit: number; credit: number }>,
): OpeningBalanceDifference[] {
  const rows: OpeningBalanceDifference[] = []
  for (const account of new Set([...file.keys(), ...books.keys()])) {
    if (!isBalanceSheetAccount(account)) continue
    const fileAmount = roundOre(file.get(account) ?? 0)
    const carried = books.get(account)
    const booksAmount = roundOre(carried ? carried.debit - carried.credit : 0)
    const difference = roundOre(booksAmount - fileAmount)
    if (Math.abs(difference) < ORE_TOLERANCE) continue
    rows.push({ account, file: fileAmount, books: booksAmount, difference })
  }
  return rows.sort((a, b) => a.account.localeCompare(b.account))
}

function sumByAccount(rows: readonly { account: string; amount: number }[]): Map<string, number> {
  const sums = new Map<string, number>()
  for (const row of rows) sums.set(row.account, roundOre((sums.get(row.account) ?? 0) + row.amount))
  return sums
}

/**
 * The file against itself: #IB 0 and #UB -1 per balance-sheet account. A
 * missing record is a zero balance (SIE spec 5.17). Empty when the file
 * lacks either side: a first year has no #UB -1, and an IB derived from
 * #UB -1 matches it by construction.
 */
export function findSourceOpeningBalanceEdits(
  parsed: Pick<ParsedSIEFile, 'openingBalances' | 'closingBalances'>,
): SourceOpeningBalanceEdit[] {
  const opening = sumByAccount(parsed.openingBalances.filter((b) => b.yearIndex === 0))
  const previousClosing = sumByAccount(parsed.closingBalances.filter((b) => b.yearIndex === -1))
  if (opening.size === 0 || previousClosing.size === 0) return []
  const edits: SourceOpeningBalanceEdit[] = []
  for (const account of new Set([...opening.keys(), ...previousClosing.keys()])) {
    if (!isBalanceSheetAccount(account)) continue
    const ib = opening.get(account) ?? 0
    const ub = previousClosing.get(account) ?? 0
    const difference = roundOre(ib - ub)
    if (Math.abs(difference) < ORE_TOLERANCE) continue
    edits.push({ account, previousClosing: ub, opening: ib, difference })
  }
  return edits.sort((a, b) => a.account.localeCompare(b.account))
}

/** The verifikat that booked the difference between a year's opening balance and its file's #IB, while it stands. */
export interface StandingOpeningDifference {
  /** "M1" style. */
  voucher: string
  date: string
  lines: Array<{ account_number: string; debit_amount: number | string; credit_amount: number | string }>
}

/**
 * The verifikat an earlier import of the year booked for the difference from
 * its file's #IB (sie-opening-difference.ts), or null when none stands. It is
 * part of what the year opens on wherever a file's #IB is compared with the
 * books or booked in them: without it a later file of the same year (an
 * append) would differ on exactly what was already booked, and a #IB booked
 * afterwards would count it twice. The import being replaced does not count.
 */
export async function standingOpeningDifference(
  supabase: SupabaseClient,
  companyId: string,
  fiscalYearStart: string,
  replacesImportId: string | null = null,
): Promise<StandingOpeningDifference | null> {
  let query = whereSieImportInPlace(supabase
    .from('sie_imports')
    .select('id, entry_id:job_result->details->openingBalanceBooked->>entryId')
    .eq('company_id', companyId)
    .eq('fiscal_year_start', fiscalYearStart))
    .not('job_result->details->openingBalanceBooked', 'is', null)
  if (replacesImportId) query = query.neq('id', replacesImportId)
  const { data, error } = await query
  if (error) throw new Error(error.message)
  const entryIds = ((data ?? []) as Array<{ entry_id?: string | null }>).flatMap((row) => row.entry_id ?? [])
  if (entryIds.length === 0) return null
  const lines = await fetchEntryLines<StandingOpeningDifference['lines'][number] & {
    journal_entries: { entry_date: string; voucher_series: string | null; voucher_number: number | null }
  }>({
    supabase,
    entryColumns: 'id, entry_date, voucher_series, voucher_number',
    lineColumns: 'id, account_number, debit_amount, credit_amount',
    filterEntries: (q: EntryLinesQuery) => q.eq('company_id', companyId).eq('status', 'posted').in('id', entryIds),
  })
  if (lines.length === 0) return null
  const entry = lines[0].journal_entries
  return { voucher: formatVoucher(entry), date: entry.entry_date, lines }
}

/**
 * What the import a replacement would take away has booked of the opening
 * balance: a difference from the file, or the year's IB verifikat.
 */
async function openingBookedBy(
  supabase: SupabaseClient,
  companyId: string,
  fiscalYearStart: string,
  importId: string,
): Promise<OpeningBalanceContinuity['bookedByReplacedImport']> {
  if (await standingOpeningDifference(supabase, companyId, fiscalYearStart)) return 'difference'
  const { data, error } = await supabase
    .from('journal_entries')
    .select('id')
    .eq('company_id', companyId)
    .eq('import_batch_id', importId)
    .eq('source_type', 'opening_balance')
    .eq('status', 'posted')
    .limit(1)
  if (error) throw new Error(error.message)
  return data?.length ? 'opening_balance' : undefined
}

/** A comparison with the books, and the balance per account the year opens on there (empty: nothing before it, and no IB verifikat). */
interface BooksComparison {
  differences: OpeningBalanceDifference[]
  carried: ReadonlyMap<string, number>
}

/**
 * What the year opens on in the books against the file's #IB: the year's own
 * IB verifikat when it has one, otherwise the balance carried forward to its
 * first day.
 */
async function compareWithBooks(
  supabase: SupabaseClient,
  companyId: string,
  fiscalYearStart: string,
  fileBalances: readonly { account: string; amount: number; yearIndex?: number }[],
  mappings: AccountMapping[],
  openingBalanceEntryId: string | null = null,
  replacesImportId: string | null = null,
): Promise<BooksComparison> {
  // A file that states no opening balance has nothing to compare.
  if (fileBalances.length === 0) return { differences: [], carried: new Map() }
  // An IB verifikat of the import being replaced goes with it, so the year does not open on that either.
  const replaced = replacesImportId && !openingBalanceEntryId
    ? { unlinked: await findUnlinkedOpeningBalance(supabase, companyId, fiscalYearStart, replacesImportId) } : {}
  const { balances } = await getOpeningBalances(supabase, companyId, {
    period_start: fiscalYearStart,
    opening_balance_entry_id: openingBalanceEntryId,
  }, replaced)
  // Read also when the balance carried in is the file's #IB: that is what a
  // difference booked twice looks like.
  const booked = await standingOpeningDifference(supabase, companyId, fiscalYearStart, replacesImportId)
  const opensOn = new Map(balances)
  for (const line of booked?.lines ?? []) {
    const held = opensOn.get(line.account_number) ?? { debit: 0, credit: 0 }
    opensOn.set(line.account_number, {
      debit: roundOre(held.debit + Number(line.debit_amount)),
      credit: roundOre(held.credit + Number(line.credit_amount)),
    })
  }
  return {
    differences: compareOpeningBalances(fileOpeningBalanceByAccount(fileBalances, mappings), opensOn),
    carried: new Map([...balances].map(([account, { debit, credit }]) => [account, roundOre(debit - credit)])),
  }
}

/** A line of a verifikat booked outside the imports, with the verifikat it is on. */
interface BookedLine {
  journal_entry_id: string
  account_number: string
  debit_amount: number | string
  credit_amount: number | string
  journal_entries: { entry_date: string; voucher_series: string | null; voucher_number: number | null; source_type: string | null }
}

/** What a verifikat leaves on each of its accounts. */
const movedOn = (lines: readonly { account_number: string; debit_amount: number | string | null; credit_amount: number | string | null }[]) =>
  sumByAccount(lines.map((line) => ({ account: line.account_number, amount: Number(line.debit_amount) - Number(line.credit_amount) })))

/** The verifikat booked outside the imports on the year's first day, each by its lines. */
async function bookedOnFirstDay(supabase: SupabaseClient, companyId: string, yearStart: string): Promise<BookedLine[][]> {
  const byEntry = new Map<string, BookedLine[]>()
  for (const line of await fetchEntryLines<BookedLine>({
    supabase,
    entryColumns: 'id, entry_date, voucher_series, voucher_number, source_type',
    lineColumns: 'id, journal_entry_id, account_number, debit_amount, credit_amount',
    filterEntries: (q: EntryLinesQuery) => q.eq('company_id', companyId).eq('entry_date', yearStart)
      .eq('status', 'posted').is('import_batch_id', null).neq('source_type', 'storno'),
  })) byEntry.set(line.journal_entry_id, [...(byEntry.get(line.journal_entry_id) ?? []), line])
  return [...byEntry.values()]
}

/**
 * The verifikat that already holds the opening balance of a year with nothing
 * before it, though the year does not open on it: told to book one, the person
 * would have it twice. It is marked as an opening balance and the year points
 * at none (findUnlinkedOpeningBalance has none to choose), or typed as an
 * ordinary verifikat on the first day. Payments move the accounts of the #IB
 * that day too, so that one is on balance accounts only and leaves an account
 * on what the file says.
 */
async function firstOpeningBalanceTypedIn(
  supabase: SupabaseClient,
  companyId: string,
  yearStart: string,
  differences: readonly OpeningBalanceDifference[],
): Promise<OpeningDifferenceVerdict['movedBy']> {
  const typed = (await bookedOnFirstDay(supabase, companyId, yearStart)).find((lines) => {
    if (lines[0].journal_entries.source_type === 'opening_balance') return true
    const moved = movedOn(lines)
    return [...moved.keys()].every(isBalanceSheetAccount) && differences.some((row) => equalOre(moved.get(row.account) ?? 0, -row.difference))
  })
  return typed && { voucher: formatVoucher(typed[0].journal_entries), date: yearStart }
}

/**
 * The verifikat that has already moved what differs: typed by hand, or the
 * omföring an undone import left standing. It is a movement in the books and
 * not part of the opening balance, so the comparison does not see it, and
 * booking the difference on top could move the same balance twice. On the
 * year's first day that is any verifikat on balance accounts only that moves a
 * differing account. Later in the year payments move them too, so there it is
 * one that moves a balance from one differing account to another. After the
 * year such moves are made again (each year's instalments), so there it is one
 * that moves exactly what differs: a correction typed when it was found. The
 * vouchers of an import never count: its file's #IB precedes them.
 */
async function alreadyMovedBy(
  supabase: SupabaseClient,
  companyId: string,
  year: { start: string; end: string },
  differences: readonly OpeningBalanceDifference[],
): Promise<OpeningDifferenceVerdict['movedBy']> {
  const differing = differences.map((row) => row.account)
  const onFirstDay = (await bookedOnFirstDay(supabase, companyId, year.start)).find((lines) =>
    lines.every((line) => isBalanceSheetAccount(line.account_number)) && lines.some((line) => differing.includes(line.account_number)))
  if (onFirstDay) return { voucher: formatVoucher(onFirstDay[0].journal_entries), date: year.start }

  const today = todayIsoStockholm()
  const since = await fetchEntriesWithAccountLines(supabase, companyId, {
    start: year.start, end: today > year.end ? today : year.end, accounts: differing, statuses: ['posted'], allLines: false,
  })
  if (!since) throw new Error('opening balance difference: get_entries_with_account_lines is not in this database')
  const later = since.find((entry) => {
    if (['import', 'opening_balance', 'storno'].includes(entry.source_type ?? '')) return false
    const net = movedOn(entry.lines)
    if (entry.entry_date > year.end) return differences.every((row) => equalOre(net.get(row.account) ?? 0, -row.difference))
    return [...net.values()].some((amount) => !isZeroOre(amount)) && isZeroOre(sumOre([...net.values()]))
  })
  return later && { voucher: formatVoucher(later), date: later.entry_date }
}

/**
 * Whether an import can book what a comparison found: the rule on the
 * company's own accounts (openingDifferenceBooking), and then what only the
 * books can tell. Throws on a failed read.
 */
async function bookingOf(
  supabase: SupabaseClient,
  companyId: string,
  compared: BooksComparison,
  year: {
    start: string
    end: string
    ownOpeningBalance: boolean
    before: PeriodLike | undefined
    /** filePreviousClosingByAccount: the file's #UB -1. */
    previousClosing: ReadonlyMap<string, number> | null
  },
): Promise<OpeningDifferenceVerdict> {
  // The omföring differs on exactly two accounts: the legal form decides nothing for any other set.
  const resultAccounts = compared.differences.length === 2
    ? resultTransferAccounts(await resolveCompanyEntityType(supabase, companyId)) : null
  const booking = openingDifferenceBooking(compared.differences, {
    ownOpeningBalance: year.ownOpeningBalance,
    earlierBooks: compared.carried.size > 0,
    // A year whose import was undone is still there, with nothing in it.
    yearBeforeMissing: !year.before
      || !(await hasBookkeeping(supabase, companyId, { from: year.before.period_start, to: year.before.period_end })),
    finished: !(await isYearStillWorkedOn(supabase, companyId, year)),
    closedOn: { books: compared.carried, file: year.previousClosing },
    resultAccounts,
  })
  // A first opening balance is booked in the guide, where the same two things stop it.
  if (booking !== 'offered' && booking !== 'no_earlier_books') return { booking }
  const movedBy = booking === 'offered' ? await alreadyMovedBy(supabase, companyId, year, compared.differences)
    : await firstOpeningBalanceTypedIn(supabase, companyId, year.start, compared.differences)
  if (movedBy) return { booking: 'already_moved', movedBy }
  // Asked before anything is posted: the file's own vouchers may all be dated after the lock.
  const { status } = await resolvePeriodLockForDate(supabase, companyId, year.start)
  if (status.lookup_failed) throw new Error('the lock date could not be read')
  return { booking: status.status === 'open' ? booking : 'locked' }
}

/**
 * The posted IB verifikat a fiscal year opens on, when it has one
 * (fiscal_periods.opening_balance_entry_id: booked by hand, by the year-end
 * close, or by an earlier import). An import never books the file's IB on
 * top of it (sie_import_admission_refusal, crm#1272), so the file's IB is
 * compared with this verifikat, not with the balance earlier years carry
 * forward. An IB the replaced import booked does not count.
 */
async function findBookedOpeningBalance(
  supabase: SupabaseClient,
  companyId: string,
  year: { periodId: string } | { start: string; end: string },
  replacesImportId: string | null,
): Promise<BookedOpeningBalance | null> {
  const base = supabase.from('fiscal_periods').select('opening_balance_entry_id').eq('company_id', companyId)
  const { data: period, error } = await ('periodId' in year
    ? base.eq('id', year.periodId)
    : base.lte('period_start', year.start).gte('period_end', year.end)
  ).maybeSingle()
  if (error) throw new Error(error.message)
  const entryId = (period as { opening_balance_entry_id?: string | null } | null)?.opening_balance_entry_id
  if (!entryId) return null
  const { data: entry, error: entryError } = await supabase
    .from('journal_entries')
    .select('id, voucher_series, voucher_number, status, import_batch_id')
    .eq('company_id', companyId)
    .eq('id', entryId)
    .maybeSingle()
  if (entryError) throw new Error(entryError.message)
  const row = entry as {
    id: string
    voucher_series: string | null
    voucher_number: number | null
    status: string
    import_batch_id: string | null
  } | null
  if (!row || row.status !== 'posted') return null
  if (replacesImportId && row.import_batch_id === replacesImportId) return null
  return { entryId: row.id, voucher: formatVoucher(row) }
}

/**
 * The holes next to the file's year, whether the company already has that year
 * or not, and the fiscal year that ends the day before it, when there is one.
 */
async function findYearsNextTo(
  supabase: SupabaseClient,
  companyId: string,
  start: string,
  end: string,
): Promise<{ missing: Array<{ from: string; to: string }>; before: PeriodLike | undefined }> {
  const { data, error } = await supabase
    .from('fiscal_periods')
    .select('id, name, period_start, period_end')
    .eq('company_id', companyId)
  if (error) throw new Error(error.message)
  const file: PeriodLike = { id: 'sie-file', name: '', period_start: start, period_end: end }
  const periods = (data ?? []) as PeriodLike[]
  const dayBefore = addDaysIso(start, -1)
  return {
    missing: findFiscalYearGaps([...periods, file])
      .filter((gap) => gap.missing_to === dayBefore || gap.missing_from === addDaysIso(end, 1))
      .map((gap) => ({ from: gap.missing_from, to: gap.missing_to })),
    before: periods.find((period) => period.period_end === dayBefore),
  }
}

/**
 * Before import: what the file's year will open on against what the file
 * states. Read-only, and never fails the preview: a failed read returns null.
 */
export async function diagnoseOpeningBalanceContinuity(
  supabase: SupabaseClient,
  companyId: string,
  parsed: ParsedSIEFile,
  mappings: AccountMapping[],
  options: { replacesImportId?: string | null } = {},
): Promise<OpeningBalanceContinuity | null> {
  const start = parsed.stats.fiscalYearStart
  const end = parsed.stats.fiscalYearEnd
  if (!start || !end) return null
  try {
    const replacesImportId = options.replacesImportId ?? null
    const booked = await findBookedOpeningBalance(supabase, companyId, { start, end }, replacesImportId)
    const carriedForward = booked !== null || (await willCarryForward(supabase, companyId, end, replacesImportId))
    const opening = getEffectiveOpeningBalances(parsed).balances
    const compared = carriedForward
      ? await compareWithBooks(supabase, companyId, start, opening, mappings, booked?.entryId ?? null, replacesImportId)
      : { differences: [], carried: new Map() }
    const { differences } = compared
    const { missing: missingYears, before } = await findYearsNextTo(supabase, companyId, start, end)
    const fileOpeningOff = booksMatchFilePreviousYear(differences, { opening, closing: parsed.closingBalances }, mappings)
    const opensOnZero = carriedForward && opening.length > 0 && compared.carried.size === 0
    // An #IB amount without a target is in no row yet, so what the rows add up to says nothing: judged once each has one.
    // That nothing lies before the year says enough by itself.
    const withoutTarget = findSIEAmountsWithoutTarget(parsed, new Set(mappingsToMap(mappings).keys()),
      { importTransactions: false, importOpeningBalances: true })
    const bookedByReplacedImport = differences.length > 0 && replacesImportId !== null
      ? await openingBookedBy(supabase, companyId, start, replacesImportId) : undefined
    return {
      carriedForward,
      ...(booked ? { bookedOpeningBalance: booked } : {}),
      ...(opensOnZero ? { opensOnZero } : {}),
      differences,
      ...(bookedByReplacedImport ? { bookedByReplacedImport } : {}),
      ...(differences.length && (withoutTarget.length === 0 || opensOnZero)
        ? await bookingOf(supabase, companyId, compared, { start, end, ownOpeningBalance: booked !== null, before,
            previousClosing: filePreviousClosingByAccount(parsed.closingBalances, mappings) }) : {}),
      ...(fileOpeningOff ? { fileOpeningOff } : {}),
      sourceEdits: findSourceOpeningBalanceEdits(parsed),
      missingYears,
      noVouchers: parsed.stats.totalVouchers === 0 && end < todayIsoStockholm(),
    }
  } catch (err) {
    log.warn('opening-balance continuity check failed; the preview is unaffected', {
      companyId,
      message: err instanceof Error ? err.message : String(err),
    })
    return null
  }
}

/**
 * After a continuation import (the job's sealed prior_activity): the
 * accounts where the books now open on another amount than the file stated,
 * read from the file's IB in the job manifest, and why that one was not booked.
 * With `fiscalPeriodId`, a year that has its own IB verifikat is compared with
 * it (crm#1272). What the books carry into the year is not asked for a file
 * that states no #IB. With nothing before the year, `typedIn` is the verifikat
 * that holds its opening balance already, as the preview names it. Throws on a
 * failed read: the import moves last year's result by the answer.
 */
export async function diagnoseCarriedForwardDifferences(
  supabase: SupabaseClient,
  companyId: string,
  fiscalYearStart: string,
  fileBalances: unknown,
  mappings: AccountMapping[],
  fiscalPeriodId?: string,
): Promise<{
  differences: OpeningBalanceDifference[]
  skipped: NonNullable<ImportResultDetails['openingBalanceSkipped']>
  typedIn?: OpeningDifferenceVerdict['movedBy']
}> {
  const booked = fiscalPeriodId
    ? await findBookedOpeningBalance(supabase, companyId, { periodId: fiscalPeriodId }, null)
    : null
  const stated = storedOpeningBalances(fileBalances)
  const { differences, carried } = await compareWithBooks(supabase, companyId, fiscalYearStart, stated, mappings, booked?.entryId ?? null)
  if (booked) return { differences, skipped: 'own_opening_balance' }
  if (stated.length === 0 || carried.size > 0) return { differences, skipped: 'prior_activity' }
  return { differences, skipped: 'nothing_before', typedIn: await firstOpeningBalanceTypedIn(supabase, companyId, fiscalYearStart, differences) }
}

/**
 * The import result's sentence and its structured twin when that comparison
 * could not be read: nothing is known of what differs, nor whether the file
 * has moved last year's result (sie-result-transfer.ts).
 */
export function openingBalanceNotComparedNotice(): { text: string; notice: ImportNotice } {
  return {
    text: 'Årets ingående balans kunde inte jämföras med filens, så det syns inte här om något skiljer sig. ' +
      'Har filen flyttat föregående års resultat till ett annat konto kan den omföringen saknas i bokföringen. ' +
      'Jämför saldona med det gamla programmet.',
    notice: makeNotice('sie_ib_not_compared', 'action'),
  }
}

/**
 * An append to an imported year (sie-append.ts): the accounts where the
 * file's IB differs from what the year opens on in the books (its own IB
 * verifikat, else the balance carried forward). Throws on a failed read: the
 * answer refuses or admits the append.
 */
export async function appendOpeningBalanceDifferences(
  supabase: SupabaseClient,
  companyId: string,
  year: { periodId: string; start: string },
  parsed: ParsedSIEFile,
  mappings: AccountMapping[],
): Promise<OpeningBalanceDifference[]> {
  const booked = await findBookedOpeningBalance(supabase, companyId, { periodId: year.periodId }, null)
  return (await compareWithBooks(supabase, companyId, year.start, getEffectiveOpeningBalances(parsed).balances, mappings,
    booked?.entryId ?? null)).differences
}

/**
 * What a job told to book the difference (bookOpeningBalanceDifference) would
 * book now, read from the books as they are when it prepares its verifikat,
 * and whether it can. Throws on a failed read: the answer decides what is
 * posted. `file` holds the effective #IB as the manifest stores it, and the
 * file's #UB rows.
 */
export async function openingDifferenceToBook(
  supabase: SupabaseClient,
  companyId: string,
  year: { periodId: string; start: string; end: string },
  file: { opening: unknown; closing: ParsedSIEFile['closingBalances'] },
  mappings: AccountMapping[],
): Promise<{ differences: OpeningBalanceDifference[] } & Partial<OpeningDifferenceVerdict>> {
  const own = await findBookedOpeningBalance(supabase, companyId, { periodId: year.periodId }, null)
  const compared = await compareWithBooks(supabase, companyId, year.start, storedOpeningBalances(file.opening), mappings,
    own?.entryId ?? null)
  if (compared.differences.length === 0) return { differences: [] }
  const { before } = await findYearsNextTo(supabase, companyId, year.start, year.end)
  return {
    differences: compared.differences,
    ...(await bookingOf(supabase, companyId, compared, { start: year.start, end: year.end, ownOpeningBalance: own !== null, before,
      previousClosing: filePreviousClosingByAccount(file.closing, mappings) })),
  }
}

/**
 * Read when the file's vouchers are in, right before the approved difference
 * is booked: what has come in between, or null when nothing has. The year may
 * have become a finished one while the job stood still, a verifikat may have
 * moved one of the accounts, or last year may have changed. Other accounts may
 * have come to differ too: they were not approved, are not booked, and the
 * import's result tells of them. Throws on a failed read.
 */
export async function openingDifferenceOvertaken(
  supabase: SupabaseClient,
  companyId: string,
  year: { periodId: string; start: string; end: string },
  approved: readonly OpeningBalanceDifference[],
  fileBalances: unknown,
  mappings: AccountMapping[],
): Promise<OpeningDifferenceOvertaken | null> {
  if (!(await isYearStillWorkedOn(supabase, companyId, year))) return { finished: true }
  const own = await findBookedOpeningBalance(supabase, companyId, { periodId: year.periodId }, null)
  const { differences } = await compareWithBooks(supabase, companyId, year.start, storedOpeningBalances(fileBalances), mappings,
    own?.entryId ?? null)
  const now = new Map(differences.map((row) => [row.account, row.difference]))
  if (!approved.every((row) => equalOre(now.get(row.account) ?? 0, row.difference))) return {}
  const movedBy = await alreadyMovedBy(supabase, companyId, year, approved)
  return movedBy ? { movedBy } : null
}

/**
 * The later years' booked differences (sie-opening-difference.ts) that a
 * change of an earlier year has left behind: an account the verifikat moved no
 * longer opens on its file's #IB, because the balance carried in is another
 * one now. A new export of last year that already holds the new split does
 * that, and the split is then in the books twice. Read after an import and
 * said in its result; which verifikat to reverse is the customer's call.
 * Throws on a failed read: nothing else tells of it later.
 */
export async function findOutdatedOpeningDifferences(
  supabase: SupabaseClient,
  companyId: string,
  changedYearStart: string,
): Promise<Array<{ voucher: string; date: string }>> {
  const { data, error } = await whereSieImportInPlace(supabase
    .from('sie_imports')
    .select('fiscal_period_id, fiscal_year_start, file_balances:manifest->effectiveOpeningBalances, mappings:manifest->input->mappings')
    .eq('company_id', companyId)
    .gt('fiscal_year_start', changedYearStart))
    .not('job_result->details->openingBalanceBooked', 'is', null)
    .order('fiscal_year_start', { ascending: true })
  if (error) throw new Error(error.message)
  const outdated: Array<{ voucher: string; date: string }> = []
  for (const year of (data ?? []) as Array<{
    fiscal_period_id: string; fiscal_year_start: string; file_balances: unknown; mappings: AccountMapping[] | null
  }>) {
    const standing = await standingOpeningDifference(supabase, companyId, year.fiscal_year_start)
    if (!standing) continue
    const moved = new Set(standing.lines.map((line) => line.account_number))
    const { differences } = await diagnoseCarriedForwardDifferences(supabase, companyId, year.fiscal_year_start,
      year.file_balances, year.mappings ?? [], year.fiscal_period_id)
    if (differences.some((row) => moved.has(row.account))) outdated.push({ voucher: standing.voucher, date: standing.date })
  }
  return outdated
}

/** Sum of the absolute differences: one figure for a notice line. */
export function totalDifference(rows: readonly { difference: number }[]): number {
  return roundOre(rows.reduce((sum, row) => sum + Math.abs(row.difference), 0))
}

/**
 * The structured notice and its Swedish legacy twin for a result whose
 * opening balance differs from the file, and for an ended year without
 * vouchers.
 */
export function continuityNotices(input: {
  differences: readonly OpeningBalanceDifference[]
  noVouchers: { from: string; to: string } | null
  /** booksMatchFilePreviousYear: the file's #IB is the side that is off. */
  fileOpeningOff?: boolean
  /** The books have no balance from before the year, and it has no opening balance of its own: no last year to reconcile with. */
  opensOnZero?: boolean
  /** With opensOnZero: the verifikat that holds the opening balance already, so nobody is told to book another. */
  typedIn?: OpeningDifferenceVerdict['movedBy']
}): { warnings: string[]; notices: ImportNotice[] } {
  const warnings: string[] = []
  const notices: ImportNotice[] = []
  if (input.differences.length > 0) {
    const count = input.differences.length
    const accounts = count === 1 ? 'konto' : 'konton'
    const amount = sek(totalDifference(input.differences))
    if (input.opensOnZero) {
      warnings.push(
        'Filens ingående balans bokfördes inte. Bokföringen har inga saldon från tidigare år, så året öppnar på noll i ' +
          `stället för filens belopp på ${count} ${accounts}. ` +
          (input.typedIn ? openingDifferenceReason({ booking: 'already_moved', movedBy: input.typedIn }, input.typedIn.date)
            : 'Bokför årets ingående balans i guiden Ingående balanser, om den inte redan är bokförd.'),
      )
      notices.push(input.typedIn ? makeNotice('sie_ib_already_typed', 'action', { count, ...input.typedIn })
        : makeNotice('sie_ib_opens_on_zero', 'action', { count }))
    } else if (input.fileOpeningOff) {
      // Still an action: only the customer can tell which cause it was.
      warnings.push(
        `Filens ingående balans skiljer sig från filens egen utgående balans för föregående år på ${count} ${accounts} ` +
          `(sammanlagt ${amount}). Bokföringens ingående balans stämmer med föregående års utgående balans i filen. ` +
          FILE_OPENING_OFF_CAUSES,
      )
      notices.push(makeNotice('sie_ib_file_differs_from_previous_year', 'action', { count, amount }))
    } else {
      warnings.push(
        `Ingående balans följer föregående års utgående balans och skiljer sig från filens ingående balans på ${count} ` +
          `${accounts} (sammanlagt ${amount}). Stäm av mot det gamla programmet.`,
      )
      notices.push(makeNotice('sie_ib_differs_from_file', 'action', { count, amount }))
    }
  }
  if (input.noVouchers) {
    warnings.push(
      `Filen innehöll inga verifikationer för ${input.noVouchers.from} till ${input.noVouchers.to}. ` +
        'Hade företaget bokföring det året saknas den, och senare års ingående balanser blir fel.',
    )
    notices.push(makeNotice('sie_no_vouchers_past_year', 'action', input.noVouchers))
  }
  return { warnings, notices }
}

const accountList = (rows: readonly { account: string; difference: number }[]) => {
  const shown = rows.slice(0, 5).map((row) => `${row.account} (${sek(row.difference)})`).join(', ')
  return rows.length > 5 ? `${shown} och ${rows.length - 5} till` : shown
}

/** Swedish one-liners before import, for a preflight that lists warnings as text (MCP). */
export function continuityWarnings(
  continuity: OpeningBalanceContinuity,
  fiscalYear: { start: string; end: string },
): string[] {
  const lines: string[] = []
  for (const gap of continuity.missingYears) {
    lines.push(`Räkenskapsår saknas mellan företagets bokföring och filen: ${gap.from} till ${gap.to}.`)
  }
  if (continuity.differences.length > 0 && continuity.fileOpeningOff) {
    const opensOn = continuity.bookedOpeningBalance
      ? `räkenskapsåret har redan en bokförd ingående balans (verifikation ${continuity.bookedOpeningBalance.voucher})`
      : 'företaget har redan bokföring fram till räkenskapsårets slut, så året öppnar på föregående års utgående balans'
    // The file's IB is the subject here: its deviation is file minus books.
    const fileDeviations = continuity.differences.map((row) => ({ ...row, difference: roundOre(-row.difference) }))
    lines.push(
      `Filens ingående balans bokförs inte: ${opensOn}. Bokföringens ingående balans stämmer med föregående års ` +
        `utgående balans i filen; det är filens ingående balans som avviker från den, på ` +
        `${accountList(fileDeviations)}. ${FILE_OPENING_OFF_CAUSES}`,
    )
  } else if (continuity.differences.length > 0 && continuity.bookedOpeningBalance) {
    lines.push(
      `Filens ingående balans bokförs inte: räkenskapsåret har redan en bokförd ingående balans (verifikation ${continuity.bookedOpeningBalance.voucher}). ` +
        `Den skiljer sig från filen på ${accountList(continuity.differences)}. Stäm av mot det gamla programmet innan importen; ` +
        'är det filens ingående balans som stämmer, korrigera den bokförda.',
    )
  } else if (continuity.differences.length > 0 && continuity.opensOnZero) {
    const { booking, movedBy } = continuity
    lines.push(
      'Filens ingående balans bokförs inte: det finns redan verifikationer i bokföringen. Den har inga saldon från ' +
        `tidigare år, så året öppnar på noll. Det skiljer sig från filen på ${accountList(continuity.differences)}. ` +
        (booking && booking !== 'no_earlier_books' ? openingDifferenceReason({ booking, movedBy }, fiscalYear.start)
          : 'Bokför årets ingående balans, om den inte redan är bokförd.'),
    )
  } else if (continuity.differences.length > 0) {
    lines.push(
      'Filens ingående balans bokförs inte: företaget har redan bokföring fram till räkenskapsårets slut, så året ' +
        `öppnar på föregående års utgående balans. Den skiljer sig från filen på ${accountList(continuity.differences)}. ` +
        'Stäm av mot det gamla programmet innan importen.',
    )
  }
  if (continuity.noVouchers) {
    lines.push(
      `Filen innehåller inga verifikationer för ${fiscalYear.start} till ${fiscalYear.end}. ` +
        'Hade företaget bokföring det året saknas den, och senare års ingående balanser blir fel.',
    )
  }
  if (!continuity.carriedForward && continuity.sourceEdits.length > 0) {
    lines.push(
      `Filens ingående balans skiljer sig från föregående års utgående balans i samma fil på ${accountList(continuity.sourceEdits)}: ` +
        'den har troligen ändrats för hand i det gamla programmet.',
    )
  }
  return lines
}
