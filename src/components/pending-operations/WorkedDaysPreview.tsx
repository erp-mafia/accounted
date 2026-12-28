'use client'

import { useTranslations } from 'next-intl'
import { shiftsText, type DayTimes } from '@/lib/salary/worked-shifts'
import { Fact, FactList } from './preview-parts'

interface StagedDay extends DayTimes {
  work_date: string
  hours: number
}

/** A week. Outside the detail panel a longer list stops there. */
const COMPACT_DAYS = 7

/**
 * The days a proposal registers hours on: the list of gnubok_set_worked_days,
 * or the one day an employee reported. None for a removal, which states how
 * many. Null when the preview states neither.
 */
export function stagedWorkedDays(data: Record<string, unknown>): StagedDay[] | null {
  if (typeof data.would_delete_count === 'number') return []
  const days: unknown[] = Array.isArray(data.days) ? data.days : [data]
  const isDay = (day: unknown): day is StagedDay => {
    const { work_date, hours } = (day ?? {}) as Partial<StagedDay>
    return typeof work_date === 'string' && typeof hours === 'number'
  }
  return days.length > 0 && days.every(isDay) ? days : null
}

/** Whose hours they are, and each day with its hours and the times of its shifts, as the payroll calendar writes them, or how many days are removed. */
export function WorkedDaysPreview({ data, days, detail }: { data: Record<string, unknown>; days: StagedDay[]; detail: boolean }) {
  const t = useTranslations('pending')
  const shown = detail ? days : days.slice(0, COMPACT_DAYS)
  const text = (value: unknown): value is string => typeof value === 'string' && value !== ''
  return (
    <div className="space-y-2">
      <FactList compactClassName="grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        {text(data.employee_name) && <Fact label={t('preview_field.employee_name')}>{data.employee_name}</Fact>}
        {shown.map((day) => (
          <Fact key={day.work_date} label={day.work_date} numeric>
            {[t('preview_hours', { hours: day.hours }), shiftsText(day)].filter(Boolean).join(' · ')}
          </Fact>
        ))}
        {typeof data.would_delete_count === 'number' && (
          <Fact label={t('preview_days_removed')} numeric>
            {data.would_delete_count}
          </Fact>
        )}
        {text(data.decision_note) && (
          <Fact label={t('preview_field.decision_note')} textLength={data.decision_note.length}>
            {data.decision_note}
          </Fact>
        )}
      </FactList>
      {shown.length < days.length && (
        <p className="text-xs text-muted-foreground">{t('preview_entries_more', { count: days.length - shown.length })}</p>
      )}
    </div>
  )
}
