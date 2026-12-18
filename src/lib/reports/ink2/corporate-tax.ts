/**
 * Bolagsskatt on a taxable result (IL 65 kap. 10 §), the one computation the
 * bokslut books (lib/bokslut/tax-provision/bolagsskatt-calculator) and the
 * INK2 declaration checks the booked tax against.
 */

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
 * Whether a booked tax is the bolagsskatt on this taxable result. The tax with
 * its öre dropped is, and so is the same tax rounded to the nearest krona:
 * that is what the bokslut itself booked until the öre were dropped
 * (2026-12). Such a provision is ours, 1 kr above at most, and the slutlig
 * skatt settles it, so it is never sent back for a storno. Any other amount is
 * a tax worked out on another base.
 */
export function isBolagsskattOn(bookedTax: number, taxableResult: number): boolean {
  return bookedTax === bolagsskattOn(taxableResult)
    || bookedTax === Math.round(taxableResultInWholeTens(taxableResult) * BOLAGSSKATT_RATE)
}
