'use client'

import { useEffect, useMemo, useSyncExternalStore } from 'react'

/**
 * Which of a client connect link's steps turned done since the person last
 * saw the link in this tab: a step finished in another tab (Skatteverket,
 * Kivra) or through the bank's pages, which come back with a full page load.
 * Such a step lands its check with the onboarding's stamp; a first visit
 * lands nothing. What was seen is kept per link in the tab's sessionStorage,
 * as the way back from the bank is (return-to-link.ts), and written when the
 * person leaves the page or its tab: what they saw last is what they saw
 * before going to the step.
 */

const PREFIX = 'accounted:client-link-seen:'

/** The steps done now that were not done when last seen; none when nothing was seen yet. */
export function newlyDone(seen: readonly string[] | null, done: readonly string[]): string[] {
  if (seen === null) return []
  return done.filter((step) => !seen.includes(step))
}

/** The stored list as written, or null; a raw string, so the snapshot is stable between reads. */
function readRaw(key: string): string | null {
  try {
    return window.sessionStorage.getItem(key)
  } catch {
    // Storage blocked: nothing seen, nothing lands.
    return null
  }
}

/** The stored list, or null when there is none or it does not parse. */
export function parseSeen(raw: string | null): string[] | null {
  if (raw === null) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed.filter((step): step is string => typeof step === 'string') : null
  } catch {
    // A value this page did not write: read as nothing seen, so nothing lands.
    return null
  }
}

function writeSeen(key: string, done: readonly string[]): void {
  try {
    window.sessionStorage.setItem(key, JSON.stringify(done))
  } catch {
    // Storage blocked: the next visit lands nothing.
  }
}

// The list changes only when this page writes it, between renders: nothing to subscribe to.
const noSubscription = () => () => {}

/** The steps that land their check now. `linkId` names the link (its token); `done` the steps done now. */
export function useNewlyDone(linkId: string, done: readonly string[]): ReadonlySet<string> {
  const key = `${PREFIX}${linkId}`
  const doneKey = done.join(',')
  // The server and the first render see nothing stored, so nothing lands before hydration.
  const raw = useSyncExternalStore(noSubscription, () => readRaw(key), () => null)
  const landing = useMemo(() => new Set(newlyDone(parseSeen(raw), doneKey ? doneKey.split(',') : [])), [raw, doneKey])

  useEffect(() => {
    const now = doneKey ? doneKey.split(',') : []
    const remember = () => writeSeen(key, now)
    // A first visit: what is done already counts as seen.
    if (readRaw(key) === null) remember()
    const onHidden = () => {
      if (document.visibilityState === 'hidden') remember()
    }
    window.addEventListener('pagehide', remember)
    document.addEventListener('visibilitychange', onHidden)
    return () => {
      window.removeEventListener('pagehide', remember)
      document.removeEventListener('visibilitychange', onHidden)
    }
  }, [key, doneKey])

  return landing
}
