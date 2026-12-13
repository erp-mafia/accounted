import type { ReactNode } from 'react'

/**
 * All of a salary calculation's warnings as one toast description. The
 * toaster shows one toast at a time (use-toast TOAST_LIMIT), so a toast per
 * warning left only the last one on screen. Several long warnings can be
 * taller than a phone, so the list scrolls within the screen, by keyboard too.
 */
export function calculationWarningsDescription(warnings: readonly string[]): ReactNode {
  return (
    <div className="max-h-[60vh] space-y-2 overflow-y-auto" tabIndex={0}>
      {warnings.map((warning, index) => (
        <p key={index}>{warning}</p>
      ))}
    </div>
  )
}
