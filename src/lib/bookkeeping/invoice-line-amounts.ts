import { netVat } from '@/lib/bookkeeping/gross-split'
import { equalOre, multiplyDivideOre, multiplyOre, roundDecimals, roundOre } from '@/lib/money'

/**
 * Shared per-line amount math for invoice items with an optional percentage
 * discount (rabatt i procent per artikelrad).
 *
 * The formula set is deliberately exact in öre so every surface (editor
 * preview, build-invoice-write, staged-operation commit, PDF, Peppol BG-27
 * line allowance) agrees to the öre:
 *
 *   gross    = multiplyOre(quantity, unit_price)
 *   discount = multiplyDivideOre(gross, discount_percent, 100)
 *   net      = roundOre(gross - discount)
 *   vat      = netVat(net, vat_rate / 100)           (computeLineVat)
 *
 * `net` is what is stored as invoice_items.line_total and what VAT is
 * computed on (the discount reduces the beskattningsunderlag, ML 8 kap 13 §).
 * Both products are taken on the decimals the numbers are written with, as
 * PostgreSQL's round(a * b, 2) would: the float product of 33,33 × 11,5 is
 * 383,29499…, while the line is exactly 383,295 kr and rounds to 383,30.
 * Because `discount` is rounded before the subtraction, gross - discount is
 * exact 2-decimal arithmetic and the UBL line check
 * LineExtensionAmount = base - allowance holds without a tolerance.
 *
 * A line with no discount is rounded to öre the same way: net =
 * multiplyOre(quantity, unit_price). It used to keep the raw product, so a
 * three-decimal unit price stored a line_total with a third decimal and a
 * header total a fraction of an öre off, which no payment could match
 * (agent feedback seq 965009). The Peppol LINE_TOTAL_MISMATCH check compares öre-rounded values,
 * so lines stored either way still pass it.
 */
export interface LineAmounts {
  /** Line amount before discount, rounded to öre. */
  gross: number
  /** Discount amount in invoice currency (0 when no discount). */
  discount: number
  /** Line amount after discount: what line_total stores and VAT applies to. */
  net: number
}

/** True when the value is a discount that actually changes the line. */
export function hasLineDiscount(discountPercent: number | null | undefined): boolean {
  return typeof discountPercent === 'number' && discountPercent > 0
}

export function computeLineAmounts(
  quantity: number,
  unitPrice: number,
  discountPercent?: number | null,
): LineAmounts {
  const gross = multiplyOre(quantity || 0, unitPrice || 0)
  if (!hasLineDiscount(discountPercent)) {
    return { gross, discount: 0, net: gross }
  }
  const discount = multiplyDivideOre(gross, discountPercent as number, 100)
  return { gross, discount, net: roundOre(gross - discount) }
}

/**
 * The amounts of a STORED line: the ones whose net is its line_total, for a
 * reader that checks or renders a row already saved (the Peppol line check
 * and its BG-27 allowance). A row saved before the products were taken on
 * their decimals holds gross = roundOre(quantity × unit_price) and discount =
 * roundOre(gross × percent ÷ 100): on an exact half öre where the float
 * product fell just below it, its line_total is one öre under
 * computeLineAmounts. Such a row is read by the rule it was written with, so
 * it is not refused; a total neither rule gives reads as computeLineAmounts.
 * New rows are always written with computeLineAmounts.
 */
export function storedLineAmounts(
  lineTotal: number,
  quantity: number,
  unitPrice: number,
  discountPercent?: number | null,
): LineAmounts {
  const current = computeLineAmounts(quantity, unitPrice, discountPercent)
  if (equalOre(current.net, lineTotal)) return current
  const gross = roundOre((quantity || 0) * (unitPrice || 0))
  const discount = hasLineDiscount(discountPercent) ? roundOre((gross * (discountPercent as number)) / 100) : 0
  const earlier = { gross, discount, net: roundOre(gross - discount) }
  return equalOre(earlier.net, lineTotal) ? earlier : current
}

/** Convenience: the net line total (what invoice_items.line_total stores). */
export function computeLineNet(
  quantity: number,
  unitPrice: number,
  discountPercent?: number | null,
): number {
  return computeLineAmounts(quantity, unitPrice, discountPercent).net
}

/**
 * The VAT of one invoice line, what invoice_items.vat_amount stores: netVat
 * (lib/bookkeeping/gross-split.ts) for a rate in percent, the unit invoice rows
 * carry.
 *
 * This is the one per-line VAT rule. The invoice builder stores it, the
 * previews, the editor and the invoice page show it, ROT/RUT bases its
 * deduction on it, and the Peppol readiness check (LINE_VAT_MISMATCH)
 * compares the stored value against it, so none of them can disagree.
 *
 * Peppol BIS Billing 3.0 (section 9, Rounding) rounds amounts to two
 * decimals; the tie-break is roundOre's (half away from zero on a positive
 * amount). The hand-rolled form this replaces (scale by 100, Math.round,
 * scale back) rounded some exact half-öre values down: 571,30 kr at 25 % is
 * exactly 142,825 kr, but 571.3 * 25 is 14282.499999999998 in binary
 * floating point, so the line stored 142,82 while the check expected 142,83
 * and refused the invoice (crm#1343).
 */
