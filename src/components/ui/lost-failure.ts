'use client'

import { useCallback, useRef, useState } from 'react'
import { toast } from '@/components/ui/use-toast'

/** How often the page is asked whether it shows a reason. */
const LOOK_MS = 50
/** A reason that has stood on the page for this long has been seen. */
const SEEN_MS = 1000
/** It may be off the page for this long: a list that is read again shows a skeleton in between. */
const AWAY_MS = 2000

/**
 * The page's red line (DialogFailure, RowFailure, PageHeaderFailure) that says
 * `reason` now. The line it stood in at the last look still says it when the
 * words differ: a browser that translates the page puts its own in.
 */
function lineSaying(reason: string, last: Element | undefined) {
  const lines = Array.from(document.querySelectorAll('[role="alert"]')).filter((line) => line.getClientRects().length > 0)
  return lines.find((line) => line === last || line.textContent?.includes(reason))
}

/**
 * A failed action says so where the action is (design.md convention 17), and
 * that place can be gone when the answer comes, or go with it: the dialog was
 * closed or the page left while the request ran, the row went when the list
 * was read again, the section is folded. A reason the page has not shown for
 * long enough to be seen is said in a toast instead, so a refusal is never
 * dropped.
 *
 * The page is asked, not the caller: well over a hundred places draw a reason,
 * each on conditions of its own. The hooks that hold one (useFailure below,
 * useRowFailure) hand it here. Returns how to call it off, for when the reason
 * is cleared: one that is off the page by then is still said.
 */
export function sayUnlessShown(reason: string): () => void {
  let line: Element | undefined
  let stood = 0
  let away = 0
  const timer = setInterval(() => {
    line = lineSaying(reason, line)
    if (line) stood += LOOK_MS
    away = line ? 0 : away + LOOK_MS
    if (stood < SEEN_MS && away < AWAY_MS) return
    clearInterval(timer)
    if (away) toast({ title: reason, variant: 'destructive' })
  }, LOOK_MS)
  return () => {
    if (!away) clearInterval(timer)
  }
}

/**
 * Why an action failed, or null: `fail(reason)` where it fails and
 * `fail(null)` when it is pressed again.
 *
 * A reason belongs to the opening of the dialog it was asked in. It is gone
 * when the dialog opens again, and an answer that comes after that is not
 * drawn in the new opening, which may be about another row. So `fail` is a new
 * function for each opening.
 */
export function useFailure(open?: boolean) {
  const [shown, setShown] = useState({ open, opening: 0, reason: null as string | null })
  if (shown.open !== open) setShown({ open, opening: shown.opening + 1, reason: null })
  const { opening, reason: failure } = shown
  const callOff = useRef<Record<number, () => void>>({})
  const fail = useCallback(
    (reason: string | null) => {
      setShown((now) => (now.opening === opening && now.reason !== reason ? { ...now, reason } : now))
      callOff.current[opening]?.()
      if (reason) callOff.current[opening] = sayUnlessShown(reason)
    },
    [opening],
  )
  return [failure, fail] as const
}
