import type { SupabaseClient } from '@supabase/supabase-js'
import { isAretsResultatAccount, isResultatkonto, isRevenueAccount } from '@/lib/bookkeeping/bas-data/result-accounts'
import { fetchEntriesWithAccountLines, type AccountLinesEntry } from '@/lib/bookkeeping/entry-lines'
import { isZeroOre, roundOre, sumOre } from '@/lib/money'
import { agreesInBooks } from '@/lib/reports/declaration-tie'
import type { FiscalPeriod, TrialBalanceRow } from '@/types'

/** How much of a year's result its books have moved into equity. */
export interface ResultInEquity {
  /** The result still on the result accounts in the closed books, credit-positive (a profit > 0). */
  unclosedResult: number
  /** Whether a transfer off the result accounts was found, so that only `unclosedResult` is still to be added to equity. */
  resultTransferred: boolean
  /**
   * What a transfer through 899x that both views hold moved to eget kapital,
   * credit-positive, when it left more than the öre of whole kronor on the
   * result accounts: a part, the result before tax, a loss moved as a profit.
   * Null otherwise, also until `equityVerifikat` show where it went. The form
   * is then wrong, and partialTransferWarning says by how much.
   */
  partTransferred: number | null
  /** 899x holds more than the öre of a whole transfer: the year's verifikat on eget kapital (loadEquityVerifikat) say whether it went there. */
  needsEquityVerifikat: boolean
}

const netCredit = (rows: readonly TrialBalanceRow[], counts: (account: string) => boolean): number =>
  sumOre(
    rows
      .filter((row) => counts(row.account_number))
      .map((row) => (Number(row.closing_credit) || 0) - (Number(row.closing_debit) || 0)),
  )

/**
 * What the year's books have moved into equity, for a form that reports the
 * closed balance sheet beside the pre-closing income statement (INK2R, INK3R)
 * and must count årets resultat once.
 *
 * A verifikat result_closing_entry_ids knows as a result transfer is left out
 * of the pre-closing view, so the two views differ by it. One that also books
 * something else, or books another account than the closing account, is not:
 * 8910 and 8999 against 2510 and 2099, the year's tax and the transfer in one,
 * stays in both views, since leaving it out would take the tax off the income
 * statement. It is read as a transfer when it took the whole result off the
 * result accounts: with 899x counted they are at zero, or hold the öre of a
 * transfer in whole kronor, so the closed balance sheet ties as it stands.
 * Where the result went is the caller's check (resultMovedToEquity).
 *
 * A part, the result before tax or the wrong side has moved something too,
 * when `equityVerifikat` show that the verifikat on 899x put all of it on eget
 * kapital. The balance sheet is then held against what it left
 * (`unclosedResult`), and `partTransferred` names what it moved: equity
 * already has that, and adding the whole result once more would put the
 * balance sheet off by it, not by what is wrong. 899x booked against anything
 * else (the tax, an öresutjämning, a sale) is not a transfer, and the balance
 * sheet is off by it.
 */
export function resultInEquity(
  closedRows: readonly TrialBalanceRow[],
  preClosingRows: readonly TrialBalanceRow[],
  equityVerifikat: readonly EquityVerifikat[] | null = null,
): ResultInEquity {
  const unclosedResult = netCredit(closedRows, isResultatkonto)
  const leftOutOfPreClosing = roundOre(netCredit(preClosingRows, isResultatkonto) - unclosedResult)
  // Dr 8999 for a profit: what a transfer the pre-closing view holds moved.
  const throughAretsResultat = roundOre(-netCredit(preClosingRows, isAretsResultatAccount))
  const wholeResultThroughAretsResultat = agreesInBooks(unclosedResult, 0) && !isZeroOre(throughAretsResultat)
  const partOnAretsResultat =
    isZeroOre(leftOutOfPreClosing) && !agreesInBooks(unclosedResult, 0) && !agreesInBooks(throughAretsResultat, 0)
  const partThroughAretsResultat =
    partOnAretsResultat &&
    equityVerifikat !== null &&
    agreesInBooks(toEquityThroughAretsResultat(equityVerifikat), throughAretsResultat)
  return {
    unclosedResult,
    resultTransferred: !isZeroOre(leftOutOfPreClosing) || wholeResultThroughAretsResultat || partThroughAretsResultat,
    partTransferred: partThroughAretsResultat ? throughAretsResultat : null,
    needsEquityVerifikat: partOnAretsResultat,
  }
}

