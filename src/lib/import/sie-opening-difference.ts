import type { AccountType, CreateJournalEntryInput } from '@/types'
import { classifyAccountHeuristic } from '@/lib/bookkeeping/account-classifier-heuristic'
import { isCashLedger } from '@/lib/bookkeeping/bank-leg'
import { basEquityPart, isBASRunningCredit } from '@/lib/bookkeeping/bas-data/class-2-equity-liabilities'
import { isCustomerReceivableAccount } from '@/lib/bookkeeping/customer-receivable-lines'
import { DIVIDEND_LIABILITY_ACCOUNT } from '@/lib/bookkeeping/result-account-ranges'
import { isSupplierDebtAccount } from '@/lib/bookkeeping/supplier-debt-lines'
import { BOOKING_DEADLINE_DAYS_AFTER_MONTH } from '@/lib/core/bookkeeping/booking-deadline'
import { ORE_TOLERANCE, equalOre, isZeroOre, roundOre, sumOre } from '@/lib/money'
import { isSkattekontoLedgerAccount } from '@/lib/skatteverket/skattekonto-account'
import { isVatBoxAccount } from '@/lib/vat/account-vat-box'
import { formatCurrency } from '@/lib/utils'
import { makeNotice, type ImportNotice } from './notices'
import { fileResultTransfer, type ResultAccounts } from './sie-result-transfer-shape'
import type { OpeningBalanceDifference, SIEBookedOpeningDifference } from './types'

/**
 * The difference between what a year opens on in the books and the file's
 * #IB, booked as a verifikat when the person importing chooses it.
 *
 * A year imported on top of the year before opens on that year's closing
 * balance (sie-continuity.ts, ÅRL 2:4 p.7), and never on the file's #IB. A
 * source system that split a balance over other accounts at the turn of the
 * year, a long-term loan and its next instalments say, leaves the books on
 * the old split for good. The opening balance itself stays last year's
 * closing balance; the new split is an ordinary verifikat of the import on
 * the year's first day, so it is seen in the ledger and an undo takes it
 * away. Never booked unless chosen: the import shows the amounts and asks, and
 * the answer is the list itself (the job option bookOpeningBalanceDifference),
 * so nothing else than what was shown is ever booked.
 */

/**
 * Whether the import can book the differences. `offered`: yes, they are a new
 * split of balances the year before closed on. Otherwise why not:
 * - `result_transfer`: they are the omföring of last year's result, which the
 *   import books itself when it is the year-end's (sie-result-transfer.ts);
 * - `own_opening_balance`: the year opens on an IB verifikat of its own, and
 *   when that is wrong it is the one to correct;
 * - `no_earlier_books`: nothing is carried in, so the whole #IB differs. That
 *   is a year's first opening balance, not a new split of one: booked as such;
 * - `missing_year`: the year just before is not in the books, or is empty
 *   there, so the balance carried in is an older one, and that year's import
 *   would add to it;
 * - `finished_year`: the year is no longer worked on (isYearStillWorkedOn), so it is left as it is;
 * - `last_year_differs`: the file's own #UB -1 is not what the year before
 *   closed on in the books. What differs is last year, and a verifikat on this
 *   year's first day would leave it wrong and be dated on a day when nothing
 *   happened;
 * - `unbalanced`: the differences do not add up to zero, so no verifikat can
 *   hold them: the file's #IB does not balance, most often because the source
 *   system has not closed last year and leaves its result out;
 * - `not_a_split`: a split moves a balance between accounts of a kind. These
 *   change what the assets or a kind of equity add up to, or touch an account
 *   that payments change: something the year before lacks here, or got here
 *   after the source system carried its balances over (a customer's payment,
 *   say, which leaves the assets the same);
 * - `declared_accounts`: a declaration reads what an import verifikat moves on
 *   the moms accounts, the obeskattade reserver and the decided dividend
 *   (2898), so the year's first momsdeklaration would count last year's moms, a
 *   periodiseringsfond moved to another account would be taxed as återförd
 *   (INK2 4.6d), and a dividend would be told as paid out (KU31, K10);
 * - `already_moved`: a verifikat of the year has already moved a differing
 *   account (typed by hand, or the omföring an undone import left), or already
 *   holds a first year's opening balance;
 * - `locked`: nothing can be booked on the year's first day.
 * The last two are read from the books (sie-continuity.ts), the others here.
 */
