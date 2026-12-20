/**
 * When in the year before the inkomstår each share was held (IL 57:16 a),
 * traced through the aktiebok, and the pay paid from a day on.
 */
import { describe, expect, it } from 'vitest'
import { holdingPeriodsInYear } from '../holding-periods'
import { evenlyPaidFrom, payrollPaidFrom } from '../payroll'
import type { ShareEvent } from '../../types'

const ANNA = 'anna'
const BO = 'bo'

function ev(over: Partial<ShareEvent>): ShareEvent {
  return {
    id: `ev-${String(over.event_number)}`,
    event_number: 1,
    event_date: '2020-01-10',
    occurred_on: null,
    kind: 'bildande',
    share_class_id: 'a',
    to_share_class_id: null,
    from_party_id: null,
    to_party_id: ANNA,
    range_start: 1,
    range_end: 1_000,
    transfer_reason: null,
    price_total: 25_000,
    ratio: null,
    aktiebrev_number: null,
    aktiebrev_action: null,
    counterparty_party_id: null,
    note_status: null,
    corrects_event_id: null,
    registered_on: null,
    decision_id: null,
    document_id: null,
    journal_entry_id: null,
    note: null,
    created_at: '2020-01-10T00:00:00Z',
    ...over,
  }
}

const all = [{ range_start: 1, range_end: 1_000 }]

describe('holdingPeriodsInYear', () => {
  it('shares held since before the year are held all year', () => {
    expect(holdingPeriodsInYear({ partyId: ANNA, held: all, events: [ev({})], year: 2025 })).toEqual({ periods: [{ shares: 1_000, from: '2025-01-01' }], renumbered: false })
  })

  it('a purchase in the year starts the period on its day, the occurred_on when earlier', () => {
    const events = [
      ev({ to_party_id: BO }),
      ev({ event_number: 2, event_date: '2025-08-15', occurred_on: '2025-07-01', kind: 'overlatelse', from_party_id: BO, to_party_id: ANNA, range_start: 501, range_end: 1_000, transfer_reason: 'kop' }),
      ev({ event_number: 3, event_date: '2025-03-01', kind: 'overlatelse', from_party_id: BO, to_party_id: ANNA, range_start: 1, range_end: 500, transfer_reason: 'kop' }),
    ]
    expect(holdingPeriodsInYear({ partyId: ANNA, held: all, events, year: 2025 }).periods).toEqual([
      { shares: 500, from: '2025-03-01' },
      { shares: 500, from: '2025-07-01' },
    ])
  })

  it('a gift continues the giver\'s period (57:11 sista stycket); a nyemission starts a new one', () => {
    const events = [
      ev({ to_party_id: BO, range_end: 800 }),
      ev({ event_number: 2, event_date: '2025-06-01', kind: 'overlatelse', from_party_id: BO, to_party_id: ANNA, range_start: 1, range_end: 800, transfer_reason: 'gava', price_total: null }),
      ev({ event_number: 3, event_date: '2025-10-01', kind: 'nyemission', to_party_id: ANNA, range_start: 801, range_end: 1_000, price_total: 200_000 }),
    ]
    expect(holdingPeriodsInYear({ partyId: ANNA, held: all, events, year: 2025 }).periods).toEqual([
      { shares: 800, from: '2025-01-01' },
      { shares: 200, from: '2025-10-01' },
    ])
  })

  it('a gift from someone who bought in the year carries the buyer\'s day', () => {
    const events = [
      ev({ to_party_id: 'seller' }),
      ev({ event_number: 2, event_date: '2025-04-01', kind: 'overlatelse', from_party_id: 'seller', to_party_id: BO, transfer_reason: 'kop' }),
      ev({ event_number: 3, event_date: '2025-09-01', kind: 'overlatelse', from_party_id: BO, to_party_id: ANNA, transfer_reason: 'arv', price_total: null }),
    ]
    expect(holdingPeriodsInYear({ partyId: ANNA, held: all, events, year: 2025 }).periods).toEqual([{ shares: 1_000, from: '2025-04-01' }])
  })

  it('a fondemission or an ingående innehav is no new holding; a voided purchase is not read', () => {
    const events = [
      ev({ kind: 'ingaende', range_end: 500, event_date: '2025-05-01' }),
      ev({ event_number: 2, event_date: '2025-06-01', kind: 'fondemission', range_start: 501, range_end: 1_000, price_total: null }),
      ev({ event_number: 3, event_date: '2025-08-01', kind: 'overlatelse', from_party_id: BO, to_party_id: ANNA, range_start: 1, range_end: 500, transfer_reason: 'kop' }),
      ev({ id: 'fix', event_number: 4, event_date: '2025-08-02', kind: 'rattelse', corrects_event_id: 'ev-3', range_start: null, range_end: null, to_party_id: null }),
    ]
    expect(holdingPeriodsInYear({ partyId: ANNA, held: all, events, year: 2025 }).periods).toEqual([{ shares: 1_000, from: '2025-01-01' }])
  })

  it('a split in the year stops the trace: the rest counts as held all year, and it says so', () => {
    const events = [
      ev({ to_party_id: BO, range_end: 100 }),
      ev({ event_number: 2, event_date: '2025-03-01', kind: 'overlatelse', from_party_id: BO, to_party_id: ANNA, range_end: 100, transfer_reason: 'kop' }),
      ev({ event_number: 3, event_date: '2025-05-01', kind: 'split', ratio: 10, range_start: null, range_end: null, to_party_id: null }),
    ]
    expect(holdingPeriodsInYear({ partyId: ANNA, held: all, events, year: 2025 })).toEqual({ periods: [{ shares: 1_000, from: '2025-01-01' }], renumbered: true })
  })
})

describe('the pay paid from a day', () => {
  const payroll = {
    year: 2025,
    total: 1_300_000,
    payments: Array.from({ length: 6 }, (_, i) => ({ date: `2025-${String(i + 7).padStart(2, '0')}-25`, amount: 100_000 })),
    // 700 000 from an earlier program, paid 1 January to 30 June (181 days).
    opening_balances: [{ date: '2025-06-30', amount: 724_000 }],
  }

  it('reads the runs from the day, and the part of an opening balance from the day to its cutover', () => {
    expect(payrollPaidFrom(payroll, '2025-01-01')).toBe(1_300_000)
    expect(payrollPaidFrom(payroll, '2025-07-01')).toBe(600_000)
    // 2025-06-01 to 2025-06-30: 30 of the opening balance's 181 days.
    expect(payrollPaidFrom(payroll, '2025-06-01')).toBe(600_000 + 120_000)
    expect(payrollPaidFrom(payroll, '2025-12-26')).toBe(0)
  })

  it('spreads an amount entered by hand evenly over the days from the day', () => {
    expect(evenlyPaidFrom(365_000, 2025, '2025-01-01')).toBe(365_000)
    expect(evenlyPaidFrom(365_000, 2025, '2025-12-31')).toBe(1_000)
    expect(evenlyPaidFrom(365_000, 2025, '2026-01-01')).toBe(0)
  })
})

describe('evenlyPaidFrom on its decimals', () => {
  it('takes the exact share of the days: 10 000,05 x 61 / 366 is 1 666,675, so 1 666,68', () => {
    expect(evenlyPaidFrom(10_000.05, 2024, '2024-11-01')).toBe(1_666.68)
  })
})
