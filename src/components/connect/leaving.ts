'use client'

import { useEffect, useRef } from 'react'

/**
 * How long a press that is leaving for a service (its consent page, in the
 * same tab) may hold its dialog busy while the page is still here. Past it
 * the navigation is taken as one that will not happen, and the dialog can be
 * closed again.
 */
export const LEAVING_RELEASE_MS = 12_000

/** What watchLeaving listens to: the window, the document and the timers, so a test can hand in its own. */
export interface LeavingWatchEnv {
  win: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>
  doc: Pick<EventTarget, 'addEventListener' | 'removeEventListener'> & { visibilityState: string }
  setTimer: (run: () => void, ms: number) => unknown
  clearTimer: (timer: unknown) => void
}

function browserEnv(): LeavingWatchEnv {
  return {
    win: window,
    doc: document,
    setTimer: (run, ms) => window.setTimeout(run, ms),
    clearTimer: (timer) => window.clearTimeout(timer as number),
  }
}

/**
 * Watches a page that has asked the browser to leave for a service, and
 * calls `release` once (then stops) when the page is evidently still in use:
 * the tab is shown again after being hidden, the page comes back from the
 * back-forward cache, or LEAVING_RELEASE_MS pass with the page still here.
 * Returns the function that stops watching.
 */
export function watchLeaving(release: () => void, env: LeavingWatchEnv = browserEnv()): () => void {
  let done = false
  const finish = () => {
    if (done) return
    stop()
    release()
  }
  const onVisibility = () => {
    if (env.doc.visibilityState === 'visible') finish()
  }
  const onPageShow = (event: Event) => {
    if ((event as PageTransitionEvent).persisted) finish()
  }
  const timer = env.setTimer(finish, LEAVING_RELEASE_MS)
  env.doc.addEventListener('visibilitychange', onVisibility)
  env.win.addEventListener('pageshow', onPageShow)
  function stop() {
    if (done) return
    done = true
    env.clearTimer(timer)
    env.doc.removeEventListener('visibilitychange', onVisibility)
    env.win.removeEventListener('pageshow', onPageShow)
  }
  return stop
}

/**
 * While `leaving` is true, watchLeaving runs and `release` is called when the
 * page turns out to be still here, so a dialog held busy for a navigation
 * that never happened can be closed again (use-connect-dialog.tsx,
 * use-gmail-connect.tsx).
 */
export function useLeavingRelease(leaving: boolean, release: () => void): void {
  const latest = useRef(release)
  useEffect(() => {
    latest.current = release
  })
  useEffect(() => {
    if (!leaving) return
    return watchLeaving(() => latest.current())
  }, [leaving])
}
