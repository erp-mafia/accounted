'use client'

import { useTranslations } from 'next-intl'
import { cn } from '@/lib/utils'
import {
  stageIndex,
  type SupplierInvoiceLadderStage,
  type SupplierInvoiceStage,
} from '@/lib/supplier-invoices/stages'

/**
 * The invoice page's stage strip: one line per Inköp stage, the stage name
 * and, on a done or current cell, the date it happened. A future cell is
 * the name alone; what each step takes lives behind the page's "?".
 */
export function StageSteps({
  stages,
  current,
  currentLabel,
  dateOf,
}: {
  stages: readonly SupplierInvoiceLadderStage[]
  current: SupplierInvoiceStage
  /** What the current stage is called when the page knows it better than its name ("Betalas 20 dec"); it carries its own day. */
  currentLabel?: string
  /** The date a done or current stage happened, or null when there is none. */
  dateOf: (stage: SupplierInvoiceLadderStage) => string | null
}) {
  const t = useTranslations('supplier_invoices')
  const idx = stageIndex(current)
  return (
    <div className="mb-6 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
      {stages.map((s) => {
        const i = stageIndex(s)
        const state: 'done' | 'now' | 'todo' = idx < 0 ? 'todo' : i < idx ? 'done' : i === idx ? 'now' : 'todo'
        const label = state === 'now' ? currentLabel : undefined
        const date = state === 'todo' || label ? null : dateOf(s)
        return (
          <div
            key={s}
            className={cn(
              'flex min-w-0 flex-col items-start gap-1 rounded-sm border border-border px-3 py-2',
              state === 'now' && 'bg-secondary shadow-[inset_0_-2px_0_hsl(var(--foreground))]',
            )}
          >
            <span
              className={cn(
                'text-xs font-semibold [overflow-wrap:anywhere]',
                state === 'done' ? 'text-success' : state === 'now' ? 'text-foreground' : 'text-muted-foreground',
              )}
            >
              {label ?? t(`stage_${s}`)}
            </span>
            {date && <span className="text-xs tabular-nums text-foreground/80">{date}</span>}
          </div>
        )
      })}
    </div>
  )
}