export type OpeningDifferenceBooking =
  | 'offered'
  | 'result_transfer'
  | 'own_opening_balance'
  | 'no_earlier_books'
  | 'missing_year'
  | 'finished_year'
  | 'unbalanced'
  | 'last_year_differs'
  | 'not_a_split'
  | 'declared_accounts'
  | 'already_moved'
  | 'locked'

/** Whether the differences can be booked, and with `already_moved` the verifikat that moved them ("A1" style). */
export interface OpeningDifferenceVerdict {
  booking: OpeningDifferenceBooking
  movedBy?: { voucher: string; date: string }
}

/** What has come in between while the file's vouchers went in: neither field says that the difference itself has changed. */
export type OpeningDifferenceOvertaken = Pick<OpeningDifferenceVerdict, 'movedBy'> & { finished?: true }

/** What the rule needs to know about the year besides the differences. */
export interface OpeningDifferenceYear {
  ownOpeningBalance: boolean
  earlierBooks: boolean
  yearBeforeMissing: boolean
  /** Not isYearStillWorkedOn (core/bookkeeping/year-still-worked-on.ts). */
  finished: boolean
  /** Per account, what the year before closed on in the books, and in the file (#UB -1; null when it states none). */
  closedOn: { books: ReadonlyMap<string, number>; file: ReadonlyMap<string, number> | null }
  resultAccounts: ResultAccounts | null
}

/** Money, or a debt that is settled with it: a balance here changes with every payment. */
const changesWithPayments = (account: string): boolean =>
  isCashLedger(account) || isBASRunningCredit(account) || isSkattekontoLedgerAccount(account)
  || isCustomerReceivableAccount(account) || isSupplierDebtAccount(account)

export function openingDifferenceBooking(
  differences: readonly OpeningBalanceDifference[],
  year: OpeningDifferenceYear,
): Exclude<OpeningDifferenceBooking, 'already_moved' | 'locked'> {
  if (year.ownOpeningBalance) return 'own_opening_balance'
  if (!year.earlierBooks) return 'no_earlier_books'
  if (year.resultAccounts && fileResultTransfer(differences, year.resultAccounts)) return 'result_transfer'
  if (year.yearBeforeMissing) return 'missing_year'
  if (year.finished) return 'finished_year'
  const evensOut = (rows: readonly OpeningBalanceDifference[]) => isZeroOre(sumOre(rows.map((row) => row.difference)))
  const typeOf = (row: OpeningBalanceDifference): AccountType => classifyAccountHeuristic(row.account).account_type
  const equity = differences.filter((row) => typeOf(row) === 'equity')
  // Not asked of the equity: whether the #UB -1 holds last year's result depends on the source system.
  const { books, file } = year.closedOn
  if (file && differences.some((row) => typeOf(row) !== 'equity' && !equalOre(file.get(row.account) ?? 0, books.get(row.account) ?? 0))) {
    return 'last_year_differs'
  }
  if (!evensOut(differences)) return 'unbalanced'
  const partsOfEquity = [...new Set(equity.map((row) => basEquityPart(row.account)))]
    .map((part) => equity.filter((row) => basEquityPart(row.account) === part))
  if (differences.some((row) => changesWithPayments(row.account))
    || ![differences.filter((row) => typeOf(row) === 'asset'), ...partsOfEquity].every(evensOut)) return 'not_a_split'
  if (differences.some((row) => isVatBoxAccount(row.account) || typeOf(row) === 'untaxed_reserves' || row.account === DIVIDEND_LIABILITY_ACCOUNT)) {
    return 'declared_accounts'
  }
  return 'offered'
}

const FINISHED_YEAR = `ett räkenskapsår som är avslutat, eller tog slut för mer än ${BOOKING_DEADLINE_DAYS_AFTER_MONTH} dagar sedan, lämnas som det är.`

