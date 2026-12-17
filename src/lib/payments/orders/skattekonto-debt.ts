/**
 * What has to be paid in to the skattekonto: the rule of it, with the payments
 * made outside the app counted from their bank rows. Pure: the one answer that
 * Hem, the Skattekonto page and the payment dialog show reads for it
 * (listSkattekontoPaymentDue, lib/worklist/categories.ts).
 */
import { debitInExecutionWindow } from '@/lib/dates/debit-window'
import { roundOre } from '@/lib/money'
import { isSkatteverketPayment } from '@/lib/bookkeeping/skatteverket-payment'
import { earliestExecutionDateIso, previousBankDayIso } from '@/lib/payments/bank-days'
import type { SkattekontoNextCharge } from '@/lib/skatteverket/skattekonto-next-charge'
import { skattekontoPaymentDayFor } from './skattekonto-day'
import { isSkattekontoPaymentUnderway, type SkattekontoPaymentOrderCover } from './skattekonto-underway'

/** A bank row as the cover reads it: what isSkatteverketPayment asks, and its days. */
export interface SkattekontoBankRow {
  date: string
  value_date: string | null
  amount: number | string
  merchant_name: string | null
  original_description: string | null
  description: string | null
  counterparty_account: string | null
}

/**
 * The payments to Skatteverket among the company's bank rows, as orders the
 * bank executed on the row's day: one made in the bank's own app or from a
 * payment file reaches the skattekonto as surely as one made here, 1 to 7
 * days after its bank row. A row that is the debit of one of `orders` (the same
 * amount, in its debitInExecutionWindow) is counted with that order and adds
 * nothing. Only an order the bank has paid or still will pay can be behind a
 * row: one that failed, or that nobody finished signing, left the row to
 * another payment.
 */
export function skattekontoBankRowCovers(
  rows: readonly SkattekontoBankRow[],
  orders: readonly SkattekontoPaymentOrderCover[],
  nowMs: number,
): SkattekontoPaymentOrderCover[] {
  // Oldest first on both sides, so equal amounts days apart each find their own.
  const unpaired = orders
    .filter((order) => order.status === 'executed' || isSkattekontoPaymentUnderway(order, nowMs))
    .sort((a, b) => a.requested_execution_date.localeCompare(b.requested_execution_date))
  const covers: SkattekontoPaymentOrderCover[] = []
  for (const row of [...rows].sort((a, b) => a.date.localeCompare(b.date))) {
    if (!isSkatteverketPayment({ ...row, amount: Number(row.amount), description: row.description ?? '' })) continue
    const amount = roundOre(-Number(row.amount))
    const own = unpaired.findIndex((order) => roundOre(Number(order.amount)) === amount && debitInExecutionWindow(row, order))
    if (own >= 0) unpaired.splice(own, 1)
    else covers.push({ amount, status: 'executed', requested_execution_date: row.date, executed_at: `${row.date}T12:00:00Z`, signing: null })
  }
  return covers
}

/**
 * The least a debt on the skattekonto is asked for on its own: Skatteverket
 * itself reminds nobody of less (a private person from 100 kr, a company from
 * 2 000 kr), and the next charge asks for it together with its own.
 */
export const SKATTEKONTO_DEBT_FROM = 100

/** What has to be paid in, and for what: a debt has no day (`due` null) and no charge. */
export interface SkattekontoToPayIn {
  due: string | null
  charge: number
  amount: number
  count: number
}

/**
 * What has to be paid in, or null. `covered` says what the payments on their
 * way are worth to a charge due on a day (skattekontoPaymentsCovering).
 *
 * A saldo below zero is a debt, with kostnadsränta for every day it lasts, so
 * it is asked for now and the next charge waits for a payment of its own. Only
 * a saldo that is `fresh` says so. A payment set for that charge's payment day
 * or later is meant for the charge and leaves the debt standing, but what the
 * account lacks when both are drawn is always the most that is asked for.
 *
 * Otherwise it is what the next charge lacks, what the saldo lacks already
 * included. That is also how a debt is asked for when the charge has to be paid
 * on the first day the bank takes: one skattekonto payment goes out per day
 * (skattekonto-day.ts), so it takes both.
 */
export function skattekontoToPayIn(input: {
  balance: number | null
  fresh: boolean
  next: SkattekontoNextCharge | null
  today: string
  covered: (due: string | null) => number
}): SkattekontoToPayIn | null {
  const { balance, fresh, next, today, covered } = input
  const missing = next === null ? Infinity : roundOre(next.amount - (balance ?? 0) - covered(next.due))
  const nextPaymentDay = next === null ? null : skattekontoPaymentDayFor(next.due, today)
  if (fresh && balance !== null && balance < 0 && (nextPaymentDay === null || nextPaymentDay > earliestExecutionDateIso(today))) {
    const debt = roundOre(-balance - covered(nextPaymentDay === null ? null : previousBankDayIso(nextPaymentDay)))
    const amount = Math.min(debt, missing)
    if (amount >= SKATTEKONTO_DEBT_FROM) return { due: null, charge: 0, amount, count: 0 }
  }
  return next !== null && missing > 0 ? { due: next.due, charge: next.amount, amount: missing, count: next.count } : null
}
