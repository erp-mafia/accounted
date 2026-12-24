'use client'

import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { HOVER_REVEAL_CLASS } from '@/components/ui/dry-table'
import { PencilIcon, TrashIcon } from '@/components/icons'
import { cn } from '@/lib/utils'
import { formatHours } from '@/lib/byra/time/hours'
import type { TimeEntryRow } from '@/lib/byra/time/write'
import { useLineName } from './TimeLineFields'

interface TimeEntryListProps {
  entries: TimeEntryRow[]
  locked: boolean
  onEdit: (entry: TimeEntryRow) => void
  onRemove: (entry: TimeEntryRow) => void
}

/** Hours one by one: what for, what was done, how much of it is billed. */
export function TimeEntryList({ entries, locked, onEdit, onRemove }: TimeEntryListProps) {
  const t = useTranslations('byra_time')
  const locale = useLocale()
  const nameOf = useLineName()
  return (
    <ul className="stagger-enter">
      {entries.map((entry) => {
        const name = [nameOf(entry), entry.activity].filter(Boolean).join(' · ')
        // Said only when they are on an invoice or not the hours worked: on a phone under the name, else beside the hours.
        const billed = entry.invoice_id
          ? t('invoiced')
          : entry.kind !== 'client' || entry.billable_hours === entry.hours
            ? null
            : entry.billable_hours === 0
              ? t('not_billed')
              : t('billed_hours', { hours: formatHours(entry.billable_hours, locale) })
        return (
          <li key={entry.id} className="group flex min-h-11 items-center gap-3 border-b-hairline px-2 py-1.5 transition-colors duration-150 hover:bg-secondary/35">
            <span className="min-w-0 flex-1 text-sm" data-ph-mask="">
              <span className="block sm:truncate">
                <span className="font-medium text-foreground">{nameOf(entry)}</span>
                {entry.activity && <span className="text-muted-foreground"> · {entry.activity}</span>}
              </span>
              {entry.note && <span className="block truncate text-xs text-muted-foreground">{entry.note}</span>}
              {billed && <span className="block text-xs text-muted-foreground sm:hidden">{billed}</span>}
            </span>
            {billed && <span className="hidden shrink-0 text-xs text-muted-foreground sm:block">{billed}</span>}
            {!locked && !entry.invoice_id && (
              <span className={cn('flex shrink-0 items-center gap-1', HOVER_REVEAL_CLASS)}>
                <Button size="icon" variant="ghost" aria-label={t('edit_named', { line: name })} onClick={() => onEdit(entry)}>
                  <PencilIcon className="h-4 w-4" aria-hidden="true" />
                </Button>
                <Button size="icon" variant="ghost" aria-label={t('remove_named', { line: name })} onClick={() => onRemove(entry)}>
                  <TrashIcon className="h-4 w-4" aria-hidden="true" />
                </Button>
              </span>
            )}
            <span className="w-14 shrink-0 text-right text-sm tabular-nums">{t('hours_short', { hours: formatHours(entry.hours, locale) })}</span>
          </li>
        )
      })}
    </ul>
  )
}
