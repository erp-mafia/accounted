/**
 * Unit tests for lib/salary/report-claim.ts: until when an approval of what
 * an employee reported sends its write, and what becomes of it when that
 * write fails. Both report flows use them (absence-requests.test.ts,
 * worked-hours-reports.test.ts).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { APPROVAL_WRITE_WINDOW_MS, approvalWriteWindow, failedWriteOutcome } from '@/lib/salary/report-claim'

describe('approvalWriteWindow', () => {
  afterEach(() => vi.restoreAllMocks())

  it('answers true for a minute from the moment it was started, well before the claim lapses', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(5_000)
    const stillOnTime = approvalWriteWindow()
    now.mockReturnValue(5_000 + APPROVAL_WRITE_WINDOW_MS - 1)
    expect(stillOnTime()).toBe(true)
    now.mockReturnValue(5_000 + APPROVAL_WRITE_WINDOW_MS)
    expect(stillOnTime()).toBe(false)
    // The database lets a colleague take the claim over after two minutes.
    expect(APPROVAL_WRITE_WINDOW_MS).toBeLessThan(2 * 60_000)
  })
})

describe('failedWriteOutcome', () => {
  const outcome = async (args: {
    tookOver?: boolean
    claimLost?: boolean
    released?: { ok: true } | { ok: false; code: string }
    present?: 'registered' | 'other' | 'missing'
  }) => {
    const release = vi.fn(async () => args.released ?? { ok: true as const })
    const inCalendar = vi.fn(async () => args.present ?? ('missing' as const))
    return {
      outcome: await failedWriteOutcome({
        tookOver: args.tookOver ?? false,
        claimLost: args.claimLost ?? false,
        release,
        registeredCode: 'DAYS_REGISTERED',
        inCalendar,
      }),
      released: release.mock.calls.length,
      read: inCalendar.mock.calls.length,
    }
  }

  it('releases the claim and answers the failure', async () => {
    expect(await outcome({})).toEqual({ outcome: 'refuse', released: 1, read: 0 })
  })

  it('approves when the database refuses the release because the days are in the calendar', async () => {
    expect(await outcome({ released: { ok: false, code: 'DAYS_REGISTERED' } })).toEqual({
      outcome: 'approve',
      released: 1,
      read: 0,
    })
  })

  it('answers the failure when the release fails for any other reason', async () => {
    for (const code of ['IN_PROGRESS', 'INTERNAL_ERROR']) {
      expect(await outcome({ released: { ok: false, code } })).toMatchObject({ outcome: 'refuse' })
    }
  })

  it('never releases a takeover: it approves, keeps or refuses by what the calendar holds', async () => {
    expect(await outcome({ tookOver: true, present: 'registered' })).toEqual({ outcome: 'approve', released: 0, read: 1 })
    expect(await outcome({ tookOver: true, present: 'other' })).toEqual({ outcome: 'kept', released: 0, read: 1 })
    expect(await outcome({ tookOver: true, present: 'missing' })).toEqual({ outcome: 'refuse', released: 0, read: 1 })
  })

  it('leaves a takeover whose claim is gone to whoever holds the report now, whatever the calendar holds', async () => {
    expect(await outcome({ tookOver: true, claimLost: true, present: 'registered' })).toEqual({
      outcome: 'refuse',
      released: 0,
      read: 0,
    })
  })
})
