import { describe, expect, it } from 'vitest'
import type { SkattekontoNextCharge } from '@/lib/skatteverket/skattekonto-next-charge'
import { SKATTEKONTO_DEBT_FROM, skattekontoBankRowCovers, skattekontoToPayIn, type SkattekontoBankRow } from '../skattekonto-debt'
import { skattekontoPaymentsCovering, type SkattekontoCredit, type SkattekontoPaymentOrderCover } from '../skattekonto-underway'

/** A Thursday: when the saldo was fetched, and the moment of the read. A payment made now leaves on Friday the 18th. */
const TODAY = '2026-12-17'
const FETCHED = Date.parse('2026-12-17T05:00:00Z')
const NOW = Date.parse('2026-12-17T10:00:00Z')

const bankRow = (date: string, amount: number | string, over: Partial<SkattekontoBankRow> = {}): SkattekontoBankRow => ({
  date,
  value_date: null,
  amount,
  description: 'Skatteverket',
  merchant_name: null,
  original_description: null,
  counterparty_account: null,
  ...over,
})

const order = (amount: number, day: string, over: Partial<SkattekontoPaymentOrderCover> = {}): SkattekontoPaymentOrderCover => ({
  amount,
  status: 'accepted',
  requested_execution_date: day,
  executed_at: null,
  signing: null,
  ...over,
})

describe('skattekontoBankRowCovers: a payment made outside the app, from its bank row', () => {
  const amounts = (rows: SkattekontoBankRow[], orders: SkattekontoPaymentOrderCover[] = []) =>
    skattekontoBankRowCovers(rows, orders, NOW).map((cover) => cover.amount)
  /** What the rows cover at NOW once Skatteverket has booked `credits`. */
  const coveredBy = (rows: SkattekontoBankRow[], credits: SkattekontoCredit[] = []) =>
    skattekontoPaymentsCovering(skattekontoBankRowCovers(rows, [], NOW), null, FETCHED, NOW, credits)

  it('takes the money out to Skatteverket, by name or bankgiro, and nothing else', () => {
    const rows = [
      bankRow('2026-12-15', '-12000.50'),
      bankRow('2026-12-15', -300, { description: 'Betalning', counterparty_account: '5050-1055' }),
      bankRow('2026-12-15', -700, { description: 'Hyra december' }),
      bankRow('2026-12-15', 900),
    ]
    expect(amounts(rows)).toEqual([12000.5, 300])
  })

  it('covers until Skatteverket has booked the deposit, as a payment made here does', () => {
    const rows = [bankRow('2026-12-15', -12000)]
    expect(coveredBy(rows)).toBe(12000)
    expect(coveredBy(rows, [{ transaktionsdatum: '2026-12-16', belopp_skatteverket: 12000 }])).toBe(0)
    // Too long ago to still be on its way.
    expect(coveredBy([bankRow('2026-12-07', -12000)])).toBe(0)
  })

  it('never counts the debit of one of the orders a second time', () => {
    const row = bankRow('2026-12-15', -5000)
    expect(amounts([row], [order(5000, '2026-12-14')])).toEqual([])
    expect(amounts([row], [order(5000, '2026-12-14', { status: 'executed', executed_at: '2026-12-15T06:00:00Z' })])).toEqual([])
    // The day the bank says the money moved is enough, as when the debit is matched to its order.
    expect(amounts([bankRow('2026-12-16', -5000, { value_date: '2026-12-11' })], [order(5000, '2026-12-11')])).toEqual([])
    // Two rows of the same amount and one order: the other row is a payment of its own.
    expect(amounts([row, bankRow('2026-12-16', -5000)], [order(5000, '2026-12-14')])).toEqual([5000])
  })

  it('leaves the row to another payment when the order is of another amount or another day', () => {
    const row = bankRow('2026-12-15', -5000)
    expect(amounts([row], [order(5001, '2026-12-15')])).toEqual([5000])
    // Paid in the bank two days before the order goes out: that order is still to come.
    expect(amounts([row], [order(5000, '2026-12-17')])).toEqual([5000])
    expect(amounts([row], [order(5000, '2027-01-11')])).toEqual([5000])
  })

  it('finds each order its own row when several pay the same amount, in whatever order they are read', () => {
    // The first row read fits both orders, the second only one of them.
    expect(amounts([bankRow('2026-12-14', -5000), bankRow('2026-12-11', -5000)], [order(5000, '2026-12-11'), order(5000, '2026-12-14')])).toEqual([])
    expect(amounts([bankRow('2026-12-11', -5000), bankRow('2026-12-14', -5000)], [order(5000, '2026-12-11'), order(5000, '2026-12-10')])).toEqual([])
  })

  it('never takes a row for an order the bank has not paid and will not pay: it was paid another way', () => {
    const row = bankRow('2026-12-15', -5000)
    const never: Partial<SkattekontoPaymentOrderCover>[] = [
      // Its BankID ended unsigned, and the payment is left at the bank.
      { status: 'submitted', provider_payment_id: 'pay-1', batch_id: 'signing-1', signing: { status: 'failed', signing_started_at: '2026-12-14T08:00:00Z' } },
      // Nobody ever finished its BankID.
      { status: 'awaiting_signature', signing: { status: 'awaiting_signature', signing_started_at: '2026-12-14T08:00:00Z' } },
      { status: 'draft' },
      { status: 'failed' },
      { status: 'cancelled' },
    ]
    for (const over of never) expect(amounts([row], [order(5000, '2026-12-15', over)]), over.status).toEqual([5000])
  })
})

