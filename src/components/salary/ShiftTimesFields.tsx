'use client'

/**
 * When the days of the payroll calendar's dialog were worked: one row per
 * shift, from and to. A break is the time between two rows, which is how the
 * register keeps it (lib/salary/worked-shifts.ts) and what the OB rules read.
 */
import { useId, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { PlusIcon, XMarkIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { HelpPopover } from '@/components/ui/help-popover'
import { Input } from '@/components/ui/input'
import { emptyShiftRow, type ShiftRow } from '@/lib/salary/shift-rows'
import { MAX_SHIFTS_PER_DAY } from '@/lib/salary/worked-shifts'

export function ShiftTimesFields({
  rows,
  onChange,
  help,
  note,
}: {
  /** Never empty: a day without times has one empty row. */
  rows: ShiftRow[]
  onChange: (rows: ShiftRow[]) => void
  help: ReactNode
  /** What the times and the hours say together, when there is something to say. */
  note?: ReactNode
}) {
  const t = useTranslations('salary_calendar')
  const labelId = useId()
  const patch = (index: number, change: Partial<ShiftRow>) =>
    onChange(rows.map((row, i) => (i === index ? { ...row, ...change } : row)))

  return (
    <div role="group" aria-labelledby={labelId} className="space-y-1.5">
      <div className="flex items-center gap-1.5">
        <span id={labelId} className="text-xs font-medium">{t('times_label')}</span>
        <HelpPopover>{help}</HelpPopover>
      </div>
      {rows.map((row, index) => (
        <div key={index} className="flex items-center gap-2">
          <Input
            type="time"
            value={row.start}
            onChange={(e) => patch(index, { start: e.target.value.slice(0, 5) })}
            aria-label={t('shift_start', { number: index + 1 })}
            className="min-w-0 flex-1 tabular-nums"
          />
          <span className="text-xs text-muted-foreground">{t('times_to')}</span>
          <Input
            type="time"
            value={row.end}
            onChange={(e) => patch(index, { end: e.target.value.slice(0, 5) })}
            aria-label={t('shift_end', { number: index + 1 })}
            className="min-w-0 flex-1 tabular-nums"
          />
          {rows.length > 1 && (
            <Button
              type="button"
              variant="ghost"
              onClick={() => onChange(rows.filter((_, i) => i !== index))}
              aria-label={t('shift_remove', { number: index + 1 })}
            >
              <XMarkIcon className="h-4 w-4" />
            </Button>
          )}
        </div>
      ))}
      {note && <p className="text-xs text-muted-foreground">{note}</p>}
      {rows.length < MAX_SHIFTS_PER_DAY && (
        <Button type="button" variant="ghost" className="-ml-3" onClick={() => onChange([...rows, emptyShiftRow()])}>
          <PlusIcon className="h-4 w-4" />
          {t('shift_add')}
        </Button>
      )}
    </div>
  )
}
