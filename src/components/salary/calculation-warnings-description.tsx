import type { ReactNode } from 'react'

/**
 * All of a salary calculation's warnings as one toast description. The
 * toaster shows one toast at a time (use-toast TOAST_LIMIT), so a toast per
 * warning left only the last one on screen.
 */
export function calculationWarningsDescription(warnings: readonly string[]): ReactNode {
  if (warnings.length === 1) return warnings[0]
  return (
    <div className="space-y-2">
      {warnings.map((warning, index) => (
        <p key={index}>{warning}</p>
      ))}
    </div>
  )
}
