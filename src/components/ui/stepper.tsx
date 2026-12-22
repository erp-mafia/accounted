import { Fragment, useEffect, useRef, type KeyboardEvent } from 'react'
import { CheckIcon } from '@/components/icons'
import { cn } from '@/lib/utils'

/** The ids that tie a step's tab to its panel (aria-controls, aria-labelledby): the page's panels take the same. */
export function stepperIds(base: string, step: number): { tab: string; panel: string } {
  return { tab: `${base}-tab-${step}`, panel: `${base}-panel-${step}` }
}

export interface StepperStep {
  label: string
  /** The step's status in a word or two, under its label. */
  sub?: string | null
  done: boolean
  /** The status needs attention. */
  warn?: boolean
}

/**
 * The header of a guided process on one page (Moms, INK2, INK3): its steps in
 * a row, each with its status, and a click to any of them. The step's content
 * is the page's; StepBar carries the way on.
 */
export function Stepper({
  steps,
  active,
  onSelect,
  label,
  idBase,
}: {
  steps: readonly StepperStep[]
  /** Counted from 1. */
  active: number
  onSelect: (step: number) => void
  /** What the steps are of, for a screen reader. */
  label: string
  /** With it, each tab names its panel (stepperIds); the page gives its panels the same ids. */
  idBase?: string
}) {
  // On a narrow screen the row scrolls sideways: the step that is open stays in view.
  const listRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const list = listRef.current
    const tab = list?.querySelector<HTMLElement>('[aria-selected="true"]')
    if (!list || !tab) return
    const { left, right } = list.getBoundingClientRect()
    const box = tab.getBoundingClientRect()
    if (box.left < left) list.scrollLeft -= left - box.left
    else if (box.right > right) list.scrollLeft += box.right - right
  }, [active])
  // A tab list is one stop for Tab, the open step; the arrow keys, Home and
  // End move between the steps and open them, as a click does.
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, i: number) => {
    const moves: Partial<Record<string, number>> = {
      ArrowRight: (i + 1) % steps.length,
      ArrowLeft: (i - 1 + steps.length) % steps.length,
      Home: 0,
      End: steps.length - 1,
    }
    const to = moves[event.key]
    if (to === undefined) return
    event.preventDefault()
    listRef.current?.querySelectorAll<HTMLElement>('[role="tab"]')[to]?.focus()
    onSelect(to + 1)
  }
  return (
    <div ref={listRef} className="flex w-full items-center gap-3 overflow-x-auto px-1" role="tablist" aria-label={label}>
      {steps.map((step, i) => {
        const n = i + 1
        return (
          <Fragment key={n}>
            {i > 0 && <span className="h-px min-w-4 flex-1 bg-border" aria-hidden="true" />}
            <button
              type="button"
              role="tab"
              id={idBase && stepperIds(idBase, n).tab}
              aria-controls={idBase && stepperIds(idBase, n).panel}
              aria-selected={active === n}
              tabIndex={active === n ? 0 : -1}
              onClick={() => onSelect(n)}
              onKeyDown={(event) => onKeyDown(event, i)}
              className="group flex shrink-0 items-center gap-2 text-left"
            >
              <span
                className={cn(
                  'flex h-7 w-7 shrink-0 items-center justify-center rounded-full border text-xs tabular-nums transition-colors duration-150',
                  step.done
                    ? 'border-success/40 text-success'
                    : active === n
                      ? 'border-foreground bg-foreground text-background'
                      : 'border-border text-muted-foreground group-hover:border-foreground/30',
                )}
              >
                {step.done ? <CheckIcon className="h-3.5 w-3.5" aria-hidden="true" /> : n}
              </span>
              <span className="leading-tight">
                <span
                  className={cn(
                    'block text-xs transition-colors duration-150',
                    active === n ? 'font-medium' : 'text-muted-foreground group-hover:text-foreground',
                  )}
                >
                  {step.label}
                </span>
                {step.sub && (
                  <span className={cn('block text-xs tabular-nums', step.warn ? 'text-attn' : 'text-muted-foreground')}>
                    {step.sub}
                  </span>
                )}
              </span>
            </button>
          </Fragment>
        )
      })}
    </div>
  )
}
