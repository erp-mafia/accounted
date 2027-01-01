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
import { resolveCompanyEntityType, resultClosingAccounts, retainedResultAccount } from '@/lib/company/entity-type'
import { ORE_TOLERANCE } from '@/lib/bokslut/rounding'
import { fetchCarryEntries } from '@/lib/core/bookkeeping/prior-result-carry'
import { isDispositionSource, movedOffCarry, remainingCarry, type CarryEntry } from '@/lib/core/bookkeeping/prior-result-guard'
import { findNextPeriod } from '@/lib/core/bookkeeping/period-service'
import { roundOre } from '@/lib/money'
import { getOpeningBalances } from '@/lib/reports/opening-balances'
import { getNarrative } from './narrative-service'
import { isAgmRecorded } from './workflow-steps'

export interface AgmDecisionBooking {
  /** null: the books cannot tell, so nothing is said about it. */
  status: 'booked' | 'not_booked' | null
  /** Where the result waits for the stämma (AB 2098). */
  carry_account: string
  /** Balanserat resultat, where what is not paid out goes (AB 2091). */
  retained_account: string
}

export interface AgmDecisionBooks {
  /** Årets resultat (2099), the carry (2098) and balanserat resultat (2091). */
  accounts: { result: string; carry: string; retained: string }
  /** The year's ingående balans on the result account and on the carry, credit-positive. */
  opening: { result: number; carry: number }
  /** The year's posted entries with their lines on the three accounts. */
  entries: CarryEntry[]
  /** The dividend the stämma decided; null when it decided otherwise than proposed, so the amount is not known here. */
  dividend: number | null
}

/**
 * Read from the books of the year the stämma was held in. Booked: nothing of
 * the result is left on the result account or the carry, and a decided
 * dividend has left equity. An older result nobody disposed of may still lie
 * on the carry: it was there before this one, and is not this decision.
 */
export function agmDecisionBookingStatus({ accounts, opening, entries, dividend }: AgmDecisionBooks): AgmDecisionBooking['status'] {
  const moved = movedOffCarry(entries, accounts.result, [accounts.carry, accounts.retained], opening.result)

  // Credit less debit on one account over the year, the year-end machinery's own entries left out.
  const change = (account: string) =>
    entries
      .filter((entry) => isDispositionSource(entry.sourceType))
      .flatMap((entry) => entry.lines)
      .filter((line) => line.account_number === account)
      .reduce((sum, line) => sum + Number(line.credit_amount) - Number(line.debit_amount), 0)

  const carryChange = change(accounts.carry)
  const isZero = (amount: number) => Math.abs(roundOre(amount)) < ORE_TOLERANCE
  const carryCleared =
    isZero(opening.carry + carryChange) ||
    // Only a result that came in on the result account can be told from an older one already on the carry.
    (!isZero(opening.result) && isZero(carryChange))
  if (remainingCarry(opening.result, moved.net) !== 0 || !carryCleared) return 'not_booked'

  if (dividend === null) return null
  // What left the three accounts together: a dividend, to 2898 or straight to the bank.
  const paidOut = roundOre(-(moved.net + carryChange + change(accounts.retained)))
  return paidOut > dividend - ORE_TOLERANCE ? 'booked' : 'not_booked'
}

/**
 * The status for a fiscal year whose årsstämma is recorded. Null when the
 * form has no carry (the result closes straight into equity), or when the
 * stämma was held later than the year after, where the result has been
 * carried on once more.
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
  const answer = (status: AgmDecisionBooking['status']): AgmDecisionBooking => ({
    status,
    carry_account: carry,
    retained_account: retained,
  })

  const next = await findNextPeriod(supabase, companyId, fiscalPeriodId)
  // No year to book in yet, so it is not booked.
  if (!next) return answer('not_booked')
  if (narrative.agm_date > next.period_end) return answer(null)

  const [{ balances }, entries] = await Promise.all([
    getOpeningBalances(supabase, companyId, next),
    fetchCarryEntries(supabase, companyId, next.id, [result, carry, retained]),
  ])
  const openingOf = (account: string) => {
    const balance = balances.get(account)
    return balance ? roundOre(balance.credit - balance.debit) : 0
  }
  return answer(
    agmDecisionBookingStatus({
      accounts: { result, carry, retained },
      opening: { result: openingOf(result), carry: openingOf(carry) },
      entries,
      dividend: narrative.agm_disposition_outcome === 'proposal_approved' ? (narrative.proposed_dividend ?? 0) : null,
    }),
  )
}
