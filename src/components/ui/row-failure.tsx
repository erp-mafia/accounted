'use client'

import * as React from 'react'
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

/**
 * The one failed row of a list and why: `fail(key, reason)` where a row's
 * action fails, `failureFor(key)` under each row, and `clear()` when the next
 * action starts, so a reason never outlives the press after it.
 */
export function useRowFailure() {
  const [failure, setFailure] = React.useState<{ key: string; reason: string } | null>(null)
  const fail = React.useCallback((key: string, reason: string) => setFailure({ key, reason }), [])
  const clear = React.useCallback(() => setFailure(null), [])
  const failureFor = React.useCallback((key: string) => (failure?.key === key ? failure.reason : null), [failure])
  return { failureFor, fail, clear }
}
