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

/** Whether a fond account names the year: 2125 and its "nr 2" twin 2135 name 2025. */
const namesYear = (accountNumber: string, fiscalYear: number) =>
  (cohortYearFromAccount(accountNumber) ?? NaN) % 10 === fiscalYear % 10

/**
 * What the year has set aside, from its trial balance rows.
 *
 * `deducted` is what the cap is on: the cost on 8811, or on the group account
 * 8810, the accounts INK2R 3.22 files, on whichever fond account it stands.
 * When the year's own fond has grown by less, the rest was taken back from it
 * (on 8819) and is no avdrag.
 *
 * `booked` is that, or the growth of the year's own fond when neither account
 * has a cost: the avsättning was booked net with a returned fond, or on a cost
 * account of the company's own. It is not to be made twice.
 */
export function yearsAvsattning(
  rows: readonly TrialBalanceRow[],
  fiscalYear: number,
): { booked: number; deducted: number } {
  const cost = (account: string) =>
    sumOre(rows.filter((row) => row.account_number === account).map((row) => row.closing_debit - row.closing_credit))
  const onResult = sumOre([Math.max(0, cost('8811')), Math.max(0, cost('8810'))])
  const inFond = sumOre(
    fondMovementsFromTrialBalance(rows)
      .filter(({ accountNumber }) => namesYear(accountNumber, fiscalYear))
      .map(({ opening, closing }) => Math.max(0, closing - Math.max(0, opening))),
  )
  const deducted = inFond > 0 ? Math.min(onResult, inFond) : onResult
  return { booked: deducted || inFond, deducted }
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