/** BAS kontogrupp 20, eget kapital, account by account. A form picks those of the row its result belongs on. */
export const BAS_EQUITY_ACCOUNTS: readonly string[] = Array.from({ length: 100 }, (_, i) => String(2000 + i))
/** BAS 8990-8999 (isAretsResultatAccount), account by account. */
const ARETS_RESULTAT_ACCOUNTS: readonly string[] = Array.from({ length: 10 }, (_, i) => String(8990 + i))
/** Outtagen vinstutdelning: what the owners have decided to take out of eget kapital, until it is paid. */
const DECIDED_DIVIDEND = '2898'

/** A verifikat on eget kapital or 899x, and whether the pre-closing view leaves it out as a result transfer. */
export type EquityVerifikat = AccountLinesEntry & { leftOutOfPreClosing: boolean }

/**
 * The year's verifikat on eget kapital and 899x, with every line of them: what
 * the two rules below read. Null in a database without
 * get_entries_with_account_lines (a self-hosted one not migrated).
 *
 * The ingående balans is left out, also one the year does not link, and a
 * reversed one with its storno.
 */
export async function loadEquityVerifikat(
  supabase: SupabaseClient,
  companyId: string,
  period: Pick<FiscalPeriod, 'id' | 'period_start' | 'period_end' | 'opening_balance_entry_id'>,
): Promise<EquityVerifikat[] | null> {
  const [verifikat, transfers] = await Promise.all([
    fetchEntriesWithAccountLines(supabase, companyId, {
      start: period.period_start,
      end: period.period_end,
      accounts: [...BAS_EQUITY_ACCOUNTS, ...ARETS_RESULTAT_ACCOUNTS],
      statuses: ['posted', 'reversed'],
      allLines: true,
    }),
    supabase.rpc('result_closing_entry_ids', { p_company_id: companyId, p_fiscal_period_id: period.id }),
  ])
  if (!verifikat) return null
  if (transfers.error) throw new Error(`result_closing_entry_ids failed: ${transfers.error.message}`)
  const leftOut = new Set<string>(Array.isArray(transfers.data) ? transfers.data.map(String) : [])
  const opening = new Set(
    verifikat
      .filter(({ id, source_type }) => id === period.opening_balance_entry_id || source_type === 'opening_balance')
      .map(({ id }) => id),
  )
  return verifikat
    .filter(({ id, reverses_id }) => !opening.has(id) && !(reverses_id && opening.has(reverses_id)))
    .map((entry) => ({ ...entry, leftOutOfPreClosing: leftOut.has(entry.id) }))
}

const books = ({ lines }: AccountLinesEntry, counts: (account: string) => boolean): boolean =>
  lines.some((line) => counts(line.account_number))

/** What the verifikat on 899x that both views hold put on eget kapital, credit-positive. */
function toEquityThroughAretsResultat(verifikat: readonly EquityVerifikat[]): number {
  return sumOre(
    verifikat
      .filter((entry) => !entry.leftOutOfPreClosing && books(entry, isAretsResultatAccount))
      .flatMap(({ lines }) => lines)
      .filter((line) => BAS_EQUITY_ACCOUNTS.includes(line.account_number))
      .map((line) => (Number(line.credit_amount) || 0) - (Number(line.debit_amount) || 0)),
  )
}

