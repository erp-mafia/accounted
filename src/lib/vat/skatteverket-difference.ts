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
 * A difference up to this many SEK is not shown. Each ruta is cut to whole
 * kronor here (SFF 2011:1261 22 kap. 1 §); a declaration filed from a program
 * that rounds instead can differ by up to a krona per ruta, and ruta 49 is the
 * net of ten of them. Not the 1 kr a settlement books as öresavrundning: that
 * is money on an account, this only decides what is worth a sentence.
 */
export const VAT_DIFFERENCE_NOT_SHOWN_UP_TO = 10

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
  return difference > VAT_DIFFERENCE_NOT_SHOWN_UP_TO ? { booked: declaration.amount, books, difference } : null
}

/**
 * The booked declaration when it covers the same time as the declaration the
 * Moms page computes, else null. A helårsmoms there is the whole räkenskapsår.
 * A company that moved to it during the year has its earlier months declared
 * apart: "Moms juli 2026 - dec 2026" beside "Moms april 2026 - juni 2026" is
 * half of what the books add up, and comparing the two would state a
 * difference that is none. `fiscalYearStart` (YYYY-MM-DD) is the first day of
 * that räkenskapsår, null for a month or a quarter.
 */
export function comparableDeclaration(
  declaration: BookedDeclaration | null,
  booked: readonly BookedDeclaration[],
  fiscalYearStart: string | null,
): BookedDeclaration | null {
  if (!declaration || !fiscalYearStart) return declaration
  const from = fiscalYearStart.slice(0, 7)
  const declaredApart = booked.some((other) => other.kind === 'vat' && other.to >= from && other.to < declaration.from)
  return declaredApart ? null : declaration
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
