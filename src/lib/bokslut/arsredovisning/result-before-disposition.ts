import type { SupabaseClient } from '@supabase/supabase-js'
import { isAretsResultatAccount, isResultatkonto } from '@/lib/bookkeeping/bas-data/result-accounts'
import { resultClosingAccounts, retainedResultAccount, type ResultClosingAccounts } from '@/lib/company/entity-type'
import { equalOre, isZeroOre, roundOre, sumOre } from '@/lib/money'
import type { EntityType, TrialBalanceRow } from '@/types'
import { loadEquityEntries, type EquityEntry, type ReportEquityYear } from './equity-specification'

/**
 * A finished year whose books moved the year's result on to balanserat
 * resultat on the closing day itself: the previous system booked
 * 8999 / 2099 and 2099 / 2098 / 2091 on the last day of the year, in one
 * verifikat or several, or closed 8999 straight against 2098 or 2091. The
 * books then end the year with nothing on the årets resultat account.
 *
 * The year's årsredovisning does not read that way. Årets resultat is a post
 * of its own under fritt eget kapital (ÅRL 3 kap. 10 a and 10 b §§), and what
 * becomes of it is the stämma's decision, taken later on that balance sheet
 * (ABL 7 kap. 11 §). The comparison column gives the amount of the
 * corresponding post (ÅRL 3 kap. 5 §), so the next year's årsredovisning reads
 * the year with the result back on the closing account, and the disposition
 * as a movement of the next year. Nothing is booked.
 *
 * Only the year's closing is read this way, not its own ingående balans. A
 * verifikat that zeroes the result accounts themselves and moves the result
 * on in one is not read: the year then has no resultaträkning to check it
 * against (result_closing_entry_ids does not know that shape either).
 */
export interface ResultBeforeDisposition {
  /** The year's trial balances with the result on the closing account. */
  pair: ComparisonPair
  /** What the books moved on of the year's result, credit-positive (a profit > 0). */
  moved: number
  /** The verifikat that moved it, as the reader finds them in the books. */
  vouchers: string[]
  /** The year's verifikat as the pair reads them: those that moved the result bring it to the closing account only. */
  readEntries: (entries: EquityEntry[]) => EquityEntry[]
  /** The next year for its equity table: it opens on the year as the pair reads it, and disposes of what was moved. */
  nextYear: (year: Pick<ReportEquityYear, 'period' | 'tbRows'>) => ReportEquityYear
}

/** A TrialBalancePair, with the rows generateTrialBalance gives. */
export interface ComparisonPair {
  full: TrialBalanceRow[]
  preClosing: TrialBalanceRow[]
}

interface ResultAccounts extends ResultClosingAccounts {
  priorYearCarry: string
  retained: string
}

/** Null for a form that closes straight into its equity account: it has no årets resultat to move on. */
function resultAccountsOf(entityType: EntityType): ResultAccounts | null {
  const { closing, closingName, priorYearCarry } = resultClosingAccounts(entityType)
  return priorYearCarry ? { closing, closingName, priorYearCarry, retained: retainedResultAccount(entityType) } : null
}

const netCredit = (row: TrialBalanceRow) => roundOre(row.closing_credit - row.closing_debit)

/**
 * The year's result when its closing account does not hold it although the
 * result accounts were closed, else null. Read from the trial balances alone,
 * so a year that closed as usual costs no further read.
 */
function resultMissingFromClosingAccount(pair: ComparisonPair, accounts: ResultAccounts): number | null {
  const isResult = (row: TrialBalanceRow) => isResultatkonto(row.account_number)
  if (!isZeroOre(sumOre(pair.full.filter(isResult).map(netCredit)))) return null
  const result = sumOre(
    pair.preClosing.filter((row) => isResult(row) && !isAretsResultatAccount(row.account_number)).map(netCredit),
  )
  const held = sumOre(pair.full.filter((row) => row.account_number === accounts.closing).map(netCredit))
  return isZeroOre(result) || equalOre(held, result) ? null : result
}

/** The row with `credit` more on its credit side, booked in the year. */
function withCredit(row: TrialBalanceRow, credit: number): TrialBalanceRow {
  const closing = roundOre(netCredit(row) + credit)
  const period = roundOre(row.period_credit - row.period_debit + credit)
  return {
    ...row,
    period_debit: Math.max(-period, 0),
    period_credit: Math.max(period, 0),
    closing_debit: Math.max(-closing, 0),
    closing_credit: Math.max(closing, 0),
  }
}

/**
 * The year read with its result on the closing account, from the verifikat
 * dated on its last day (`closingDay`). Only a verifikat that touches nothing
 * but årets resultat (8990-8999), the closing account, the carry account and
 * the retained account, and touches one of the first two, is read that way.
 * When these equity accounts also met another balance sheet account that day
 * (a dividend, a reserve), in the same verifikat or another, the books say
 * more than a disposition of the result, and the year is read as booked. Null
 * too unless taking the moves back leaves exactly the income statement's
 * result, to the öre, on the closing account: a comparison figure is never
 * adjusted on a guess.
 */