export function computeLineVat(net: number, vatRatePercent: number): number {
  return netVat(net, vatRatePercent / 100)
}

/** A unit price and line discount that reproduce a given net (fitLineToNet). */
export interface FittedLinePrice {
  unitPrice: number
  /** 0 when the line carries no discount. */
  discountPercent: number
}

/** Decimals tried for a refined unit price or a derived discount, fewest first. */
const MAX_FIT_DECIMALS = 10

/**
 * Whether the line as given multiplies out to `net` by computeLineNet. The
 * comparison is to the öre (equalOre), the tolerance LINE_TOTAL_MISMATCH uses.
 */
function reproducesNet(quantity: number, unitPrice: number, discountPercent: number, net: number): boolean {
  return equalOre(computeLineNet(quantity, unitPrice, discountPercent), net)
}

/**
 * The unit price with the fewest decimals at which quantity x price, less
 * `discountPercent`, comes to `net`. `near` bounds how far it may move from a
 * price the source gave: less than one öre, the most a price rounded to öre
 * (or derived to öre from a VAT-inclusive one) can be off.
 */
function priceForNet(quantity: number, net: number, discountPercent: number, near?: number): number | undefined {
  const remaining = 1 - discountPercent / 100
  if (quantity === 0 || remaining <= 0) return undefined
  const exact = net / quantity / remaining
  for (let places = 2; places <= MAX_FIT_DECIMALS; places++) {
    const price = roundDecimals(exact, places)
    if (near !== undefined && !(Math.abs(price - near) < 0.01)) continue
    if (reproducesNet(quantity, price, discountPercent, net)) return price
  }
  return undefined
}

/**
 * The discount percentage with the fewest decimals that takes quantity x
 * price down to `net`: what a source discount stated as an amount, or not
 * stated at all, comes to as the percentage invoice_items carries. Undefined
 * when no discount can: the net is above the gross or on its other side.
 */
function discountForNet(quantity: number, unitPrice: number, net: number): number | undefined {
  const gross = computeLineAmounts(quantity, unitPrice).gross
  if (gross === 0) return undefined
  const share = roundOre(gross - net) / gross
  if (!(share > 0 && share <= 1)) return undefined
  for (let places = 0; places <= MAX_FIT_DECIMALS; places++) {
    const percent = roundDecimals(share * 100, places)
    if (percent > 0 && percent <= 100 && reproducesNet(quantity, unitPrice, percent, net)) return percent
  }
  return undefined
}

/**
 * A unit price and line discount for a row whose net amount is already
 * decided elsewhere, such as an invoice imported from another system, where
 * the source's own net is the booked figure and is never changed. The price
 * and discount are made to agree with it, so the row multiplies out by
 * computeLineAmounts (antal x a-pris - rabatt = belopp, ML 17 kap 24 § p. 9;
 * Peppol PEPPOL-EN16931-R120) and LINE_TOTAL_MISMATCH passes.
 *
 * In order, the first that reproduces the net:
 *   1. the price and discount percentage as the source states them;
 *   2. the same discount, the price at more decimals within one öre of the
 *      stated one (a price the source or a VAT split rounded to öre);
 *   3. the stated price with the discount the net implies (a discount stated
 *      as an amount, or not carried; a zero net at a price is 100 %);
 *   4. no discount and the price the net implies.
 * A source that states no price (`unitPrice` undefined) states no discount
 * either beyond its own percentage: the price is the one the net implies at
 * that percentage, or the net itself when nothing does (a zero quantity). A
 * discount is never read off a price the source did not give.
 * When none does (a zero quantity beside a net), the source's figures are
 * returned as they are.
 */
export function fitLineToNet(
  quantity: number,
  unitPrice: number | undefined,
  net: number,
  statedDiscountPercent?: number | null,
): FittedLinePrice {
  const stated = hasLineDiscount(statedDiscountPercent) && (statedDiscountPercent as number) <= 100
    ? statedDiscountPercent as number
    : 0
  if (unitPrice === undefined) {
    const atStated = stated > 0 ? priceForNet(quantity, net, stated) : undefined
    if (atStated !== undefined) return { unitPrice: atStated, discountPercent: stated }
    return { unitPrice: priceForNet(quantity, net, 0) ?? net, discountPercent: 0 }
  }
  if (reproducesNet(quantity, unitPrice, stated, net)) return { unitPrice, discountPercent: stated }

  const refined = priceForNet(quantity, net, stated, unitPrice)
  if (refined !== undefined) return { unitPrice: refined, discountPercent: stated }

  const discount = discountForNet(quantity, unitPrice, net)
  if (discount !== undefined) return { unitPrice, discountPercent: discount }

  const implied = priceForNet(quantity, net, 0)
  if (implied !== undefined) return { unitPrice: implied, discountPercent: 0 }

  return { unitPrice, discountPercent: stated }
}
