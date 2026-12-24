'use client'

import { useState, type FormEvent } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { HOVER_REVEAL_CLASS, LIST_BLEED_CLASS } from '@/components/ui/dry-table'
import { HelpPopover } from '@/components/ui/help-popover'
import { Input } from '@/components/ui/input'
import { RowFailure } from '@/components/ui/row-failure'
import { PencilIcon } from '@/components/icons'
import { cn } from '@/lib/utils'
import { dayHeading } from '@/lib/byra/tasks/format'
import { parseHoursInput } from '@/lib/byra/time/hours'
import { workedActivity, type WorkedDay } from '@/lib/byra/time/worked'
import { timeOfDayStockholm } from '@/lib/dates/iso'
import type { TimeEntryBody, TimeRegister } from './use-time-register'

/** Rows shown before the rest is asked for. */
const SHOWN = 6

/** What a row starts an entry with: everything but the hours, which the person says. */
export type WorkedDraft = Pick<TimeEntryBody, 'kind' | 'company_id' | 'client_name' | 'activity' | 'date'>

interface WorkWithoutTimeProps {
  /** The days without hours; null when they could not be read. */
  days: WorkedDay[] | null
  register: Pick<TimeRegister, 'create'>
  /** Out of sight but kept, in the team's view: a row being saved must not come back empty and take its hours twice. */
  hidden: boolean
  /** Opens the whole form on the row, to choose another activity or write a note. */
  onOpen: (draft: WorkedDraft, hours: string) => void
}

/**
 * Arbete utan tid: the clients the person worked at this week, on days where
 * they have no hours for them. The row says what was done, when, and which
 * activity it is logged as; how long it took is for them to write. Shown to
 * the person alone.
 */
export function WorkWithoutTime({ days, register, hidden, onOpen }: WorkWithoutTimeProps) {
  const t = useTranslations('byra_time')
  const [all, setAll] = useState(false)
  if (days === null) return <p hidden={hidden} className="text-sm text-muted-foreground">{t('worked_unread')}</p>
  if (days.length === 0) return null
  return (
    <section hidden={hidden} className="space-y-1">
      <div className="flex items-center gap-2">
        <h2 className="text-base font-medium text-foreground">{t('worked_title')}</h2>
        <HelpPopover>{t('worked_help')}</HelpPopover>
      </div>
      <ul className={cn(LIST_BLEED_CLASS, 'stagger-enter')}>
        {(all ? days : days.slice(0, SHOWN)).map((day) => (
          <WorkedRow key={`${day.company_id}|${day.date}`} day={day} register={register} onOpen={onOpen} />
        ))}
      </ul>
      {!all && days.length > SHOWN && (
        <Button size="toolbar" variant="ghost" className="-ml-3" onClick={() => setAll(true)}>
          {t('worked_all', { count: days.length })}
        </Button>
      )}
    </section>
  )
}

function WorkedRow({ day, register, onOpen }: { day: WorkedDay } & Pick<WorkWithoutTimeProps, 'register' | 'onOpen'>) {
  const t = useTranslations('byra_time')
  const locale = useLocale()
  const [text, setText] = useState('')
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

  const { activity, besides } = workedActivity(day, locale)
  const draft: WorkedDraft = { kind: 'client', company_id: day.company_id, client_name: day.client_name, activity, date: day.date }
  const [first, last] = [timeOfDayStockholm(new Date(day.first_at)), timeOfDayStockholm(new Date(day.last_at))]
  const what = [
    dayHeading(day.date, locale),
    first === last ? first : t('worked_between', { first, last }),
    besides.map(({ kind, count }) => t(`worked_${kind}`, { count: count ?? 0 })).join(', '),
  ]
  const line = [day.client_name, dayHeading(day.date, locale)].join(', ')

  async function log(event: FormEvent) {
    event.preventDefault()
    const hours = parseHoursInput(text)
    if (hours === null) return setFailure(t('bad_hours'))
    setSaving(true)
    setFailure(null)
    // Saved, the day has hours and its row leaves the list.
    setFailure(await register.create({ ...draft, hours }))
    setSaving(false)
  }

  return (
    <li className="group border-b-hairline px-2 py-1.5 transition-colors duration-150 hover:bg-secondary/35">
      <form onSubmit={(event) => void log(event)} className="flex min-h-8 items-center gap-3">
        <span className="min-w-0 flex-1 text-sm" data-ph-mask="">
          <span className="block sm:truncate">
            <span className="font-medium text-foreground">{day.client_name}</span>
            <span className="text-muted-foreground"> · {activity}</span>
          </span>
          <span className="block text-xs text-muted-foreground sm:truncate">{what.filter(Boolean).join(' · ')}</span>
        </span>
        <span className={cn('shrink-0', HOVER_REVEAL_CLASS)}>
          <Button type="button" size="icon" variant="ghost" disabled={saving} aria-label={t('worked_open', { line })} onClick={() => onOpen(draft, text)}>
            <PencilIcon className="h-4 w-4" aria-hidden="true" />
          </Button>
        </span>
        <Input
          value={text}
          inputMode="decimal"
          autoComplete="off"
          disabled={saving}
          placeholder={t('worked_hours_placeholder')}
          aria-label={t('worked_hours', { line })}
          aria-invalid={failure !== null}
          className="w-16 shrink-0 text-right tabular-nums"
          onChange={(event) => setText(event.target.value)}
        />
        <Button type="submit" variant="outline" className="shrink-0" loading={saving}>
          {t('worked_log')}
        </Button>
      </form>
      <RowFailure className="pb-1 text-right">{failure}</RowFailure>
    </li>
  )
}
