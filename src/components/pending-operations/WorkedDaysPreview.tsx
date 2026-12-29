'use client'

import { useTranslations } from 'next-intl'
import { shiftsText, type DayTimes } from '@/lib/salary/worked-shifts'
import { COMPACT_DAYS, compactDays, compactText } from './compact'
import { Fact, FactList, ValueChange } from './preview-parts'

interface DayHours extends DayTimes {
  hours: number
  notes?: string | null
}

interface StagedDay extends DayHours {
  work_date: string
  /** The registered day this one writes over (withReplacedDay). */
  replaces?: DayHours
  /** The later salary run that pays the hours, when the day's own run is paid already. */
  carried_to_run_id?: string | null
}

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

/**
 * Whose hours they are, and each day with its hours, the times of its shifts
 * as the payroll calendar writes them, its note, and what it writes over (only
 * on which dates, when the key that proposed it may not read the calendar); or
 * how many days are removed. For hours an employee reported, the decision and
 * what the two say to each other as well.
 */
export function WorkedDaysPreview({ data, days, detail }: { data: Record<string, unknown>; days: StagedDay[]; detail: boolean }) {
  const t = useTranslations('pending')
  const shown = detail ? days : days.slice(0, COMPACT_DAYS)
  const more = days.length - shown.length
  const replacedMore = days.slice(shown.length).filter((day) => day.replaces).length
  const overwritten = compactDays(Array.isArray(data.overwritten_dates) ? data.overwritten_dates : [], detail, (count) => t('preview_entries_more', { count }))
  const text = (value: unknown): value is string => typeof value === 'string' && value !== ''
  const line = (...parts: string[]) => parts.filter((part) => part !== '').join(' · ')
  const note = (value: string) => (detail ? value : compactText(value))
  const worked = (day: DayHours, notes = day.notes) => line(t('preview_hours', { hours: day.hours }), shiftsText(day), note(notes ?? ''))
  // What an employee wrote becomes the day's note: shown below as their message, and on the day only when it takes another note's place.
  const saidBelow = (day: StagedDay) => day.notes === data.employee_note && !day.replaces?.notes
  const registered = (day: StagedDay) => line(worked(day, saidBelow(day) ? '' : day.notes), day.carried_to_run_id ? t('preview_day_carried') : '')
  const message = (key: 'employee_note' | 'decision_note') => {
    const value = data[key]
    return text(value) && <Fact label={t(`preview_field.${key}`)} textLength={value.length}>{value}</Fact>
  }
  return (
    <div className="space-y-2">
      <FactList compactClassName="grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        {(data.decision === 'approve' || data.decision === 'reject') && (
          <Fact label={t('preview_field.decision')}>{t(`preview_value.decision.${data.decision}`)}</Fact>
        )}
        {text(data.employee_name) && <Fact label={t('preview_field.employee_name')}>{data.employee_name}</Fact>}
        {shown.map((day) => (
          <Fact key={day.work_date} label={day.work_date} numeric>
            {day.replaces ? <ValueChange before={worked(day.replaces)} after={registered(day)} /> : registered(day)}
          </Fact>
        ))}
        {overwritten.length > 0 && (
          <Fact label={t('preview_field.overwritten_days')} numeric>
            {overwritten.join(', ')}
          </Fact>
        )}
        {typeof data.would_delete_count === 'number' && (
          <Fact label={t('preview_days_removed')} numeric>
            {data.would_delete_count}
          </Fact>
        )}
        {message('employee_note')}
        {message('decision_note')}
      </FactList>
      {more > 0 && (
        <p className="text-xs text-muted-foreground">
          {replacedMore > 0 ? t('preview_days_more_replaced', { count: more, replaced: replacedMore }) : t('preview_entries_more', { count: more })}
        </p>
      )}
    </div>
  )
}
