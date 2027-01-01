/**
 * Whether the årsstämma's decision on the year's result is in the books: what
 * the row "Bokför stämmans beslut" of Lämna in shows.
 *
 * The stämma decides on the year's profit or loss (ABL 7 kap. 11 § p. 2) in
 * the year after. By then the result stands on the form's carry account (AB
 * 2098), moved there from årets resultat (2099) at the year start; the
 * decision moves it on to balanserat resultat (2091) and a dividend out of
 * equity (swedish-year-end-closing, closing-process.md, AB equity flow). So
 * the books say when it is done, whoever booked it and however.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchLinesByEntryIds } from '@/lib/bookkeeping/entry-lines'
import { DECIDED_FROM_ACCOUNTS } from '@/lib/bookkeeping/result-account-ranges'
import { resolveCompanyEntityType, resultClosingAccounts, retainedResultAccount } from '@/lib/company/entity-type'
import { ORE_TOLERANCE } from '@/lib/bokslut/rounding'
import { fetchCarryEntries, type FetchedCarryEntry } from '@/lib/core/bookkeeping/prior-result-carry'
import { isDispositionSource, movedOffCarry, remainingCarry } from '@/lib/core/bookkeeping/prior-result-guard'
import { findNextPeriod } from '@/lib/core/bookkeeping/period-service'
import { roundOre } from '@/lib/money'
import { getOpeningBalances } from '@/lib/reports/opening-balances'
import { getNarrative } from './narrative-service'
import { isAgmRecorded } from './workflow-steps'

export interface AgmDecisionBooking {
  /** null: the books cannot tell, so nothing is said about it. */
  status: 'booked' | 'not_booked' | null
  /** Where the result waits: the carry (AB 2098), or årets resultat (2099) while it has not been moved there. */
  from_account: string
  /** Balanserat resultat, where what is not paid out goes (AB 2091). */
  retained_account: string
  /** The decided dividend is booked, or none was decided: what is left to book is a move within equity. */
  dividend_booked: boolean
}

export interface AgmDecisionBooks {
  /** Årets resultat (2099), the carry (2098) and balanserat resultat (2091). */
  accounts: { result: string; carry: string; retained: string }
  /** The year's ingående balans on the result account and on the carry, credit-positive. */
  opening: { result: number; carry: number }
  /** The year's posted entries on fritt eget kapital, with every line they have. */
  entries: FetchedCarryEntry[]
  agmDate: string
  /** The dividend the stämma decided; null when it decided otherwise than proposed, so the amount is not known here. */
  dividend: number | null
}

type Line = FetchedCarryEntry['lines'][number]

/** Credit less debit on the accounts that count. */
const credited = (lines: Line[], counts: (account: string) => boolean) =>
  lines
    .filter((line) => counts(line.account_number))
    .reduce((sum, line) => sum + Number(line.credit_amount) - Number(line.debit_amount), 0)

/**
 * What an entry takes out of fritt eget kapital to the owners: to a debt to
 * them (28xx: 2898, or 2893 when it is settled against their loan) or paid
 * straight from an asset. A move within equity, a fondemission for example,
 * takes nothing out. A decision undone by hand (D 2898 / K 2098) is negative;
 * money put in is not, it is a contribution or a correction.
 */
function takenOut(lines: Line[]): number {
  const fromEquity = -credited(lines, (account) => DECIDED_FROM_ACCOUNTS.includes(account))
  const owed = credited(lines, (account) => account.startsWith('28'))
  if (fromEquity < 0) return Math.max(fromEquity, Math.min(0, owed))
  return Math.max(0, Math.min(fromEquity, owed + credited(lines, (account) => account.startsWith('1'))))
}

/**
 * Read from the books of the year the stämma was held in. Booked: nothing of
 * the result is left on the result account or the carry, and a decided
 * dividend has left equity. An older result nobody disposed of may still lie
 * on the carry: it was there before this one, and is not this decision.
 */