export function resultBeforeDisposition(
  pair: ComparisonPair,
  closingDay: readonly EquityEntry[],
  entityType: EntityType,
): ResultBeforeDisposition | null {
  const accounts = resultAccountsOf(entityType)
  const result = accounts && resultMissingFromClosingAccount(pair, accounts)
  if (!accounts || result === null) return null
  const { closing, priorYearCarry, retained } = accounts
  const isCarried = (account: string) => account === priorYearCarry || account === retained

  // A storno and what it reverses cancel out: neither closed the year.
  const reversed = new Set(closingDay.flatMap((entry) => (entry.reverses_id ? [entry.reverses_id] : [])))
  const standing = closingDay
    .filter((entry) => !entry.reverses_id && !reversed.has(entry.id))
    .map((entry) => ({
      entry,
      accounts: entry.lines.filter((line) => !isZeroOre(line.debit) || !isZeroOre(line.credit)).map((line) => line.account_number),
    }))
  const isEquity = (account: string) => account === closing || isCarried(account)
  if (standing.some((day) => day.accounts.some(isEquity) && day.accounts.some((a) => !isEquity(a) && !isResultatkonto(a)))) return null
  const moving = standing
    .filter(
      (day) =>
        day.accounts.every((account) => isAretsResultatAccount(account) || isEquity(account))
        && day.accounts.some((account) => isAretsResultatAccount(account) || account === closing)
        && day.accounts.some(isCarried),
    )
    .map((day) => day.entry)
  const movedOn = new Map<string, number>()
  for (const line of moving.flatMap((entry) => entry.lines)) {
    if (!isCarried(line.account_number)) continue
    movedOn.set(line.account_number, roundOre((movedOn.get(line.account_number) ?? 0) + line.credit - line.debit))
  }
  const total = sumOre([...movedOn.values()])
  const held = sumOre(pair.full.filter((row) => row.account_number === closing).map(netCredit))
  if (isZeroOre(total) || !equalOre(roundOre(held + total), result)) return null

  const credits = new Map([...[...movedOn].map(([account, amount]): [string, number] => [account, -amount]), [closing, total]])
  const rows = pair.full.some((row) => row.account_number === closing)
    ? pair.full
    : [
        ...pair.full,
        {
          account_number: closing,
          account_name: accounts.closingName,
          account_class: Number(closing[0]),
          opening_debit: 0,
          opening_credit: 0,
          period_debit: 0,
          period_credit: 0,
          closing_debit: 0,
          closing_credit: 0,
        },
      ]
  const ids = new Set(moving.map((entry) => entry.id))
  return {
    pair: {
      ...pair,
      full: rows
        .map((row) => {
          const credit = credits.get(row.account_number)
          return credit === undefined ? row : withCredit(row, credit)
        })
        .sort((a, b) => a.account_number.localeCompare(b.account_number)),
    },
    moved: total,
    vouchers: moving.map((entry) => entry.voucher ?? entry.id),
    // The kind is recorded, so a choice saved on the verifikat while the year was read as booked does not replace it.
    readEntries: (entries) =>
      entries.map((entry) =>
        ids.has(entry.id)
          ? {
              ...entry,
              recorded_kind: 'arets_resultat',
              lines: entry.lines.map((line) => (isCarried(line.account_number) ? { ...line, account_number: closing } : line)),
            }
          : entry,
      ),
    nextYear: (year) => {
      const opened = sumOre(
        year.tbRows.filter((row) => row.account_number === closing).map((row) => roundOre(row.opening_credit - row.opening_debit)),
      )
      // Books that open on another balance than the year closed with have booked their own ingående balans: read as booked.
      return equalOre(opened, held) ? { ...year, ...dispositionAtOpening(year, total, closing, retained) } : year
    },
  }
}

/** The year opening with `amount` still on the closing account, and the disposition that moves it to the retained account. */
function dispositionAtOpening(
  year: Pick<ReportEquityYear, 'period' | 'tbRows'>,
  amount: number,
  closing: string,
  retained: string,
): Pick<ReportEquityYear, 'tbRows' | 'readEntries'> {
  const opening = (account_number: string, credit: number) => ({
    account_number,
    opening_debit: Math.max(-credit, 0),
    opening_credit: Math.max(credit, 0),
    closing_debit: 0,
    closing_credit: 0,
  })
  const line = (account_number: string, credit: number) => ({
    account_number,
    debit: Math.max(-credit, 0),
    credit: Math.max(credit, 0),
  })
  const disposition: EquityEntry = {
    id: `disposition:${year.period.id}`,
    voucher: null,
    entry_date: year.period.period_start,
    description: null,
    source_type: null,
    reverses_id: null,
    lines: [line(closing, -amount), line(retained, amount)],
  }
  return {
    tbRows: [...year.tbRows, opening(closing, amount), opening(retained, -amount)],
    readEntries: (entries) => [...entries, disposition],
  }
}

/** resultBeforeDisposition over the books: reads the last day's verifikat only when the closing account lacks the result. */
export async function loadResultBeforeDisposition(
  supabase: SupabaseClient,
  companyId: string,
  period: { id: string; period_end: string },
  pair: ComparisonPair,
  entityType: EntityType,
): Promise<ResultBeforeDisposition | null> {
  const accounts = resultAccountsOf(entityType)
  if (!accounts || resultMissingFromClosingAccount(pair, accounts) === null) return null
  const closingDay = await loadEquityEntries(
    supabase,
    companyId,
    { id: period.id, name: '', period_start: period.period_end, period_end: period.period_end, opening_balance_entry_id: null },
    [accounts.closing, accounts.priorYearCarry, accounts.retained],
  )
  return resultBeforeDisposition(pair, closingDay, entityType)
}
