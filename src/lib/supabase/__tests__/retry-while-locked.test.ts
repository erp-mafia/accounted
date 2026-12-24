/**
 * retryWhileLocked: a write refused with lock_not_available (55P03), as
 * guard_sie_held_attachment refuses a link while an SIE import of the company
 * holds the verifikat's year, goes through once the lock frees, within a
 * bounded number of waits, and only while it is still wanted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  isLockNotAvailable,
  LOCKED_WRITE_RETRY_DELAYS_MS,
  retryWhileLocked,
} from '../retry-while-locked'
import { dbError } from '@/lib/errors/db-error'
import { ExecutionBudgetExceeded, withExecutionDeadline } from '@/lib/http/execution-budget'

const held = () =>
  dbError({ code: '55P03', message: 'could not obtain lock on row in relation "fiscal_periods"' }, null)
const wanted = () => Promise.resolve(true)

describe('retryWhileLocked', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('writes once the lock frees, after the first waits', async () => {
    const write = vi.fn().mockRejectedValueOnce(held()).mockRejectedValueOnce(held()).mockResolvedValueOnce('written')

    const running = retryWhileLocked(write, wanted)
    await vi.runAllTimersAsync()

    await expect(running).resolves.toBe('written')
    expect(write).toHaveBeenCalledTimes(3)
  })

  it('lets any other error through at once, without a wait', async () => {
    const refused = dbError({ code: '55000', message: 'SIE_IMPORT_HOLD: vänta' }, null)
    const write = vi.fn().mockRejectedValue(refused)
    const stillWanted = vi.fn(wanted)

    await expect(retryWhileLocked(write, stillWanted)).rejects.toBe(refused)
    expect(write).toHaveBeenCalledTimes(1)
    expect(stillWanted).not.toHaveBeenCalled()
  })

  it('also waits out a failure the caller names, within the same bound', async () => {
    const away = dbError({ message: 'TypeError: fetch failed' }, null)
    const alsoWhile = (error: unknown) => error === away
    const write = vi.fn().mockRejectedValueOnce(away).mockRejectedValueOnce(held()).mockResolvedValueOnce('written')

    const running = retryWhileLocked(write, wanted, undefined, alsoWhile)
    await vi.runAllTimersAsync()
    await expect(running).resolves.toBe('written')
    expect(write).toHaveBeenCalledTimes(3)

    const never = vi.fn().mockRejectedValue(away)
    const settled = expect(retryWhileLocked(never, wanted, undefined, alsoWhile)).rejects.toBe(away)
    await vi.runAllTimersAsync()
    await settled
    expect(never).toHaveBeenCalledTimes(LOCKED_WRITE_RETRY_DELAYS_MS.length + 1)
    // Only for the caller that named it: the bank sweep's write is not repeated on a lost answer.
    await expect(retryWhileLocked(vi.fn().mockRejectedValue(away), wanted)).rejects.toBe(away)
  })

  it('writes nothing while the read after a wait meets that failure too, and asks again after the next wait', async () => {
    const away = dbError({ message: 'TypeError: fetch failed' }, null)
    const write = vi.fn().mockRejectedValueOnce(away).mockResolvedValueOnce('written')
    const stillWanted = vi.fn().mockRejectedValueOnce(away).mockResolvedValueOnce(true)

    const running = retryWhileLocked(write, stillWanted, undefined, (error) => error === away)
    await vi.runAllTimersAsync()

    await expect(running).resolves.toBe('written')
    expect(stillWanted).toHaveBeenCalledTimes(2)
    expect(write).toHaveBeenCalledTimes(2)
  })

  it('gives up with the lock\'s error after its waits, so a lock that never frees cannot hold the caller', async () => {
    const write = vi.fn().mockRejectedValue(held())

    const running = retryWhileLocked(write, wanted)
    const settled = expect(running).rejects.toMatchObject({ code: '55P03' })
    await vi.runAllTimersAsync()
    await settled

    expect(write).toHaveBeenCalledTimes(LOCKED_WRITE_RETRY_DELAYS_MS.length + 1)
  })

  it('writes nothing after a wait when the write is no longer wanted', async () => {
    const write = vi.fn().mockRejectedValue(held())
    const stillWanted = vi.fn().mockResolvedValue(false)

    const running = retryWhileLocked(write, stillWanted)
    const settled = expect(running).rejects.toMatchObject({ code: '55P03' })
    await vi.runAllTimersAsync()
    await settled

    expect(write).toHaveBeenCalledTimes(1)
    expect(stillWanted).toHaveBeenCalledTimes(1)
  })

  it('waits no more once the caller has no try left, so a shared budget never sleeps for nothing', async () => {
    const write = vi.fn().mockRejectedValue(held())
    const stillWanted = vi.fn(wanted)
    let left = 1
    const mayWait = vi.fn(() => left > 0)
    const wantedAndCounted = vi.fn(async () => {
      left--
      return stillWanted()
    })

    const running = retryWhileLocked(write, wantedAndCounted, mayWait)
    const settled = expect(running).rejects.toMatchObject({ code: '55P03' })
    const started = Date.now()
    await vi.runAllTimersAsync()
    await settled

    // One wait (the first delay), one more try, then no second wait.
    expect(write).toHaveBeenCalledTimes(2)
    expect(wantedAndCounted).toHaveBeenCalledTimes(1)
    expect(Date.now() - started).toBe(LOCKED_WRITE_RETRY_DELAYS_MS[0])
  })

  it('throws ExecutionBudgetExceeded when a wait does not fit the hard stop, and says what the last try met', async () => {
    const lock = held()
    const write = vi.fn().mockRejectedValue(lock)

    const cut = await withExecutionDeadline(Date.now() + 500, 'lock-test', () => retryWhileLocked(write, wanted))
      .catch((error: unknown) => error)

    expect(cut).toBeInstanceOf(ExecutionBudgetExceeded)
    expect((cut as Error).cause).toBe(lock)
    expect(write).toHaveBeenCalledTimes(1)
  })

  it('writes nothing more when the read after a wait ran past the hard stop', async () => {
    const write = vi.fn().mockRejectedValue(held())
    const slowRead = vi.fn(async () => {
      vi.setSystemTime(Date.now() + 10_000)
      return true
    })

    const running = withExecutionDeadline(Date.now() + 5_000, 'lock-test', () => retryWhileLocked(write, slowRead))
    const settled = expect(running).rejects.toBeInstanceOf(ExecutionBudgetExceeded)
    await vi.advanceTimersByTimeAsync(1_000)
    await settled

    expect(slowRead).toHaveBeenCalledTimes(1)
    expect(write).toHaveBeenCalledTimes(1)
  })
})

describe('isLockNotAvailable', () => {
  it('reads the SQLSTATE on a PostgREST error and on one thrown with its code kept', () => {
    expect(isLockNotAvailable({ code: '55P03', message: 'could not obtain lock' })).toBe(true)
    expect(isLockNotAvailable(held())).toBe(true)
  })

  it('is false for every other answer', () => {
    expect(isLockNotAvailable({ code: '55000', message: 'SIE_IMPORT_HOLD' })).toBe(false)
    expect(isLockNotAvailable(new Error('could not obtain lock on row in relation "fiscal_periods"'))).toBe(false)
    expect(isLockNotAvailable(null)).toBe(false)
    expect(isLockNotAvailable(undefined)).toBe(false)
  })
})