export function agmDecisionBookingStatus({
  accounts,
  opening,
  entries,
  agmDate,
  dividend,
}: AgmDecisionBooks): Omit<AgmDecisionBooking, 'retained_account'> {
  // Behind a lock a corrected entry stays posted beside its storno (correctEntry): the two cancel out.
  const reversed = new Set(entries.map((entry) => entry.reversesId))
  const standing = entries.filter((entry) => isDispositionSource(entry.sourceType) && !reversed.has(entry.id))

  // What moves the result off årets resultat: the omföring, a move to the carry or balanserat resultat, a dividend.
  const disposes = ({ sourceType, lines }: FetchedCarryEntry) =>
    sourceType === 'result_appropriation' ||
    takenOut(lines) !== 0 ||
    lines.some((line) => line.account_number === accounts.carry || line.account_number === accounts.retained)
  const dispositions = standing.filter(disposes)
  const moved = movedOffCarry(
    dispositions,
    accounts.result,
    dispositions.flatMap((entry) => entry.lines.map((line) => line.account_number)),
    opening.result,
  )
  // The årsredovisning is in whole kronor, and so is a decision booked from it: the öre left are not waiting for one.
  const isMoved = (left: number) => Math.abs(roundOre(left)) < 1
  const onResultAccount = !isMoved(remainingCarry(opening.result, moved.net))
  const carryChange = credited(standing.flatMap((entry) => entry.lines), (account) => account === accounts.carry)
  const isZero = (amount: number) => Math.abs(roundOre(amount)) < ORE_TOLERANCE
  const carryCleared =
    isMoved(opening.carry + carryChange) ||
    // Only a result that came in on the result account can be told from an older one already on the carry.
    (!isZero(opening.result) && isMoved(carryChange))

  const taken = (from: FetchedCarryEntry[]) => roundOre(from.reduce((sum, entry) => sum + takenOut(entry.lines), 0))
  const sinceAgm = taken(standing.filter((entry) => entry.date >= agmDate))
  // Of an amount that is not known, any dividend booked since the stämma is taken for it.
  const covers = (amount: number) => (dividend === null ? amount > 0 : dividend === 0 || amount > dividend - ORE_TOLERANCE)

  const status = (): AgmDecisionBooking['status'] => {
    if (onResultAccount || !carryCleared) return 'not_booked'
    if (dividend === null) return null
    if (covers(sinceAgm)) return 'booked'
    // As much left equity before the stämma: this dividend dated too early, or another one.
    return covers(taken(standing)) ? null : 'not_booked'
  }
  return { status: status(), from_account: onResultAccount ? accounts.result : accounts.carry, dividend_booked: covers(sinceAgm) }
}

/**
 * The status for a fiscal year whose årsstämma is recorded. Null when the
 * form has no carry (the result closes straight into equity). The status is
 * null when the year after can no longer take the booking: the stämma was held
 * later than that year, or it is closed with the decision not in it, and the
 * result has been carried on once more.
 */
export async function agmDecisionBooking(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<AgmDecisionBooking | null> {
  const narrative = await getNarrative(supabase, companyId, fiscalPeriodId)
  if (!narrative?.agm_date || !isAgmRecorded(narrative)) return null

  const entityType = await resolveCompanyEntityType(supabase, companyId)
  const { closing: result, priorYearCarry: carry } = resultClosingAccounts(entityType)
  if (!carry) return null
  const retained = retainedResultAccount(entityType)
  const dividend = narrative.agm_disposition_outcome === 'proposal_approved' ? (narrative.proposed_dividend ?? 0) : null
  const unread = (status: AgmDecisionBooking['status']): AgmDecisionBooking => ({
    status,
    from_account: carry,
    retained_account: retained,
    dividend_booked: dividend === 0,
  })

  const next = await findNextPeriod(supabase, companyId, fiscalPeriodId)
  // No year to book in yet, so it is not booked.
  if (!next) return unread('not_booked')
  if (narrative.agm_date > next.period_end) return unread(null)

  const [{ balances }, found] = await Promise.all([
    getOpeningBalances(supabase, companyId, next),
    fetchCarryEntries(supabase, companyId, next.id, [...new Set([result, carry, retained, ...DECIDED_FROM_ACCOUNTS])]),
  ])
  // The few entries on those accounts, whole: where the money went says what each of them is.
  const lines = await fetchLinesByEntryIds<Line & { id: string; journal_entry_id: string }>(
    supabase,
    found.map((entry) => entry.id),
    'journal_entry_id, account_number, debit_amount, credit_amount',
  )
  const entries = found.map((entry) => ({ ...entry, lines: lines.filter((line) => line.journal_entry_id === entry.id) }))
  const openingOf = (account: string) => {
    const balance = balances.get(account)
    return balance ? roundOre(balance.credit - balance.debit) : 0
  }
  const read = agmDecisionBookingStatus({
    accounts: { result, carry, retained },
    opening: { result: openingOf(result), carry: openingOf(carry) },
    entries,
    agmDate: narrative.agm_date,
    dividend,
  })
  return {
    ...read,
    status: read.status === 'not_booked' && next.is_closed ? null : read.status,
    retained_account: retained,
  }
}