/** Why the difference cannot be booked and what to do instead, in Swedish for the job and the API; null when it can. */
export function openingDifferenceReason({ booking, movedBy }: OpeningDifferenceVerdict, yearStart: string): string | null {
  if (booking === 'offered') return null
  const reasons: Record<Exclude<OpeningDifferenceBooking, 'offered'>, string> = {
    result_transfer:
      'den är en omföring av föregående års resultat. Importen bokför den av sig själv när den gäller hela resultatet ' +
      'och året inte redan har en omföring.',
    own_opening_balance:
      'räkenskapsåret har redan en egen bokförd ingående balans. Är det filens som stämmer, korrigera den bokförda.',
    no_earlier_books:
      'det finns ingen bokföring före räkenskapsåret att jämföra med. Bokför årets ingående balans i stället, ' +
      'om den inte redan är bokförd.',
    missing_year:
      'räkenskapsåret närmast före saknas i bokföringen eller är tomt, så saldona förs in från ett äldre år. Importera det året först.',
    finished_year: FINISHED_YEAR,
    last_year_differs:
      'föregående år slutar på andra saldon i filen än i bokföringen. Stämmer bokföringen, importera utan att bokföra ' +
      'skillnaden. Saknas något i föregående år, eller har det ändrats i det gamla programmet sedan det importerades, ' +
      'importera det året igen först. Är det en uppdelning som det gamla programmet gjorde i ett avslutat år, bokför den ' +
      'själv i det här året, om det inte redan är gjort.',
    unbalanced:
      'den går inte jämnt upp. Är föregående år inte avslutat i det gamla programmet saknas årets resultat i filens ' +
      'ingående balans, och då importerar du utan att bokföra skillnaden. Kontrollera annars den ingående balansen i ' +
      'det gamla programmet och exportera filen igen.',
    not_a_split:
      'den är mer än en ny uppdelning av saldon. Den ändrar summan av tillgångarna eller av någon del av det egna kapitalet, ' +
      'eller rör bank, kontokredit, skattekonto, kundfordringar eller leverantörsskulder. ' +
      'Har något bokförts i föregående år efter att det gamla programmet förde över saldona stämmer bokföringen, och då ' +
      'importerar du utan att bokföra skillnaden. Saknas något i föregående år, importera det året igen först.',
    declared_accounts:
      'den rör momskonton, obeskattade reserver eller en beslutad utdelning och hade räknats med i en deklaration eller ' +
      'kontrolluppgift. Importera utan att bokföra skillnaden, och bokför momsredovisningen för föregående års sista ' +
      'period om det är den som saknas.',
    already_moved:
      `verifikation ${movedBy?.voucher} den ${movedBy?.date} har redan flyttat saldo på minst ett av kontona. ` +
      'Jämför den med filen, och bokför själv det som eventuellt saknas.',
    locked:
      `bokföringen är låst den ${yearStart}. Lås upp under Inställningar > Bokföring och läs in filen igen om den ska bokföras.`,
  }
  return `Skillnaden mot filens ingående balans kan inte bokföras: ${reasons[booking]}`
}

/** Why an import that leaves the opening balance out does not book the difference either. */
export const OPENING_DIFFERENCE_NEEDS_OPENING_BALANCE =
  'Skillnaden mot filens ingående balans kan bara bokföras när ingående balanser importeras.'

/** A row of the list the person approved: the account, and books minus file as they were shown. */
export type ApprovedOpeningDifference = Pick<OpeningBalanceDifference, 'account' | 'difference'>

/**
 * Why an import told to book `approved` stops before it books anything, or
 * null when it goes on. The books and the mapping may have changed since the
 * list was shown: what is booked is that list to the öre, or nothing. Last
 * year's result (`result_transfer`) stops nothing: the import moves it itself.
 * `stands` ends the refusal with what is in the books then.
 */
export function openingDifferenceRefusal(
  approved: readonly ApprovedOpeningDifference[],
  found: { differences: readonly OpeningBalanceDifference[] } & Partial<OpeningDifferenceVerdict>,
  yearStart: string,
  stands = 'Ingenting från filen är bokfört.',
): string | null {
  const { differences, booking, movedBy } = found
  const reason = booking && booking !== 'result_transfer' ? openingDifferenceReason({ booking, movedBy }, yearStart) : null
  if (reason) return `${reason} ${stands}`
  const shown = new Map(approved.map((row) => [row.account, row.difference]))
  // As many rows, and every account now differing among them: the same accounts, each once.
  const same = approved.length === differences.length &&
    differences.every((row) => shown.has(row.account) && equalOre(shown.get(row.account)!, row.difference))
  return same ? null
    : `Skillnaden mot filens ingående balans har ändrats sedan den visades. Läs in filen igen och välj på nytt. ${stands}`
}

/**
 * Why an import stops when its vouchers are in and the approved difference is
 * not (openingDifferenceOvertaken). stop_sie_import_job adds what becomes of
 * the vouchers.
 */
