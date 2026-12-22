'use client'

import { useId, useState, type ReactNode } from 'react'
import { ChevronDownIcon, ChevronRightIcon } from '@/components/icons'
import { HelpPopover, type HelpPopoverContent } from '@/components/ui/help-popover'
import { cn } from '@/lib/utils'

/** A part of a declaration page under its small heading, with what can be looked up behind a "?". */
export function DeclarationSection({ title, help, children }: { title: string; help?: HelpPopoverContent; children: ReactNode }) {
  return (
    <section>
      <div className="mb-1 flex items-center gap-2 px-1">
        <h3 className="font-sans text-xs font-medium text-muted-foreground">{title}</h3>
        {help && <HelpPopover>{help}</HelpPopover>}
        <div className="h-px flex-1 bg-border/60" />
      </div>
      <div className="px-1 pt-2">{children}</div>
    </section>
  )
}

/**
 * A part of the declaration folded to one row, its name and its sum: opened
 * by the row. On paper it is always open, since a printed declaration is the
 * whole one.
 */
export function DeclarationFold({ title, amount, children }: { title: string; amount?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const contentId = useId()
  const Chevron = open ? ChevronDownIcon : ChevronRightIcon
  return (
    <div className="border-b-hairline last:border-0">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={contentId}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-1 rounded-sm py-2 text-left text-[13px] transition-colors hover:bg-secondary/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center" aria-hidden="true">
          <Chevron className="h-4 w-4" />
        </span>
        <span className="min-w-0 flex-1">{title}</span>
        {/* translate="no": a translated page would keep a figure's old value once React updates it. */}
        {amount && (
          <span translate="no" className="shrink-0 tabular-nums">
            {amount}
          </span>
        )}
      </button>
      <div id={contentId} className={cn('pb-4 pl-7', !open && 'hidden print:block')}>
        {children}
      </div>
    </div>
  )
}
