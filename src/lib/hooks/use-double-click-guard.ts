'use client'

import { useCallback, useLayoutEffect, useRef, type MouseEvent } from 'react'

/** The longest pause between the two clicks of a double click (the default on Windows and macOS). */
const DOUBLE_CLICK_MS = 500

/** Whether a click can be the second one of a double click that brought up the question it lands on. */
export function isSecondClick(clickedAt: number, shownAt: number): boolean {
  return clickedAt - shownAt < DOUBLE_CLICK_MS
}

/**
 * One click answers one question. A new question's answers stand where the
 * last question's stood, so the second click of a double click landed on one
 * of them: it answered a question nobody had read, and on the last one it
 * created the company.
 *
 * The returned handler is the onClickCapture of the element the questions are
 * drawn in: no click counts there in the first half second a question is on
 * screen. `question` names the one on screen; what loads into the same
 * question does not start the half second again.
 */
export function useDoubleClickGuard(question: string): (event: MouseEvent) => void {
  const shownAt = useRef(0)
  useLayoutEffect(() => {
    shownAt.current = performance.now()
  }, [question])
  return useCallback((event: MouseEvent) => {
    if (!isSecondClick(event.timeStamp, shownAt.current)) return
    event.preventDefault()
    event.stopPropagation()
  }, [])
}
