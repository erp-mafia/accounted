/**
 * Whether the moms Skatteverket has booked for a period is what the books
 * give it (the Moms page's line beside the changes after a filing,
 * filed-period-changes.ts). That module names verifikat that moved a filed
 * period; this one compares the two amounts, so it also sees a declaration
 * filed with another amount from the start.
 *
 * Skatteverket's side is the period's rows on the company's synced
 * skattekonto, later beslut included (lib/tax/skattekonto-declared-periods);
 * the books' side is the net as filed (buildFiledAmounts). Figures only:
 * what the company does about a difference is its own call.
 */
import type { VatDeclarationRutor } from '@/types'
import { roundOre } from '@/lib/money'
import { buildFiledAmounts } from '@/lib/reports/vat-manual-filing'
import { bookedDeclarationFor, type BookedDeclaration } from '@/lib/tax/skattekonto-declared-periods'
import {
  vatFilingDeadlineType,
  vatFilingTaxPeriod,
  type VatFilingPeriodType,
  type VatPeriodKey,
} from './filing-record'
import { isNilVatDeclaration } from './landing-step'

/**
 * The largest gap, in SEK, between Skatteverket's moms for a period and the
 * books' that is rounding: each ruta is filed in whole kronor, so a
 * declaration typed in with other whole-krona amounts can land a krona off.
 * The skattekonto books a refund's gap on 3740 up to the same limit.
 */
export const VAT_NET_ROUNDING_LIMIT = 1

export interface VatSkatteverketDifference {
  /** Skatteverket's moms for the period, with the sign of ruta 49: positive to pay. */
  booked: number
  /** The books' net for it, as it would be filed. */
  books: number
  /** How far apart they are, always above zero. */
  difference: number
}

/**
 * The difference, or null when the two agree, when Skatteverket's amount is
 * not settled yet, and when no ruta has an amount: such a period is one these
 * books do not hold (it was kept in another system), with nothing to compare.
 */
export function vatSkatteverketDifference(
  declaration: Pick<BookedDeclaration, 'amount'> | null,
  rutor: VatDeclarationRutor,
): VatSkatteverketDifference | null {
  if (!declaration || declaration.amount === null || isNilVatDeclaration(rutor)) return null
  const books = buildFiledAmounts(rutor).net
  const difference = Math.abs(roundOre(books - declaration.amount))
  return difference > VAT_NET_ROUNDING_LIMIT ? { booked: declaration.amount, books, difference } : null
}

/**
 * The newest momsdeklaration Skatteverket has booked in the company's
 * cadence, keyed as the Moms page keys a period (the räkenskapsår by the year
 * it ends in), or null.
 */
export function newestBookedVatPeriod(
  booked: readonly BookedDeclaration[],
  periodType: VatFilingPeriodType,
): (VatPeriodKey & { declaration: BookedDeclaration }) | null {
  for (const declaration of booked) {
    const year = Number(declaration.to.slice(0, 4))
    const month = Number(declaration.to.slice(5, 7))
    const period = periodType === 'monthly' ? month : periodType === 'quarterly' ? Math.ceil(month / 3) : 1
    const named = bookedDeclarationFor(
      {
        tax_deadline_type: vatFilingDeadlineType(periodType),
        tax_period: vatFilingTaxPeriod(periodType, year, period, month),
      },
      [declaration],
    )
    if (named) return { year, period, declaration }
  }
  return null
}
