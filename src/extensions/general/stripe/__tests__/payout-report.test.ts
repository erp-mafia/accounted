import { describe, expect, it } from 'vitest'
import { renderPayoutReportPdf } from '@/lib/webshop-orders/payout-report-underlag'
import { MAX_LISTED, buildPayoutReport, payoutReportFilename } from '../lib/payout-report'
import type { BalanceTxnLike } from '../lib/transaction-sync'

// 2026-12-08T11:00:00Z and the bank day Stripe states as midnight UTC.
const CREATED = 1_796_727_600
const ARRIVAL = 1_796_860_800

const PAYOUT = { id: 'po_1', amount: 68_600, currency: 'sek', created: CREATED, arrival_date: ARRIVAL, balance_transaction: 'txn_po' }

function txn(overrides: Partial<BalanceTxnLike> & Pick<BalanceTxnLike, 'id' | 'type' | 'amount'>): BalanceTxnLike {
  return { fee: 0, currency: 'sek', created: CREATED - 86_400, ...overrides }
}

const CHARGE = txn({
  id: 'txn_1',
  type: 'charge',
  amount: 50_000,
  fee: 900,
  source: { id: 'ch_1', object: 'charge', billing_details: { name: 'Anna Andersson' } } as unknown as BalanceTxnLike['source'],
})
const SECOND_CHARGE = txn({ id: 'txn_2', type: 'charge', amount: 30_000, fee: 500, created: CREATED - 7_200 })
const REFUND = txn({ id: 'txn_3', type: 'refund', amount: -10_000, created: CREATED - 3_600 })
/** The payout's own balance transaction, which Stripe lists among the payout's. */
const OWN = txn({ id: 'txn_po', type: 'payout', amount: -68_600, created: CREATED })

describe('buildPayoutReport', () => {
  it('states every transaction in the payout and what they add up to', () => {
    const report = buildPayoutReport(PAYOUT, [OWN, REFUND, SECOND_CHARGE, CHARGE], 'Butiken')!

    expect(report).toMatchObject({
      payoutId: 'po_1',
      accountLabel: 'Butiken',
      currency: 'SEK',
      date: '2026-12-08',
      arrivalDate: '2026-12-10',
      count: 3,
      gross: 700,
      fee: -14,
      net: 686,
      perDay: false,
    })
    expect(report.kinds).toEqual([
      { label: 'Betalningar', count: 2, gross: 800, fee: -14, net: 786 },
      { label: 'Återbetalningar', count: 1, gross: -100, fee: -0, net: -100 },
    ])
    // Oldest first, in the words of the feed's own rows.
    expect(report.rows.map((row) => [row.date, row.text, row.net])).toEqual([
      ['2026-12-07', 'Stripe-betalning Anna Andersson', 491],
      ['2026-12-08', 'Stripe-betalning', 295],
      ['2026-12-08', 'Stripe-återbetalning', -100],
    ])
  })

  it('states a payout the account made by hand in between as a deduction, as Stripe lists it among the payout\'s', () => {
    // A payout made by hand takes money off the balance, and the next automatic
    // payout is what is left: Stripe lists the one made by hand among its
    // transactions.
    const byHand = txn({ id: 'txn_po_0', type: 'payout', amount: -20_000, created: CREATED - 1_800, source: 'po_0' })
    const report = buildPayoutReport({ ...PAYOUT, amount: 48_600 }, [OWN, byHand, REFUND, SECOND_CHARGE, CHARGE], 'Butiken')!

    expect(report).toMatchObject({ count: 4, net: 486 })
    expect(report.kinds.map((kind) => [kind.label, kind.count, kind.net])).toEqual([
      ['Betalningar', 2, 786],
      ['Återbetalningar', 1, -100],
      ['Andra utbetalningar', 1, -200],
    ])
    expect(report.rows.map((row) => [row.text, row.net])).toContainEqual(['Stripe-utbetalning po_0', -200])
  })

  it('is no report when the transactions do not add up to the payout', () => {
    expect(buildPayoutReport(PAYOUT, [OWN, CHARGE, SECOND_CHARGE], 'Butiken')).toBeNull()
  })

  it('is no report when Stripe lists nothing, or another currency', () => {
    expect(buildPayoutReport({ ...PAYOUT, amount: 0 }, [], 'Butiken')).toBeNull()
    expect(buildPayoutReport({ ...PAYOUT, amount: 49_100 }, [{ ...CHARGE, currency: 'usd' }], 'Butiken')).toBeNull()
  })

  it('tells disputes, fees and returned payouts apart', () => {
    const parts = [
      txn({ id: 'a', type: 'adjustment', amount: -5_000, fee: 1_500, reporting_category: 'dispute' }),
      txn({ id: 'b', type: 'adjustment', amount: 200 }),
      txn({ id: 'c', type: 'stripe_fee', amount: -300 }),
      txn({ id: 'd', type: 'payout_failure', amount: 90_000 }),
    ]
    const report = buildPayoutReport({ ...PAYOUT, amount: 83_400 }, parts, 'Butiken')!
    expect(report.kinds.map((kind) => [kind.label, kind.net])).toEqual([
      ['Tvister', -65],
      ['Justeringar', 2],
      ['Stripe-avgifter', -3],
      ['Återförda utbetalningar', 900],
    ])
  })

  it('states the tax Stripe withheld in a Managed Payments fee apart from the fee, as the feed does', () => {
    const sale = {
      ...CHARGE,
      fee: 10_900,
      fee_details: [
        { type: 'stripe_fee', amount: 900, currency: 'sek' },
        { type: 'withheld_tax', amount: 10_000, currency: 'sek' },
      ] as BalanceTxnLike['fee_details'],
    }
    const report = buildPayoutReport({ ...PAYOUT, amount: 39_100 }, [sale], 'Butiken')!
    expect(report.kinds).toEqual([
      { label: 'Betalningar', count: 1, gross: 500, fee: -9, net: 491 },
      { label: 'Moms som Stripe redovisar', count: 1, gross: -100, fee: -0, net: -100 },
    ])
    expect(report.rows.map((row) => [row.text, row.net])).toEqual([
      ['Stripe-betalning Anna Andersson', 491],
      ['Moms som Stripe redovisar (Stripe-betalning Anna Andersson)', -100],
    ])
    expect(report).toMatchObject({ gross: 400, fee: -9, net: 391 })
  })

  it('lists a payout of very many transactions per day and kind', () => {
    const parts = Array.from({ length: MAX_LISTED + 1 }, (_, i) => txn({ id: `t${i}`, type: 'charge', amount: 1_000, fee: 33 }))
    const report = buildPayoutReport({ ...PAYOUT, amount: parts.length * 967 }, parts, 'Butiken')!
    expect(report.perDay).toBe(true)
    expect(report.rows).toEqual([
      { date: '2026-12-07', text: 'Betalningar, 501 st', gross: 5_010, fee: -165.33, net: 4_844.67 },
    ])
  })
})

describe('the PDF', () => {
  it('is named after the payout', () => {
    expect(payoutReportFilename(PAYOUT)).toBe('Stripe-utbetalning_2026-12-08_po_1.pdf')
  })

  it('renders', async () => {
    const report = buildPayoutReport(PAYOUT, [CHARGE, SECOND_CHARGE, REFUND], 'Butiken')!
    const bytes = await renderPayoutReportPdf({
      model: report,
      company: { company_name: 'Testbolaget AB', org_number: '556000-0000' },
      generatedAt: '2026-12-11',
    })
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe('%PDF-')
  })
})
