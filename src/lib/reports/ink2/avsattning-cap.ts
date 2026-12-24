import { roundOre, sumOre } from '@/lib/money'
import type { TrialBalanceRow } from '@/types'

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
 * What the year has set aside, from its trial balance rows: the cost on 8811,
 * or on the group account 8810, the accounts INK2R 3.22 files. The cap is on
 * the avdrag, not on a fond account: the fond can stand on another account
 * than the year's, and one taken over (IL 30 kap. 11-14 §§) was never an avdrag
 * here.
 */
export function yearsAvsattning(rows: readonly TrialBalanceRow[]): number {
  const cost = (account: string) =>
    sumOre(rows.filter((row) => row.account_number === account).map((row) => row.closing_debit - row.closing_credit))
  return sumOre([Math.max(0, cost('8811')), Math.max(0, cost('8810'))])
}

/** The cap in whole kronor, never above the 25 %; 0 without an överskott. */
export function maxAvsattning(overskottBeforeAvdrag: number): number {
  return Math.floor(Math.max(0, Math.floor(roundOre(overskottBeforeAvdrag))) * PFOND_AB_RATE)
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
