import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../settings', () => ({ readOwnerDebtSettings: vi.fn() }))
vi.mock('../view', () => ({ computeOwnerDebt: vi.fn() }))

import { readOwnerDebtSettings } from '../settings'
import { computeOwnerDebt } from '../view'
import { ownerInterestForAgiPeriod } from '../agi-step'

const ON = { enabled: true, from: '2024-01-01', accounts: ['2893'], margin_pct: 1, credit_account: '2893', interest_account: '8400', adjustments: [] }
const amt = (gross: number, tax: number) => ({ gross, tax, net: gross - tax })

function computed(booked: Array<{ date: string; ref: string }>, last: { from: string; through: string; gross: number; tax: number; booked: boolean } | null) {
  return {
    settings: ON,
    settingsSaved: true,
    lastBooked: booked.reduce<string | null>((d, b) => (d === null || b.date > d ? b.date : d), null),
    ledger: { booked: booked.map((b) => ({ ...b, ...amt(500, 150) })), corrections: [], movements: [], openingDebt: 0, voided: [] },
    schedule: {
      periods: last
        ? [{ from: last.from, through: last.through, correct: amt(last.gross, last.tax), booked: last.booked ? amt(last.gross, last.tax) : null, difference: amt(0, 0), bookedRefs: [] }]
        : [],
    },
  } as never
}

beforeEach(() => vi.clearAllMocks())

describe('ownerInterestForAgiPeriod', () => {
  it('is not a step while Ägarskuld is off (no settings, or enabled false)', async () => {
    vi.mocked(readOwnerDebtSettings).mockResolvedValueOnce(null)
    expect(await ownerInterestForAgiPeriod({} as never, 'c', 2026, 12, '2026-12-21')).toEqual({ enabled: false, booked: [], pending: null })
    vi.mocked(readOwnerDebtSettings).mockResolvedValueOnce({ ...ON, enabled: false } as never)
    expect(await ownerInterestForAgiPeriod({} as never, 'c', 2026, 12, '2026-12-21')).toEqual({ enabled: false, booked: [], pending: null })
    expect(computeOwnerDebt).not.toHaveBeenCalled()
  })

  it('names the credit through today while the month runs', async () => {
    vi.mocked(readOwnerDebtSettings).mockResolvedValueOnce(ON as never)
    vi.mocked(computeOwnerDebt).mockResolvedValueOnce(computed([{ date: '2026-11-25', ref: 'A46 2026-11-25' }], { from: '2026-11-25', through: '2026-12-21', gross: 521, tax: 156, booked: false }))
    const step = await ownerInterestForAgiPeriod({} as never, 'c', 2026, 12, '2026-12-21')
    expect(computeOwnerDebt).toHaveBeenCalledWith({}, 'c', '2026-12-21', '2026-12-21')
    expect(step).toEqual({ enabled: true, booked: [], pending: { from: '2026-11-25', through: '2026-12-21', gross: 521, tax: 156, net: 365 } })
  })

  it('names the month\'s last day once the month is over', async () => {
    vi.mocked(readOwnerDebtSettings).mockResolvedValueOnce(ON as never)
    vi.mocked(computeOwnerDebt).mockResolvedValueOnce(computed([{ date: '2026-11-25', ref: 'A46' }], { from: '2026-11-25', through: '2026-12-31', gross: 600, tax: 180, booked: false }))
    const step = await ownerInterestForAgiPeriod({} as never, 'c', 2026, 12, '2027-01-10')
    expect(computeOwnerDebt).toHaveBeenCalledWith({}, 'c', '2026-12-31', '2027-01-10')
    expect(step.pending?.through).toBe('2026-12-31')
  })

  it('is done with a credit booked in the month, even with interest accrued after it', async () => {
    vi.mocked(readOwnerDebtSettings).mockResolvedValueOnce(ON as never)
    vi.mocked(computeOwnerDebt).mockResolvedValueOnce(computed([{ date: '2026-12-21', ref: 'A48 2026-12-21' }], { from: '2026-12-21', through: '2026-12-31', gross: 120, tax: 36, booked: false }))
    expect(await ownerInterestForAgiPeriod({} as never, 'c', 2026, 12, '2027-01-10')).toEqual({ enabled: true, booked: ['A48 2026-12-21'], pending: null })
  })

  it('is done for a month before the last booked credit, and when the interest rounds to 0', async () => {
    vi.mocked(readOwnerDebtSettings).mockResolvedValueOnce(ON as never)
    vi.mocked(computeOwnerDebt).mockResolvedValueOnce(computed([{ date: '2026-11-25', ref: 'A46' }], null))
    expect((await ownerInterestForAgiPeriod({} as never, 'c', 2026, 10, '2026-12-21')).pending).toBeNull()
    vi.mocked(readOwnerDebtSettings).mockResolvedValueOnce(ON as never)
    vi.mocked(computeOwnerDebt).mockResolvedValueOnce(computed([{ date: '2026-11-25', ref: 'A46' }], { from: '2026-11-25', through: '2026-12-21', gross: 0, tax: 0, booked: false }))
    expect((await ownerInterestForAgiPeriod({} as never, 'c', 2026, 12, '2026-12-21')).pending).toBeNull()
  })

  it('credits through the run\'s payment date when one is given, also ahead of today', async () => {
    vi.mocked(readOwnerDebtSettings).mockResolvedValueOnce(ON as never)
    vi.mocked(computeOwnerDebt).mockResolvedValueOnce(computed([{ date: '2026-11-25', ref: 'A46' }], { from: '2026-11-25', through: '2026-12-25', gross: 530, tax: 159, booked: false }))
    const step = await ownerInterestForAgiPeriod({} as never, 'c', 2026, 12, '2026-12-21', '2026-12-25')
    expect(computeOwnerDebt).toHaveBeenCalledWith({}, 'c', '2026-12-25', '2026-12-21')
    expect(step.pending).toEqual({ from: '2026-11-25', through: '2026-12-25', gross: 530, tax: 159, net: 371 })
  })

  it('ignores a payment date outside the month', async () => {
    vi.mocked(readOwnerDebtSettings).mockResolvedValueOnce(ON as never)
    vi.mocked(computeOwnerDebt).mockResolvedValueOnce(computed([], { from: '2026-11-25', through: '2026-12-31', gross: 600, tax: 180, booked: false }))
    await ownerInterestForAgiPeriod({} as never, 'c', 2026, 12, '2027-01-10', '2027-01-25')
    expect(computeOwnerDebt).toHaveBeenCalledWith({}, 'c', '2026-12-31', '2027-01-10')
  })
})
