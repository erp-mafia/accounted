import { roundOre, sumOre } from '@/lib/money'
import type { TrialBalanceRow } from '@/types'
import { cohortYearFromAccount } from './periodiseringsfond-cohort'
import { fondMovementsFromTrialBalance } from './periodiseringsfond-uppraekning'

/**
 * The most a company may set aside to a periodiseringsfond: "Juridiska
 * personer får dra av högst ett belopp som motsvarar 25 procent av överskottet
 * av näringsverksamheten före avdraget" (IL 30 kap. 5 §). The bokslut proposes
 * the avsättning by it and holds a booked one against it
 * (lib/bokslut/reserves/periodiseringsfond-service, dispositions-proposal-builder),
 * and the INK2 declaration checks punkt 3.22 against it. An enskild firma's
 * 30 % is NE's and is not booked.
 */

export const PFOND_AB_RATE = 0.25
export const PFOND_AB_RATE_PCT = '25 %'

/**
 * What the year has set aside, from its trial balance rows.
 *
 * `deducted` is what the cap is on: the cost on the accounts that the
 * periodiseringsfonder have on the result (BAS 8810-8819), less what was taken
 * back from it, and before a returned fond it was booked net with.
 *
 * `booked` is that, or the growth of the year's own fond when no avsättning
 * shows on the result: the cost is on another account, or the fond was taken
 * over. The step does not propose one beside it.
 */
export function yearsAvsattning(
  rows: readonly TrialBalanceRow[],
  fiscalYear: number,
): { booked: number; deducted: number } {
  const onResult = rows
    .filter((row) => row.account_number.startsWith('881'))
    .map((row) => row.closing_debit - row.closing_credit)
  const cost = sumOre(onResult.map((net) => Math.max(0, net)))
  const income = sumOre(onResult.map((net) => Math.max(0, -net)))

  const credited = new Set(rows.filter((row) => row.period_credit > 0).map((row) => row.account_number))
  const fonder = fondMovementsFromTrialBalance(rows).map(({ accountNumber, opening, closing }) => {
    const year = cohortYearFromAccount(accountNumber)
    return {
      // 2125 and its "nr 2" twin 2135 name 2025, 2110 names no year.
      names: year === null ? 'no year' : year % 10 === fiscalYear % 10 ? 'this year' : 'another year',
      // An older fond on an account that took one in this year: returned, it does not show as a fall.
      underNew: credited.has(accountNumber) ? Math.max(0, opening) : 0,
      growth: Math.max(0, closing) - Math.max(0, opening),
    }
  })
  const fell = sumOre(fonder.map((fond) => Math.max(0, -fond.growth)))
  const grew = (names: string[]) =>
    sumOre(fonder.map((fond) => (names.includes(fond.names) ? Math.max(0, fond.growth) : 0)))
  const newFond = grew(['this year', 'no year'])

  // An income beyond what the older fonder gave, and missing in the new one.
  const takenBack = Math.max(0, Math.min(
    sumOre([income, -fell, ...fonder.map((fond) => -fond.underNew)]),
    sumOre([cost, -newFond]),
  ))
  // Beside the year's own fond, one that grew without naming a year is an older one that was moved.
  const beforeReturn = Math.min(grew(['this year']) || newFond, sumOre([cost, -income, fell]))
  const deducted = Math.max(sumOre([cost, -takenBack]), beforeReturn)
  return { booked: deducted || grew(['this year']), deducted }
}

/** The cap in whole kronor, never above the 25 %; 0 without an överskott. */
export function maxAvsattning(overskottBeforeAvdrag: number): number {
  return Math.floor(Math.max(0, roundOre(overskottBeforeAvdrag)) * PFOND_AB_RATE)
}

/** Over the cap by this much is rounding (the declaration's rows drop their öre), not an avdrag to correct. */
const ROUNDING_KR = 3

/**
 * The cap when an avsättning on the books is above it, null while it is not.
 * The överskott can fall after the avsättning is booked, and one booked by
 * hand was never held to the cap.
 */
export function exceededAvsattningCap(avsattning: number, overskottBeforeAvdrag: number): number | null {
  const max = maxAvsattning(overskottBeforeAvdrag)
  return avsattning - max > ROUNDING_KR ? max : null
}
