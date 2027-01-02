import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { timersOfTheirOwnFile } from '../own-timers'

/** The worker's file, as the timers see it. */
let turn = 0
const before = { setTimeout: globalThis.setTimeout, setInterval: globalThis.setInterval }

beforeEach(() => {
  vi.useFakeTimers()
  turn = 1
  timersOfTheirOwnFile(() => turn)
})

afterEach(() => {
  vi.useRealTimers()
  Object.assign(globalThis, before)
})

describe('a timer belongs to the test file that set it', () => {
  it('fires in its own file, with its arguments, and can be cleared', () => {
    const fired = vi.fn()
    setTimeout(fired, 10, 'a', 1)
    clearTimeout(setTimeout(fired, 10, 'cleared'))
    vi.advanceTimersByTime(10)
    expect(fired.mock.calls).toEqual([['a', 1]])
  })

  it('never fires once the worker is on another file, neither a timeout nor an interval', () => {
    const fired = vi.fn()
    setInterval(fired, 10)
    vi.advanceTimersByTime(20)
    expect(fired).toHaveBeenCalledTimes(2)

    setTimeout(fired, 10)
    turn = 2
    vi.advanceTimersByTime(100)
    expect(fired).toHaveBeenCalledTimes(2)

    setTimeout(fired, 10)
    vi.advanceTimersByTime(10)
    expect(fired).toHaveBeenCalledTimes(3)
  })

  it('never fires once the page it was set on is gone, and is not held by a page it was not set on', () => {
    const fired = vi.fn()
    setTimeout(fired, 30, 'before the page')
    vi.stubGlobal('document', {})
    setInterval(fired, 10, 'on the page')
    vi.advanceTimersByTime(20)
    expect(fired.mock.calls).toEqual([['on the page'], ['on the page']])

    vi.unstubAllGlobals()
    vi.advanceTimersByTime(20)
    expect(fired.mock.calls.slice(2)).toEqual([['before the page']])

    // The next test's page is another page.
    vi.stubGlobal('document', {})
    vi.advanceTimersByTime(100)
    vi.unstubAllGlobals()
    expect(fired).toHaveBeenCalledTimes(3)
  })

  it('keeps what a package reads off the function, such as its promise version', async () => {
    vi.useRealTimers()
    Object.assign(globalThis, before)
    timersOfTheirOwnFile(() => turn)
    await expect(promisify(setTimeout)(1, 'done')).resolves.toBe('done')
  })
})