/**
 * The year's result as its verifikat on eget kapital tell it, credit-positive
 * (a profit > 0): what the resultatavslut put on `equityAccounts`, and what
 * left or never reached the income statement.
 *
 * The closing account can hold something else than årets resultat: last
 * year's that nobody moved on, or nothing, once this year's is moved on. The
 * form is right all the same when the result it reports is this amount, and
 * wrong when it is not: the tax booked on 8999 in place of 8910, a result
 * that went to a debt, a half-year's result moved in June.
 *
 * The resultatavslut goes through 899x, or straight from the result accounts
 * in a year without that. Beside a 899x transfer, a straight one that the
 * pre-closing view leaves out can be a cost corrected against eget kapital,
 * which the transfer has and the income statement lacks, so it is not counted.
 *
 * A straight one that the view holds has taken its amounts off the income
 * statement, also when the tax on them is in the same verifikat: income
 * debited and costs credited is a result, one of the two can be a correction.
 * What the closing account got against an account outside eget kapital is a
 * cost, a tax or an income that was never on it. A decided dividend is not,
 * nor is a move within eget kapital.
 */
export function resultMovedToEquity(
  verifikat: readonly EquityVerifikat[],
  { closingAccount, equityAccounts }: { closingAccount: string; equityAccounts: readonly string[] },
): number {
  const creditOn = (entries: readonly AccountLinesEntry[], counts: (account: string) => boolean): number =>
    sumOre(
      entries
        .flatMap(({ lines }) => lines)
        .filter((line) => counts(line.account_number))
        .map((line) => (Number(line.credit_amount) || 0) - (Number(line.debit_amount) || 0)),
    )
  const isOnTheRow = (account: string) => equityAccounts.includes(account)
  const isOutsideEquity = (account: string) =>
    !isResultatkonto(account) && !BAS_EQUITY_ACCOUNTS.includes(account) && account !== DECIDED_DIVIDEND
  const onClosingAccount = (entry: AccountLinesEntry) => books(entry, (account) => account === closingAccount)
  const movesAResult = (entry: AccountLinesEntry) =>
    creditOn([entry], isRevenueAccount) < 0 &&
    creditOn([entry], (account) => isResultatkonto(account) && !isRevenueAccount(account)) > 0

  const through899x = creditOn(verifikat.filter((entry) => books(entry, isAretsResultatAccount)), isOnTheRow)
  const others = verifikat.filter((entry) => !books(entry, isAretsResultatAccount))
  const straight = others.filter(
    (entry) => !books(entry, isOutsideEquity) || (movesAResult(entry) && !onClosingAccount(entry)),
  )
  const resultatavslut = isZeroOre(through899x)
    ? creditOn(straight.filter((entry) => entry.leftOutOfPreClosing), isOnTheRow)
    : through899x
  const takenOff = creditOn(straight.filter((entry) => !entry.leftOutOfPreClosing), isResultatkonto)
  const fromOutside = creditOn(
    others.filter((entry) => onClosingAccount(entry) && books(entry, isOutsideEquity)),
    isOnTheRow,
  )
  return sumOre([resultatavslut, -takenOff, fromOutside])
}

/**
 * Whether a verifikat that no view leaves out emptied the income statement
 * against eget kapital or 899x: the accounts it took to zero were booked with
 * more (`booked`) than all the others still hold (`left`). Null in other years.
 *
 * A credited sale and a cost moved to an asset take an account to zero too,
 * but not against eget kapital, and one that its storno undid took nothing.
 * Without `verifikat` every account at zero is counted, which is enough to
 * know that they have to be read.
 */
export function emptiedIncomeStatement(
  preClosingRows: readonly TrialBalanceRow[],
  verifikat: readonly AccountLinesEntry[] | null = null,
): { booked: number; left: number } | null {
  const reversed = new Set(verifikat?.map(({ reverses_id }) => reverses_id))
  const againstEquity =
    verifikat &&
    new Set(
      verifikat
        .filter(({ id, reverses_id }) => !reverses_id && !reversed.has(id))
        .flatMap(({ lines }) => lines.map((line) => line.account_number)),
    )
  const incomeStatement = preClosingRows
    .filter(({ account_number: account }) => isResultatkonto(account) && !isAretsResultatAccount(account))
    .map((row) => ({ ...row, left: Math.abs(roundOre(row.closing_debit - row.closing_credit)) }))
  const booked = sumOre(
    incomeStatement
      .filter((row) => row.left === 0 && (!againstEquity || againstEquity.has(row.account_number)))
      .map((row) => row.period_debit),
  )
  const left = sumOre(incomeStatement.map((row) => row.left))
  return booked > left ? { booked, left } : null
}