export function openingDifferenceOvertakenReason({ finished, movedBy }: OpeningDifferenceOvertaken): string {
  const cause = finished ? FINISHED_YEAR
    : movedBy ? `verifikation ${movedBy.voucher} den ${movedBy.date} har flyttat saldo på minst ett av kontona sedan importen startade.`
      : 'den har ändrats sedan importen startade.'
  return `Skillnaden mot filens ingående balans är inte bokförd: ${cause} Ångra importen och läs in filen igen.`
}

/**
 * The verifikat that takes every differing account from the books' balance to
 * the file's. Its text says what it is and names the file it rests on (BFL 5:7).
 */
export function openingDifferenceEntry(
  differences: readonly OpeningBalanceDifference[],
  year: { fiscalPeriodId: string; start: string; voucherSeries: string; filename: string },
): CreateJournalEntryInput {
  return {
    fiscal_period_id: year.fiscalPeriodId,
    entry_date: year.start,
    description: `Ny uppdelning av saldon vid årsskiftet, enligt ingående balans i SIE-filen ${year.filename}`,
    source_type: 'import',
    voucher_series: year.voucherSeries,
    lines: differences.map((row) => ({
      account_number: row.account,
      // books minus file: a positive difference is what the account has too much of.
      debit_amount: Math.max(roundOre(-row.difference), 0),
      credit_amount: Math.max(row.difference, 0),
    })),
  }
}

/** What still differs from the file once `booked` is in the books: empty when it covered everything. */
export function differencesAfterBooking(
  differences: readonly OpeningBalanceDifference[],
  booked: readonly OpeningBalanceDifference[],
): OpeningBalanceDifference[] {
  const left = new Map(differences.map((row) => [row.account, row]))
  for (const { account, file, difference } of booked) {
    const row = left.get(account) ?? { account, file, books: file, difference: 0 }
    left.set(account, {
      ...row,
      books: roundOre(row.books - difference),
      difference: roundOre(row.difference - difference),
    })
  }
  return [...left.values()]
    .filter((row) => Math.abs(row.difference) >= ORE_TOLERANCE)
    .sort((a, b) => a.account.localeCompare(b.account))
}

/** What the verifikat moved: the sum of one side. */
export function openingDifferenceAmount(differences: readonly OpeningBalanceDifference[]): number {
  return sumOre(differences.map((row) => Math.max(row.difference, 0)))
}

/** The import result's sentence and its structured twin for the booked difference. */
export function openingDifferenceNotice(booked: SIEBookedOpeningDifference): { text: string; notice: ImportNotice } {
  const amount = formatCurrency(booked.amount, 'SEK', { minimumFractionDigits: 2 })
  return {
    text: `Skillnaden mot filens ingående balans, ${amount} på ${booked.accounts} konton, är bokförd med verifikation ` +
      `${booked.voucher} den ${booked.date}. Årets ingående balans är föregående års utgående balans.`,
    notice: makeNotice('sie_opening_difference_booked', 'info',
      { amount, count: booked.accounts, voucher: booked.voucher, date: booked.date }),
  }
}

/**
 * The import result's sentence and its structured twin for a later year whose
 * booked difference no longer brings its accounts to that year's file
 * (findOutdatedOpeningDifferences, sie-continuity.ts).
 */
export function outdatedOpeningDifferenceNotice(booked: { voucher: string; date: string }): { text: string; notice: ImportNotice } {
  return {
    text: `Verifikation ${booked.voucher} den ${booked.date} bokförde skillnaden mellan det årets ingående balans och dess SIE-fil. ` +
      'Bokföringen före det året har ändrats sedan dess, så kontona stämmer inte längre med filen. ' +
      'Jämför saldona, och återför verifikationen om skillnaden inte längre finns.',
    notice: makeNotice('sie_opening_difference_outdated', 'action', { voucher: booked.voucher, date: booked.date }),
  }
}

/** The same two when the later years could not be read: whether one has such a verifikat is not known either. */
export function openingDifferencesNotCheckedNotice(): { text: string; notice: ImportNotice } {
  return {
    text: 'Senare räkenskapsår kunde inte kontrolleras. Har importen av ett senare år bokfört en skillnad mot filens ingående balans, ' +
      'jämför det årets saldon med filen: bokföringen före det året har ändrats.',
    notice: makeNotice('sie_opening_difference_not_checked', 'action'),
  }
}
