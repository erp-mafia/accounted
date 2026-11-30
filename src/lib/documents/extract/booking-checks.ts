import { isKronorCurrency } from '@/lib/bookkeeping/currency-utils'
import { lineBalance, storedLineAmount, type LineAmount } from '@/lib/bookkeeping/line-balance'
import { sumOre } from '@/lib/money'
import { isVatBoxAccount } from '@/lib/vat/account-vat-box'
import type { UnderlagFigures } from './booking-figures'
import { valuesAgree } from './fields'

/**
 * The checks a booking form shows before it books: what is about to be
 * booked against what the document's stored record says (booking-figures.ts).
 * Pure and client-safe; the form renders them as one line over its action.
 *
 *   total  the voucher's sum (its debits) against the document's total;
 *   vat    the VAT the lines book (26xx, net of both sides, so a reverse
 *          charge pair nets to nothing) against the document's VAT;
 *   date   the voucher's date against the document's date.
 *
 * A check appears only when both sides have a value: no record, no figure on
 * it, or no lines yet, and it is left out. Amounts are compared only for a
 * document in kronor (the lines are kronor), and agree to the öre, the
 * record's own comparison (fields.ts valuesAgree).
 */
export const BOOKING_CHECK_IDS = ['total', 'vat', 'date'] as const
export type BookingCheckId = (typeof BOOKING_CHECK_IDS)[number]

export interface BookingCheck {
  id: BookingCheckId
  ok: boolean
  /** The document's figure: an amount for total and vat, an ISO date for date. */
  underlag: number | string
}

export interface DraftVoucher {
  /** ISO date; null or empty when none is set yet. */
  date: string | null
  lines: ReadonlyArray<{ account_number: string; debit_amount?: LineAmount; credit_amount?: LineAmount }>
}

export function bookingChecks(draft: DraftVoucher, figures: UnderlagFigures): BookingCheck[] {
  const checks: BookingCheck[] = []
  const { totalDebit } = lineBalance(draft.lines)
  const amountsComparable = isKronorCurrency(figures.currency) && totalDebit > 0

  if (amountsComparable && figures.total != null) {
    const underlag = Math.abs(figures.total)
    checks.push({ id: 'total', ok: valuesAgree('amount', totalDebit, underlag), underlag })
  }

  if (amountsComparable && figures.vat != null) {
    const underlag = Math.abs(figures.vat)
    const booked = Math.abs(
      sumOre(
        draft.lines
          .filter((line) => isVatBoxAccount(line.account_number))
          .map((line) => storedLineAmount(line.debit_amount) - storedLineAmount(line.credit_amount)),
      ),
    )
    checks.push({ id: 'vat', ok: valuesAgree('amount', booked, underlag), underlag })
  }

  if (figures.date && draft.date) {
    checks.push({ id: 'date', ok: figures.date === draft.date, underlag: figures.date })
  }

  return checks
}
