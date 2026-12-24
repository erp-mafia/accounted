'use client'

import * as React from 'react'
import { sayUnlessShown, useFailure } from '@/components/ui/lost-failure'
import { cn } from '@/lib/utils'

/**
 * A row action that failed says so in one short red line directly under the
 * row it was asked from, never in a toast (design.md convention 17: a failed
 * action says so where the action is; founder call 2026-12-22 for rows). The
 * same 12px line as a dialog's DialogFailure. Renders nothing without a
 * reason, so a row can always carry it:
 *
 *   <RowFailure>{failureFor(member.id)}</RowFailure>
 */
export function RowFailure({ children, className }: { children?: React.ReactNode; className?: string }) {
  if (!children) return null
  return (
    <p role="alert" className={cn('text-[12px] leading-4 text-destructive', className)}>
      {children}
    </p>
  )
}

const NONE: Partial<Record<string, string>> = {}

/**
 * The failed rows of a list and why: `fail(key, reason)` where a row's action
 * fails, `failureFor(key)` under each row, and `clear()` when the next action
 * starts, so a reason never outlives the press after it. A reason whose row is
 * not on the page is said in a toast (lost-failure.ts): the list was read
 * again and the row went, or the page was left.
 */
export function useRowFailure() {
  const [failures, setFailures] = React.useState(NONE)
  const callOff = React.useRef<Record<string, () => void>>({})
  const fail = React.useCallback((key: string, reason: string) => {
    setFailures((held) => ({ ...held, [key]: reason }))
    callOff.current[key]?.()
    callOff.current[key] = sayUnlessShown(reason)
  }, [])
  const clear = React.useCallback(() => {
    setFailures(NONE)
    Object.values(callOff.current).forEach((off) => off())
  }, [])
  const failureFor = React.useCallback((key: string) => failures[key] ?? null, [failures])
  return { failureFor, fail, clear }
}

/**
 * The top bar's one failure and why (founder call 2026-12-23): `fail(reason)`
 * where a top-bar action fails, `failure` into PageHeader's `failure` (or a
 * PageHeaderFailure after a hand-rolled header), and `clear()` when the next
 * action starts. A top-bar action has no row or footer to say it under, so
 * the bar has its own line.
 */
export function useHeaderFailure() {
  const [failure, fail] = useFailure()
  const clear = React.useCallback(() => fail(null), [fail])
  return { failure, fail, clear }
}
