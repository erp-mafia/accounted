/**
 * A dialog held busy while the browser leaves for a service is given back
 * when the navigation evidently did not happen (leaving.ts): the tab is
 * shown again, the page comes back from the back-forward cache, or the page
 * is still here after LEAVING_RELEASE_MS. Both connect flows use it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { LEAVING_RELEASE_MS, watchLeaving, type LeavingWatchEnv } from '../leaving'

function fakeEnv() {
  const win = new EventTarget()
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  const env: LeavingWatchEnv = {
    win,
    doc,
    setTimer: (run, ms) => setTimeout(run, ms),
    clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  }
  return { env, win, doc }
}

function pageShow(persisted: boolean): Event {
  return Object.assign(new Event('pageshow'), { persisted })
}

describe('watchLeaving', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('gives the dialog back when the page is still here after a while', () => {
    const { env } = fakeEnv()
    const release = vi.fn()
    watchLeaving(release, env)
    vi.advanceTimersByTime(LEAVING_RELEASE_MS - 1)
    expect(release).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('gives it back when the tab is shown again, not while it is hidden', () => {
    const { env, doc } = fakeEnv()
    const release = vi.fn()
    watchLeaving(release, env)
    doc.visibilityState = 'hidden'
    doc.dispatchEvent(new Event('visibilitychange'))
    expect(release).not.toHaveBeenCalled()
    doc.visibilityState = 'visible'
    doc.dispatchEvent(new Event('visibilitychange'))
    expect(release).toHaveBeenCalledTimes(1)
    // Once: the timer that would have fired later is gone.
    vi.advanceTimersByTime(LEAVING_RELEASE_MS)
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('gives it back when the page comes back from the back-forward cache', () => {
    const { env, win } = fakeEnv()
    const release = vi.fn()
    watchLeaving(release, env)
    win.dispatchEvent(pageShow(false))
    expect(release).not.toHaveBeenCalled()
    win.dispatchEvent(pageShow(true))
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('does nothing once it has stopped watching', () => {
    const { env, doc } = fakeEnv()
    const release = vi.fn()
    const stop = watchLeaving(release, env)
    stop()
    doc.dispatchEvent(new Event('visibilitychange'))
    vi.advanceTimersByTime(LEAVING_RELEASE_MS)
    expect(release).not.toHaveBeenCalled()
  })

  it('is used by the shared connect dialog and by Gmail', () => {
    const src = path.resolve(__dirname, '../../..')
    const shared = fs.readFileSync(path.join(src, 'components/connect/use-connect-dialog.tsx'), 'utf8')
    const gmail = fs.readFileSync(path.join(src, 'components/extensions/general/use-gmail-connect.tsx'), 'utf8')
    for (const hook of [shared, gmail]) {
      expect(hook).toContain('useLeavingRelease(leaving,')
      expect(hook).toContain('setLeaving(true)')
      // The back-forward cache reset stays as it was.
      expect(hook).toContain("window.addEventListener('pageshow', reset)")
    }
  })
})
