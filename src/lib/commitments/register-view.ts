/**
 * How the Avtal och åtaganden page condenses what it lists. Pure and
 * client-safe (types only): the page and the Bolaget overview read the same
 * helpers, so the two never count payments differently.
 */
import { sumOre } from '@/lib/money'
import type { AgreementView, ObligationView } from './types'

/** One agreement's upcoming payments as one line: the first day's, and how many days follow. */
export interface UpcomingPaymentLine {
  agreement_id: string
  title: string
  /** The first payment day: a missed one (it lies in the past) before the next expected. */
  due_on: string
  /** Everything due that day together: a loan's interest and amortisation are one payment. */
  amount: number
  currency: string
  direction: 'in' | 'out'
  missed: boolean
  /** At least one of the day's payments is an estimate (a computed interest or instalment). */
  estimate: boolean
  /** The kinds of the day's payments (payment, interest, amortisation, ...). */
  kinds: string[]
  /** The agreement's further payment days in the same window. */
  more: number
}

/**
 * One line per agreement instead of one per payment: a loan with three
 * instalments in the window reads "date, amount, +2 till", not three rows,
 * and the interest and amortisation due the same day add up to one amount.
 * Lines are ordered by their first date, then title.
 */
export function groupUpcomingPayments(payments: readonly ObligationView[]): UpcomingPaymentLine[] {
  const byAgreement = new Map<string, ObligationView[]>()
  for (const p of payments) byAgreement.set(p.agreement_id, [...(byAgreement.get(p.agreement_id) ?? []), p])
  const lines: UpcomingPaymentLine[] = []
  for (const rows of byAgreement.values()) {
    const sorted = [...rows].sort((a, b) => a.due_on.localeCompare(b.due_on) || a.obligation_id.localeCompare(b.obligation_id))
    const first = sorted[0]
    const day = sorted.filter((p) => p.due_on === first.due_on && p.status === first.status && p.currency === first.currency && p.direction === first.direction)
    lines.push({
      agreement_id: first.agreement_id,
      title: first.agreement_title,
      due_on: first.due_on,
      amount: sumOre(day.map((p) => p.amount)),
      currency: first.currency,
      direction: first.direction,
      missed: first.status === 'missed',
      estimate: day.some((p) => p.amount_is_estimate),
      kinds: [...new Set(day.map((p) => p.kind))],
      more: new Set(sorted.filter((p) => !day.includes(p)).map((p) => p.due_on)).size,
    })
  }
  return lines.sort((a, b) => a.due_on.localeCompare(b.due_on) || a.title.localeCompare(b.title, 'sv'))
}

/**
 * The columns at least one row fills. A column that is empty on every row
 * (null, undefined or '') is left out of the table rather than drawn as a
 * blank strip.
 */
export function columnsWithValues<R, K extends string>(rows: readonly R[], cells: Record<K, (row: R) => unknown>): Set<K> {
  const keys = Object.keys(cells) as K[]
  return new Set(
    keys.filter((key) =>
      rows.some((row) => {
        const value = cells[key](row)
        return value !== null && value !== undefined && value !== ''
      }),
    ),
  )
}

/**
 * How an agreement's Belopp reads: a periodic or one-time payment with its
 * direction, or, for a loan repaid in one sum at maturity, its principal
 * (a loan amount, not a payment beside the monthly ones).
 */
export type AgreementAmount =
  | { shape: 'none' }
  | { shape: 'principal'; amount: number; currency: string }
  | { shape: 'payment'; amount: number; currency: string; period: AgreementView['period']; direction: 'in' | 'out'; estimate: boolean }

export function agreementAmount(a: Pick<AgreementView, 'kind' | 'amount' | 'currency' | 'period' | 'principal' | 'direction' | 'amount_is_estimate'>): AgreementAmount {
  if (a.kind === 'loan' && a.principal != null && (a.period === 'one_time' || a.period == null) && (a.amount == null || a.amount === a.principal)) {
    return { shape: 'principal', amount: a.principal, currency: a.currency }
  }
  if (a.amount == null) return { shape: 'none' }
  return { shape: 'payment', amount: a.amount, currency: a.currency, period: a.period, direction: a.direction, estimate: a.amount_is_estimate }
}
