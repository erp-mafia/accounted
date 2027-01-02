/**
 * Bolagsskatt on a taxable result (IL 65 kap. 10 §), the one computation the
 * bokslut books (lib/bokslut/tax-provision/bolagsskatt-calculator) and the
 * INK2 declaration checks the booked tax against.
 */

import { wholeKronaPercentage } from '@/lib/money'

/** 20,6 % since beskattningsår starting 2021-01-01. */
export const BOLAGSSKATT_RATE = 0.206

/**
 * The taxable result rounded down to a whole 10 SEK before the rate is
 * applied (IL 1 kap. 7 §); a loss or zero result is 0.
 */
export function taxableResultInWholeTens(taxableResult: number): number {
  return Math.floor(Math.max(0, taxableResult) / 10) * 10
}

/**
 * The rate in per mille (206). A base in whole tens of kronor times it is the
 * tax in whole öre, exactly: no float product to round.
 */
const RATE_PER_MILLE = Math.round(BOLAGSSKATT_RATE * 1000)

/**
 * Bolagsskatt in whole kronor on a taxable result, with the öre dropped:
 * "Belopp som avser skatt eller avgift enligt skatteförfarandelagen
 * (2011:1244) ska anges i hela krontal så att öretal faller bort"
 * (skatteförfarandeförordningen 22 kap. 1 §). 90 460 kr gives 18 634 kr,
 * not 18 635 kr.
 */
export function bolagsskattOn(taxableResult: number): number {
  const taxInOre = (taxableResultInWholeTens(taxableResult) / 10) * RATE_PER_MILLE
  return (taxInOre - (taxInOre % 100)) / 100
}

/**
 * The skattereduktion a gåva underlag gives (IL 67 kap., SFS 2025:1361):
 * "20,6 procent multiplicerat med underlaget för skattereduktionen"
 * (Skatteverket, Skattereduktion för juridisk person som ger gåvor), in whole
 * kronor with the öre dropped like the tax it is set off against. Which
 * underlag a räkenskapsår claims is ./gift-reduction's.
 */
export function giftReductionOn(underlag: number): number {
  return wholeKronaPercentage(Math.max(0, underlag), BOLAGSSKATT_RATE * 100)
}

export interface BolagsskattAfterGift {
  /** Bolagsskatt on the taxable result, before the reduction. */
  before: number
  /** What of the reduction the tax takes: never more than the tax. */
  reduction: number
  /** The tax to book. */
  tax: number
}

/**
 * Bolagsskatt less the skattereduktion för gåva. It is set off against the
 * statliga inkomstskatten, so it stops at the tax: what a year cannot use "får
 * det inte tillgodoräknas det följande beskattningsåret" (Skatteverket).
 */
export function bolagsskattAfterGift(taxableResult: number, giftUnderlag: number): BolagsskattAfterGift {
  const before = bolagsskattOn(taxableResult)
  const reduction = Math.min(before, giftReductionOn(giftUnderlag))
  return { before, reduction, tax: before - reduction }
}

/**
 * Whether a booked tax is the bolagsskatt on this taxable result. The tax with
 * its öre dropped is, and so is the same tax rounded to the nearest krona:
 * that is what the bokslut itself booked until the öre were dropped
 * (2026-12). Such a provision is ours, 1 kr above at most, and the slutlig
 * skatt settles it, so it is never sent back for a storno. Any other amount is
 * a tax worked out on another base.
 *
 * With a skattereduktion för gåva it is the tax after it. Skatteverket states
 * no rounding for the reduction, so one booked by hand in öre, or rounded up
 * to the krona, is that tax too: 1 kr less at most.
 */
export function isBolagsskattOn(bookedTax: number, taxableResult: number, giftUnderlag = 0): boolean {
  const dropped = bolagsskattOn(taxableResult)
  const nearest = Math.round(taxableResultInWholeTens(taxableResult) * BOLAGSSKATT_RATE)
  const reduction = giftReductionOn(giftUnderlag)
  if (reduction === 0) return bookedTax === dropped || bookedTax === nearest
  return bookedTax >= Math.max(0, dropped - reduction - 1) && bookedTax <= Math.max(0, nearest - reduction)
}
