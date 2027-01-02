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

/** The least a juridisk person's gåva is at one gåvotillfälle (IL 67 kap. 21 §): an underlag below it holds none. */
const GAVA_MIN_KR = 2_000

/**
 * A juridisk person's skattereduktion for gåvor on the underlag in INK2 1.16,
 * off `tax`: the underlag times the bolagsskatt rate (IL 67 kap. 26 a §), "i
 * hela krontal så att öretal faller bort" (IL 67 kap. 1 §). Never more than
 * the tax: "Skattereduktion för en juridisk person ska räknas av endast mot
 * statlig inkomstskatt" (IL 67 kap. 2 §), and what is not used is not carried
 * to the next year.
 */
export function gavaSkattereduktion(gavaUnderlag: number, tax: number): number {
  if (gavaUnderlag < GAVA_MIN_KR) return 0
  return Math.min(tax, Math.floor((Math.trunc(gavaUnderlag) * RATE_PER_MILLE) / 1000))
}

/**
 * The year's bolagsskatt after the skattereduktion for gåvor: what the year's
 * tax cost is. A skattereduktion lowers it ("ska bidrag i form av
 * skattereduktioner minska årets skattekostnad", BFNAR 2016:10, the comment on
 * Skatt på årets resultat in chapter 4; K3 29.9 values the tax at the likely
 * amount under the tax rules in force).
 */
export function bolagsskattAfterGava(taxableResult: number, gavaUnderlag: number): number {
  const tax = bolagsskattOn(taxableResult)
  return tax - gavaSkattereduktion(gavaUnderlag, tax)
}

/**
 * Whether a booked tax is the bolagsskatt on this taxable result. The tax with
 * its öre dropped is, and so is the same tax rounded to the nearest krona:
 * that is what the bokslut itself booked until the öre were dropped
 * (2026-12). Such a provision is ours, 1 kr above at most, and the slutlig
 * skatt settles it, so it is never sent back for a storno. Any other amount is
 * a tax worked out on another base.
 *
 * With an underlag for gåvor the tax is the one after the reduction. It was
 * worked out by hand until the bokslut took the reduction (2027-01), from two
 * amounts that can each be rounded either way: within 1 kr is the same tax.
 */
export function isBolagsskattOn(bookedTax: number, taxableResult: number, gavaUnderlag = 0): boolean {
  if (gavaSkattereduktion(gavaUnderlag, bolagsskattOn(taxableResult)) > 0) return Math.abs(bookedTax - bolagsskattAfterGava(taxableResult, gavaUnderlag)) <= 1
  return bookedTax === bolagsskattOn(taxableResult)
    || bookedTax === Math.round(taxableResultInWholeTens(taxableResult) * BOLAGSSKATT_RATE)
}
