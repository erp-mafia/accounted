'use client'

import { useTranslations } from 'next-intl'
import { Deadline } from '@/types'
import { cn } from '@/lib/utils'
import { HOVER_REVEAL_CLASS, QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { Button } from '@/components/ui/button'
import { isDeadlineOverdue } from '@/lib/calendar/utils'
import { DeadlineMark, deadlineDateLabel, deadlineRelativeLabel } from './DeadlineRow'
import { PencilIcon } from '@/components/icons'

/**
 * System tax deadlines that legally share the skattekonto date ("den 12:e"):
 * for a small monthly-moms employer, moms + AGI (+ debiterad preliminärskatt)
 * all fall due the same day. Rendering them as one grouped row instead of
 * 2-3 identical-date rows keeps the list scannable.
 */
export const SKATTEKONTO_GROUP_TYPES = new Set([
  'moms_monthly',
  'moms_quarterly',
  'moms_yearly',
  'f_skatt',
  'arbetsgivardeklaration',
  'skatteinbetalning',
])

export function isSkattekontoDeadline(d: Deadline): boolean {
  return (
    !d.is_completed &&
    d.source === 'system' &&
    d.tax_deadline_type !== null &&
    SKATTEKONTO_GROUP_TYPES.has(d.tax_deadline_type)
  )
}

interface DeadlineGroupRowProps {
  /** Two or more skattekonto deadlines sharing the same due_date. */
  deadlines: Deadline[]
  onEdit?: (deadline: Deadline) => void
  /** "Markera klar": the list confirms before toggling. */
  onRequestToggle: (deadline: Deadline) => void
}

/**
 * One thread row for all skattekonto obligations on a shared due date
 * (concept scene 17 row language): the date renders once, each obligation is
 * a sub-row with its own quiet "Markera klar".
 */
export function DeadlineGroupCard({ deadlines, onEdit, onRequestToggle }: DeadlineGroupRowProps) {
  const t = useTranslations('deadlines')
  const { canWrite, lockedTitle } = useViewerLock()
  const first = deadlines[0]
  const relative = deadlineRelativeLabel(first.due_date, t)

  return (
    <div className="flex items-start gap-3 py-3 -mx-2 px-2">
      <DeadlineMark deadline={first} />

      <div className="min-w-0 flex-1">
        <p className="text-sm leading-6">
          <span className="tabular-nums text-muted-foreground">
            {deadlineDateLabel(first.due_date)}
          </span>
          <span className="text-muted-foreground"> · </span>
          <span>{t('group_skattekonto_title')}</span>
          {relative && (
            <span className={cn('text-xs', isDeadlineOverdue(first) ? 'text-destructive' : 'text-muted-foreground')}>
              <span className="text-muted-foreground"> · </span>
              {relative}
            </span>
          )}
        </p>

        <div className="mt-1">
          {deadlines.map((deadline) => (
            <div
              key={deadline.id}
              onClick={() => onEdit?.(deadline)}
              className={cn(
                'group flex items-center gap-3 rounded-sm py-1.5 -mx-2 px-2 transition-colors duration-150',
                onEdit && 'cursor-pointer hover:bg-secondary/35',
              )}
            >
              <p className="min-w-0 flex-1 truncate text-sm">{deadline.title}</p>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  onRequestToggle(deadline)
                }}
                disabled={!canWrite}
                title={lockedTitle}
                className={cn(QUIET_LINK_CLASS, HOVER_REVEAL_CLASS, 'shrink-0')}
              >
                {t('group_mark_done')}
              </button>
              {onEdit && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className={cn('-my-1 shrink-0 text-muted-foreground hover:text-foreground', HOVER_REVEAL_CLASS)}
                  aria-label={t('edit_named', { title: deadline.title })}
                  onClick={(e) => {
                    e.stopPropagation()
                    onEdit(deadline)
                  }}
                >
                  <PencilIcon className="h-4 w-4" aria-hidden="true" />
                </Button>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
