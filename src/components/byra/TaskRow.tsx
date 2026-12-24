'use client'

import { useState, type ReactNode } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { ROW_CHECKBOX_HIT_AREA_CLASS, RowFoldout } from '@/components/ui/dry-table'
import { ChatBubbleLeftIcon, ChevronDownIcon } from '@/components/icons'
import { cn } from '@/lib/utils'
import { dayHeading, shortDate, tickedAt } from '@/lib/byra/tasks/format'
import type { TaskOccurrence } from '@/lib/byra/tasks/week'

interface TaskRowProps {
  task: TaskOccurrence
  /** Today in Sweden: a due date in another year names its year. */
  today: string
  /** The owner's name; null when the task has none. */
  ownerName: string | null
  /** The name of whoever ticked it. */
  doneByName: string | null
  /** The rule's schedule in words, or null for a rule that has ended. */
  schedule: string | null
  /** Late list: the row names its own due date. */
  showDate?: boolean
  /** The person can tick and change this client's tasks (a viewer of the client only reads them). */
  canWrite: boolean
  busy: boolean
  onToggle: (task: TaskOccurrence, done: boolean) => void
  /** Null for a rule that has ended: its past days can still be ticked, the rule no longer changes. */
  onEdit: (() => void) | null
  onRemove: (() => void) | null
  /** Under the row, for the task just ticked: how long it took. */
  children?: ReactNode
}

/**
 * One task of the week as one line (design rule 4): the tick, the task and
 * its client, the owner or who ticked it, and a chip only when it deviates
 * (late, no owner). The note, the schedule and the actions fold out under it.
 */
export function TaskRow({
  task,
  today,
  ownerName,
  doneByName,
  schedule,
  showDate = false,
  canWrite,
  busy,
  onToggle,
  onEdit,
  onRemove,
  children,
}: TaskRowProps) {
  const t = useTranslations('byra_tasks')
  const locale = useLocale()
  const [open, setOpen] = useState(false)
  const done = task.done
  const doneMeta = done
    ? doneByName
      ? t('done_meta', { when: tickedAt(done.at, locale), name: doneByName })
      : t('done_meta_unknown', { when: tickedAt(done.at, locale) })
    : null

  return (
    <li className="border-b-hairline">
      <div className="group flex min-h-11 items-center gap-3 px-2 transition-colors duration-150 hover:bg-secondary/35">
        <Checkbox
          checked={done !== null}
          disabled={!canWrite}
          // While a tick is saved the box keeps its focus (a disabled one would drop it) and ignores clicks.
          aria-disabled={busy || undefined}
          onCheckedChange={(value) => {
            if (!busy) onToggle(task, value === true)
          }}
          aria-label={t(done ? 'mark_open' : 'mark_done', { title: task.title, client: task.companyName })}
          className={ROW_CHECKBOX_HIT_AREA_CLASS}
        />
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-2 py-2 text-left text-sm"
        >
          <span className={cn('min-w-0 truncate', done && 'text-muted-foreground line-through')}>
            <span className={cn('font-medium', !done && 'text-foreground')}>{task.title}</span>
            <span className="text-muted-foreground" data-ph-mask="">
              {' · '}
              {task.companyName}
            </span>
          </span>
          {task.note && <ChatBubbleLeftIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />}
        </button>
        {showDate && <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{shortDate(task.dueDate, locale, today)}</span>}
        <span className="hidden max-w-56 shrink-0 truncate text-xs text-muted-foreground sm:inline" data-ph-mask="">
          {doneMeta ?? ownerName}
        </span>
        {!done && task.late && <Badge variant="warning">{t('late_chip')}</Badge>}
        {/* On a phone the title keeps the room; the fold-out names the missing owner. */}
        {!done && !task.ownerId && (
          <Badge variant="outline" className="hidden sm:inline-flex">
            {t('no_owner_chip')}
          </Badge>
        )}
        <ChevronDownIcon
          className={cn('h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform duration-150', open && 'rotate-180')}
          aria-hidden="true"
        />
      </div>
      {children}
      {open && (
        <RowFoldout>
          <div className="space-y-3 pb-3 pl-9 pr-2 pt-1 text-sm">
            {task.note && (
              <p className="whitespace-pre-line text-foreground/80" data-ph-mask="">
                {task.note}
              </p>
            )}
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
              <dt className="text-muted-foreground">{t('detail_due')}</dt>
              <dd>{dayHeading(task.dueDate, locale, today)}</dd>
              {schedule && (
                <>
                  <dt className="text-muted-foreground">{t('detail_schedule')}</dt>
                  <dd>{schedule}</dd>
                </>
              )}
              <dt className="text-muted-foreground">{t('detail_owner')}</dt>
              <dd data-ph-mask="">{ownerName ?? t('no_owner_chip')}</dd>
            </dl>
            {doneMeta && (
              <p className="text-xs text-muted-foreground" data-ph-mask="">
                {doneMeta}
              </p>
            )}
            {canWrite && (onEdit || onRemove) && (
              <div className="flex gap-2">
                {onEdit && (
                  <Button type="button" variant="outline" onClick={onEdit}>
                    {t('edit')}
                  </Button>
                )}
                {onRemove && (
                  <Button type="button" variant="ghost" onClick={onRemove}>
                    {t('remove')}
                  </Button>
                )}
              </div>
            )}
          </div>
        </RowFoldout>
      )}
    </li>
  )
}
