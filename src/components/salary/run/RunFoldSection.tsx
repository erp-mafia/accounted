'use client'

import { useState, type ReactNode } from 'react'
import { ChevronRightIcon } from '@/components/icons'
import { cn } from '@/lib/utils'

/**
 * A run-page section that is reference, not the step: the kicker line itself
 * opens and closes it, closed until asked for (open from the start with
 * `defaultOpen`). The run page folds its underlag (the calculation per
 * employee, the verifikat and the AGI figures) this way, so the employees,
 * their totals and the step fit one screen.
 */
export function RunFoldSection({ kicker, defaultOpen = false, children }: { kicker: string; defaultOpen?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <section>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 border-b-hairline pb-2 text-left text-xs font-medium text-muted-foreground transition-colors duration-150 hover:text-foreground"
      >
        <ChevronRightIcon className={cn('h-3 w-3 transition-transform duration-150', open && 'rotate-90')} aria-hidden />
        <span data-ph-unmask="">{kicker}</span>
      </button>
      {open && <div className="mt-6">{children}</div>}
    </section>
  )
}
