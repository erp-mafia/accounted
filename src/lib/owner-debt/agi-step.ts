/**
 * Kontoförd ränta as a step before the arbetsgivardeklaration. The skatteavdrag
 * on interest credited in a month is declared in that month's AGI (HU FK492,
 * FK496), so with Ägarskuld turned on the month's credit is booked before the
 * declaration is made: else the AGI is filed without it and has to be
 * corrected afterwards (as 2026-11 was).
 *
 * The credit is dated the run's payment date when there is one (the run
 * page's step and the declaration of a run pass it): the interest is
 * credited on the day the salary is paid. Without one it runs to the end
 * of the month, or today while the month runs.
 *
 * The step is done when a kontoförd ränta is booked with a date in the month,
 * or when nothing would be credited (no interest since the last booked credit,
 * or a month before it). Read-only.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { computeOwnerDebt } from './view'
import { readOwnerDebtSettings } from './settings'
import type { CreditedAmount } from './credited-interest'

export interface OwnerInterestAgiStep {
  /** Ägarskuld is turned on for the company. */
  enabled: boolean
  /** Credits (and corrections) booked with a date in the month, as voucher references. */
  booked: string[]
  /** The credit still to book before the month's AGI; null when the step is done. */
  pending: (CreditedAmount & { from: string; through: string }) | null
}

function lastDayOfMonth(year: number, month: number): string {
  const d = new Date(Date.UTC(year, month, 0)).getUTCDate()
  return `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

export async function ownerInterestForAgiPeriod(
  supabase: SupabaseClient,
  companyId: string,
  year: number,
  month: number,
  today: string,
  creditDate?: string | null,
): Promise<OwnerInterestAgiStep> {
  const settings = await readOwnerDebtSettings(supabase, companyId)
  if (!settings?.enabled) return { enabled: false, booked: [], pending: null }
  const period = `${year}-${String(month).padStart(2, '0')}`
  const end = lastDayOfMonth(year, month)
  // Credited on the payment date, else at the end of the month (today while
  // the month runs). A payment date outside the month is not this month's.
  const through = creditDate && creditDate.slice(0, 7) === period ? creditDate : today < end ? today : end
  const { ledger, schedule, lastBooked } = await computeOwnerDebt(supabase, companyId, through, today)
  const booked = [...ledger.booked, ...ledger.corrections].filter((c) => c.date.slice(0, 7) === period).map((c) => c.ref)
  if (ledger.booked.some((c) => c.date.slice(0, 7) === period)) return { enabled: true, booked, pending: null }
  if (through < `${period}-01` || (lastBooked !== null && through <= lastBooked)) return { enabled: true, booked, pending: null }
  const last = schedule.periods[schedule.periods.length - 1]
  if (!last || last.booked !== null || last.through !== through || last.correct.gross <= 0) return { enabled: true, booked, pending: null }
  return { enabled: true, booked, pending: { ...last.correct, from: last.from, through } }
}