describe('skattekontoToPayIn', () => {
  const draws = (due: string, amount: number): SkattekontoNextCharge => ({ due, amount, count: 1 })
  const toPayIn = (
    balance: number | null,
    next: SkattekontoNextCharge | null,
    orders: SkattekontoPaymentOrderCover[] = [],
    fresh = true,
  ) =>
    skattekontoToPayIn({
      balance,
      fresh,
      next,
      today: TODAY,
      covered: (due) => skattekontoPaymentsCovering(orders, due, FETCHED, NOW, []),
    })
  const debt = (amount: number) => ({ due: null, charge: 0, amount, count: 0 })

  it('is what the next charge lacks, and nothing when the saldo or a payment on its way covers it', () => {
    const next = draws('2027-01-12', 10000)
    expect(toPayIn(4000.25, next)).toEqual({ due: '2027-01-12', charge: 10000, amount: 5999.75, count: 1 })
    expect(toPayIn(null, next)).toMatchObject({ amount: 10000 })
    expect(toPayIn(10000, next)).toBeNull()
    expect(toPayIn(4000, next, [order(6000, '2027-01-11')])).toBeNull()
    expect(toPayIn(0, null)).toBeNull()
  })

  it('is a debt, due now, when the saldo is below zero', () => {
    expect(toPayIn(-12000.5, null)).toEqual(debt(12000.5))
    expect(toPayIn(-12000.5, null, [order(2000.25, '2026-12-18')])).toEqual(debt(10000.25))
    expect(toPayIn(-12000.5, null, [order(12000.5, '2026-12-18')])).toBeNull()
  })

  it('asks for the debt before the next charge, and for the charge once the debt is being paid', () => {
    const next = draws('2027-01-12', 10000)
    expect(toPayIn(-5000, next)).toEqual(debt(5000))
    expect(toPayIn(-5000, next, [order(5000, '2026-12-18')])).toEqual({ due: '2027-01-12', charge: 10000, amount: 10000, count: 1 })
  })

  it('takes both in one payment only when the charge has to be paid on the first day the bank takes', () => {
    // Due on Monday: the payment leaves on Friday, the first day the bank takes, and the bank takes one a day.
    expect(toPayIn(-5000, draws('2026-12-21', 10000))).toMatchObject({ due: '2026-12-21', charge: 10000, amount: 15000 })
    expect(toPayIn(-5000, draws('2026-12-17', 10000))).toMatchObject({ due: '2026-12-17', amount: 15000 })
    // Due on Tuesday: its payment leaves on Monday, so the debt gets the Friday to itself.
    expect(toPayIn(-5000, draws('2026-12-22', 10000))).toEqual(debt(5000))
  })

  it('does not take a payment signed ahead for the next charge, or for a later one, as payment of the debt', () => {
    const next = draws('2027-01-12', 10000)
    expect(toPayIn(-5000, next, [order(10000, '2027-01-11')])).toEqual(debt(5000))
    expect(toPayIn(-5000, next, [order(10000, '2027-02-11')])).toEqual(debt(5000))
    // Set for a day of its own before that, it pays the debt.
    expect(toPayIn(-5000, next, [order(5000, '2026-12-23'), order(10000, '2027-01-11')])).toBeNull()
  })

  it('never asks for more than the account lacks once the next charge is drawn too', () => {
    const next = draws('2027-01-12', 10000)
    expect(toPayIn(-5000, next, [order(15000, '2027-01-11')])).toBeNull()
    expect(toPayIn(-5000, next, [order(14000, '2027-01-11')])).toEqual(debt(1000))
  })

  it(`asks for no debt under ${SKATTEKONTO_DEBT_FROM} kr on its own: the next charge takes it along`, () => {
    expect(toPayIn(-SKATTEKONTO_DEBT_FROM, null)).toEqual(debt(SKATTEKONTO_DEBT_FROM))
    expect(toPayIn(-(SKATTEKONTO_DEBT_FROM - 0.01), null)).toBeNull()
    expect(toPayIn(-45, draws('2027-03-12', 1800))).toMatchObject({ due: '2027-03-12', amount: 1845 })
  })

  it('reads no debt off a saldo that is not fresh, and still counts it in the next charge', () => {
    expect(toPayIn(-5000, null, [], false)).toBeNull()
    expect(toPayIn(-5000, draws('2027-01-12', 10000), [], false)).toMatchObject({ due: '2027-01-12', amount: 15000 })
  })
})
