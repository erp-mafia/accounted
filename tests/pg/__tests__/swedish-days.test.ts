import { afterEach, describe, expect, it, vi } from 'vitest'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { swedishDaysOf } from '../swedish-days'

afterEach(() => {
  vi.useRealTimers()
})

/** A flow that dates an event "today" at `madeAt`, as the storno and correction doors do, and ends at `endsAt`. */
function flowDatingAt(madeAt: string, endsAt: string): () => Promise<string> {
  return async () => {
    vi.setSystemTime(new Date(madeAt))
    const occurredOn = todayIsoStockholm()
    vi.setSystemTime(new Date(endsAt))
    return occurredOn
  }
}

describe('swedishDaysOf', () => {
  it('answers both Swedish days of a run across midnight in Stockholm, so the day the event was made is one of them', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-14T22:59:59.500Z') })
    const [occurredOn, days] = await swedishDaysOf(flowDatingAt('2026-12-14T22:59:59.900Z', '2026-12-14T23:00:00.300Z'))

    expect(occurredOn).toBe('2026-12-14')
    // The day read only after the run is the next one: the pg-real failure.
    expect(todayIsoStockholm()).toBe('2026-12-15')
    expect(days).toEqual(['2026-12-14', '2026-12-15'])
    expect({ occurred_on: occurredOn }).toMatchObject({ occurred_on: expect.toBeOneOf(days) })
  })

  it('answers the one Swedish day of a run that stays inside it, never the UTC date between midnight and 01:00', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-14T23:30:00.000Z') })
    const [occurredOn, days] = await swedishDaysOf(flowDatingAt('2026-12-14T23:30:00.400Z', '2026-12-14T23:30:00.900Z'))

    expect(occurredOn).toBe('2026-12-15')
    expect(days).toEqual(['2026-12-15'])
    // 2026-12-14 is the UTC date at 23:30Z: an event dated by it still fails the check.
    expect(days).not.toContain('2026-12-14')
  })
})
