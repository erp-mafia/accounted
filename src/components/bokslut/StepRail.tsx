'use client'

import { CheckIcon } from '@/components/icons'
import { cn } from '@/lib/utils'

/**
 * Stegen (concept scene 34): a numbered row of steps whose dots walk
 * check -> filled -> number. Shared by the bokslut guide and the
 * årsredovisning page so both flows read the same way.
 *
 * The caller decides each step's state and which steps can be selected:
 * the bokslut guide only lets the user go back, the årsredovisning page
 * scrolls to any step's section.
 *
 * `stacked` puts each label under its dot in equal columns, for a rail of
 * many steps that should read at a glance without scrolling sideways (the
 * nine-step årsredovisning). On a phone it shows the dots only; the step's
 * own heading names it.
 */
export interface StepRailStep {
  key: string
  label: string
  state: 'done' | 'current' | 'upcoming'
  /** Short status under the label ("klart", "3 fel"). */
  sub?: string | null
  /** The sub reads as an attention line (ochre), e.g. a blocker count. */
  warn?: boolean
}

function StepDot({ step, index }: { step: StepRailStep; index: number }) {
  return (
    <span
      className={cn(
        'flex h-7 w-7 shrink-0 items-center justify-center rounded-full border text-xs tabular-nums transition-colors duration-150',
        step.state === 'done'
          ? 'border-success/40 text-success'
          : step.state === 'current'
            ? 'border-foreground bg-foreground text-background'
            : 'border-border text-muted-foreground',
      )}
    >
      {step.state === 'done' ? <CheckIcon className="h-3.5 w-3.5" aria-hidden="true" /> : index + 1}
    </span>
  )
}

interface StepRailProps {
  steps: StepRailStep[]
  ariaLabel: string
  /** Steps without a handler, or for which `canSelect` is false, are inert. */
  onSelect?: (key: string) => void
  canSelect?: (step: StepRailStep, index: number) => boolean
  /** Tighter gaps for rails with many steps. */
  compact?: boolean
  /** Labels under the dots, in equal columns (see the component comment). */
  stacked?: boolean
  className?: string
}

export function StepRail({
  steps,
  ariaLabel,
  onSelect,
  canSelect,
  compact = false,
  stacked = false,
  className,
}: StepRailProps) {
  if (stacked) return <StackedStepRail steps={steps} ariaLabel={ariaLabel} onSelect={onSelect} canSelect={canSelect} className={className} />
  return (
    <nav aria-label={ariaLabel} className={cn('w-full', className)}>
      <ol className={cn('flex w-full items-center overflow-x-auto px-1', compact ? 'gap-2' : 'gap-3')}>
        {steps.map((step, i) => {
          const selectable = Boolean(onSelect) && (canSelect ? canSelect(step, i) : true)
          return (
            <li
              key={step.key}
              className={cn(
                'flex items-center',
                i > 0 ? 'flex-1' : 'shrink-0',
                compact ? 'gap-2' : 'gap-3',
              )}
            >
              {i > 0 && (
                <span
                  className={cn('h-px flex-1 bg-border', compact ? 'min-w-3' : 'min-w-4')}
                  aria-hidden="true"
                />
              )}
              <button
                type="button"
                aria-current={step.state === 'current' ? 'step' : undefined}
                disabled={!selectable}
                onClick={() => {
                  if (selectable) onSelect?.(step.key)
                }}
                className={cn(
                  'group flex shrink-0 items-center gap-2 text-left',
                  !selectable && 'cursor-default',
                )}
              >
                <StepDot step={step} index={i} />
                <span className="leading-tight">
                  <span
                    className={cn(
                      'block text-xs transition-colors duration-150',
                      step.state === 'current'
                        ? 'font-medium'
                        : cn('text-muted-foreground', selectable && 'group-hover:text-foreground'),
                    )}
                  >
                    {step.label}
                  </span>
                  {step.sub && (
                    <span
                      className={cn(
                        'block text-xs tabular-nums',
                        step.warn ? 'text-attn' : 'text-muted-foreground',
                      )}
                    >
                      {step.sub}
                    </span>
                  )}
                </span>
              </button>
            </li>
          )
        })}
      </ol>
    </nav>
  )
}

function StackedStepRail({
  steps,
  ariaLabel,
  onSelect,
  canSelect,
  className,
}: Omit<StepRailProps, 'compact' | 'stacked'>) {
  return (
    <nav aria-label={ariaLabel} className={cn('w-full', className)}>
      <ol className="grid w-full" style={{ gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))` }}>
        {steps.map((step, i) => {
          const selectable = Boolean(onSelect) && (canSelect ? canSelect(step, i) : true)
          const previousDone = i > 0 && steps[i - 1].state === 'done'
          return (
            <li key={step.key} className="relative flex justify-center">
              {i > 0 && (
                <span
                  className={cn(
                    'absolute top-3.5 right-[calc(50%+20px)] h-px w-[calc(100%-40px)]',
                    previousDone ? 'bg-success/30' : 'bg-border',
                  )}
                  aria-hidden="true"
                />
              )}
              <button
                type="button"
                aria-current={step.state === 'current' ? 'step' : undefined}
                aria-label={step.sub ? `${step.label}, ${step.sub}` : step.label}
                disabled={!selectable}
                onClick={() => {
                  if (selectable) onSelect?.(step.key)
                }}
                className={cn(
                  'group flex w-full min-w-0 flex-col items-center gap-[7px] rounded-lg px-1 text-center',
                  !selectable && 'cursor-default',
                )}
              >
                <StepDot step={step} index={i} />
                {/* A long name breaks only where its label puts a soft hyphen. */}
                <span className="hidden max-w-full leading-tight hyphens-manual sm:block" aria-hidden="true">
                  <span
                    className={cn(
                      'block text-xs leading-[15px] transition-colors duration-150',
                      step.state === 'current'
                        ? 'font-medium text-strong'
                        : cn('text-muted-foreground', selectable && 'group-hover:text-foreground'),
                    )}
                  >
                    {step.label}
                  </span>
                  {step.sub && (
                    <span
                      className={cn(
                        'mt-px block text-xs leading-4 tabular-nums',
                        step.warn ? 'text-attn' : step.state === 'done' ? 'text-success' : 'text-muted-foreground',
                      )}
                    >
                      {step.sub}
                    </span>
                  )}
                </span>
              </button>
            </li>
          )
        })}
      </ol>
    </nav>
  )
}
