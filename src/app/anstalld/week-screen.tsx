'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { ChevronLeftIcon, ChevronRightIcon } from '@/components/icons'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { roundOre } from '@/lib/money'
import { isSwedishHolidayISO } from '@/lib/tax/swedish-holidays'
import { cn } from '@/lib/utils'
import { addDays, dayInWords, isoWeekNumber, mondayOf } from './days'
import { BottomBar, PHONE_BUTTON, PHONE_FIELD, PHONE_LEAD, PHONE_PRESS, PHONE_TEXT, PhoneNotice, PhoneTitle, QuietRow } from './phone'
import { draftFromEarlier, draftHours, emptyDay, needsRest, reportOf, reportWorked, withdrawWorked, type DayDraft, type WorkedReport } from './worked'

/** The breaks to choose between, in minutes. */
const RESTS = [0, 30, 45, 60]

/**
 * The week's worked time on one screen. In this week, each day opens filled
 * in as the same weekday was last reported, so a week like the last one is
 * confirmed with one press, and only a day that differs is touched. Nothing
 * is filled in for a day the person did not ordinarily work: a public
 * holiday, a day with an absence report, a day in an earlier week (what was
 * left unreported there was left on purpose). A day is filled
 * in by when the person began and ended and how long the break was: the
 * hours are counted. Days already sent are shown as sent; days that have not
 * come yet cannot be sent. Each day is one report to the employer
 * (/api/account/employments/[id]/worked-hours).
 */
export function WeekScreen({
  employmentId,
  company,
  today,
  reports,
  away,
  prefill,
  monday: openOn,
  onSent,
  onChanged,
}: {
  employmentId: string
  company: string
  today: string
  /** The person's own worked-time reports, as the page read them. */
  reports: WorkedReport[]
  /** The days an absence report stands for, whole or part, with what the absence is called: such a day opens as a day off. */
  away: Record<string, string>
  /** Whether days may open filled in: not while the page could not read the absence reports. */
  prefill: boolean
  /** The Monday of the week to open on; this week when absent. */
  monday?: string
  /** The week was sent: back to the start page. */
  onSent: (message: string) => void
  /** Something was sent or withdrawn while the screen stays: the page reads again. */
  onChanged: () => void
}) {
  const t = useTranslations('employee_page')
  const locale = useLocale() as ErrorLocale
  const [monday, setMonday] = useState(openOn ?? mondayOf(today))
  /** What the person changed, by day; a day not in here shows as it was last reported. */
  const [edited, setEdited] = useState<Record<string, DayDraft>>({})
  const [open, setOpen] = useState<string | null>(null)
  const [hoursOnlyFor, setHoursOnlyFor] = useState<Record<string, boolean>>({})
  const [weekendOpen, setWeekendOpen] = useState(false)
  const [sending, setSending] = useState(false)
  const [problems, setProblems] = useState<string[]>([])

  const days = Array.from({ length: 7 }, (_, index) => addDays(monday, index))
  // Only this week opens filled in, and never a day the person is reported
  // away for or a public holiday: they say so themselves if they did work.
  const fillsIn = (day: string) => prefill && monday === mondayOf(today) && !away[day] && !isSwedishHolidayISO(day)
  const draftOf = (day: string): DayDraft => edited[day] ?? (fillsIn(day) ? draftFromEarlier(reports, day) : emptyDay())
  const change = (day: string, patch: Partial<DayDraft>) => setEdited((all) => ({ ...all, [day]: { ...draftOf(day), ...patch } }))
  /** The days of this week that can be sent now: not sent already, not ahead of today, and counted. */
  const ready = days
    .filter((day) => day <= today && !reportOf(reports, day))
    .map((day) => ({ day, draft: draftOf(day), hours: draftHours(draftOf(day)) }))
    .filter((entry): entry is { day: string; draft: DayDraft; hours: number } => entry.hours !== null)
  const total = roundOre(ready.reduce((sum, entry) => sum + entry.hours, 0))
  const prefilled = days.some((day) => !edited[day] && day <= today && !reportOf(reports, day) && draftHours(draftOf(day)) !== null)
  const weekendShown = weekendOpen || days.slice(5).some((day) => reportOf(reports, day) || draftHours(draftOf(day)) !== null || needsRest(draftOf(day)))

  const send = async () => {
    setSending(true)
    setProblems([])
    const failed: string[] = []
    for (const { day, draft, hours } of ready) {
      const timed = !!draft.start && !!draft.end
      try {
        const result = await reportWorked(employmentId, {
          work_date: day,
          hours,
          start_time: timed ? draft.start : null,
          end_time: timed ? draft.end : null,
        })
        if (!result.ok) failed.push(`${dayInWords(day, locale)}: ${getErrorMessage(result.body, { statusCode: result.status, locale })}`)
      } catch (error) {
        // No answer for this day: said with the day, and the rest are still tried.
        failed.push(`${dayInWords(day, locale)}: ${getErrorMessage(error, { locale })}`)
      }
    }
    setSending(false)
    if (failed.length === 0) return onSent(t('sent_to', { company }))
    setProblems(failed)
    onChanged()
  }

  const withdraw = async (report: WorkedReport) => {
    setProblems([])
    try {
      const result = await withdrawWorked(employmentId, report.id)
      if (!result.ok) setProblems([getErrorMessage(result.body, { statusCode: result.status, locale })])
    } catch (error) {
      setProblems([getErrorMessage(error, { locale })])
    }
    setOpen(null)
    onChanged()
  }

  /** The other weekdays of the week that can still be filled in take this day's times. */
  const copyToWeekdays = (from: string) => {
    const draft = draftOf(from)
    setEdited((all) => {
      const next = { ...all }
      for (const day of days.slice(0, 5)) {
        // Not a day already sent, a day to come, a day the person is reported away for, or a public holiday.
        if (day !== from && day <= today && !reportOf(reports, day) && !away[day] && !isSwedishHolidayISO(day)) next[day] = { ...draft }
      }
      return next
    })
    setOpen(null)
  }

  return (
    <>
      <div className="flex items-center justify-between">
        <button
          type="button"
          aria-label={t('week_prev')}
          className="flex h-12 w-12 items-center justify-center rounded-md transition-colors duration-150 hover:bg-secondary/60"
          onClick={() => {
            setMonday(addDays(monday, -7))
            setOpen(null)
          }}
        >
          <ChevronLeftIcon className="h-5 w-5" />
        </button>
        <span className="text-base text-strong">{t('week_number', { week: isoWeekNumber(monday) })}</span>
        <button
          type="button"
          aria-label={t('week_next')}
          disabled={monday >= mondayOf(today)}
          className="flex h-12 w-12 items-center justify-center rounded-md transition-colors duration-150 hover:bg-secondary/60 disabled:opacity-40"
          onClick={() => {
            setMonday(addDays(monday, 7))
            setOpen(null)
          }}
        >
          <ChevronRightIcon className="h-5 w-5" />
        </button>
      </div>
      <PhoneTitle title={t('week_title')} lead={prefilled ? t('week_lead_prefilled') : t('week_lead_empty')} />

      {/* Keyed by the week: another week arrives row by row. */}
      <ul key={monday} className="stagger-enter mt-3">
        {days.map((day, index) => {
          if (index >= 5 && !weekendShown) return null
          const sent = reportOf(reports, day)
          const ahead = day > today
          const draft = draftOf(day)
          const hours = draftHours(draft)
          const isOpen = open === day
          const label = dayInWords(day, locale)
          return (
            <li key={day} className="border-b-hairline">
              <button
                type="button"
                disabled={ahead || (!!sent && sent.status !== 'pending')}
                aria-expanded={isOpen}
                onClick={() => setOpen(isOpen ? null : day)}
                className={cn('flex min-h-12 w-full items-center gap-3 py-1.5 text-left disabled:opacity-100', !ahead && (!sent || sent.status === 'pending') && PHONE_PRESS)}
              >
                <span className={cn('w-[92px] shrink-0', PHONE_TEXT, 'text-strong')}>{label}</span>
                <span className={cn('min-w-0 flex-1 truncate text-base tabular-nums', sent || hours !== null ? 'text-foreground' : 'text-muted-foreground')}>
                  {sent
                    ? sent.start_time && sent.end_time
                      ? t('week_times', { start: sent.start_time.slice(0, 5), end: sent.end_time.slice(0, 5) })
                      : t('row_hours', { hours: sent.hours })
                    : ahead
                      ? t('week_ahead')
                      : needsRest(draft)
                        ? t('week_rest_choose')
                        : draft.start && draft.end
                          ? t('week_times', { start: draft.start, end: draft.end })
                          : hours !== null
                            ? t('row_hours', { hours })
                            : (away[day] ?? (isSwedishHolidayISO(day) ? t('week_holiday') : t('week_off')))}
                </span>
                <span className="shrink-0 text-right text-sm tabular-nums text-muted-foreground">
                  {sent ? (sent.status === 'approved' ? t('status_approved') : t('week_sent')) : !ahead && hours !== null && draft.start ? t('row_hours', { hours }) : ''}
                </span>
                {!ahead && (!sent || sent.status === 'pending') && (
                  <ChevronRightIcon className={cn('h-5 w-5 shrink-0 text-muted-foreground transition-transform duration-150', isOpen && 'rotate-90')} />
                )}
              </button>

              {isOpen && sent && <QuietRow onClick={() => void withdraw(sent)}>{t('week_withdraw')}</QuietRow>}

              {isOpen && !sent && (
                <div className="animate-rise pb-3">
                  {hoursOnlyFor[day] ? (
                    <label className="flex items-center gap-3">
                      <span className={PHONE_TEXT}>{t('week_hours_label')}</span>
                      <Input
                        inputMode="decimal"
                        enterKeyHint="done"
                        value={draft.hoursOnly}
                        onChange={(event) => change(day, { start: '', end: '', rest: null, hoursOnly: event.target.value })}
                        className={cn(PHONE_FIELD, 'w-24 tabular-nums')}
                      />
                    </label>
                  ) : (
                    <>
                      <div className="flex items-center gap-2">
                        <Input
                          type="time"
                          value={draft.start}
                          onChange={(event) => change(day, { start: event.target.value, hoursOnly: '' })}
                          aria-label={t('week_start')}
                          className={cn(PHONE_FIELD, 'min-w-0 flex-1 tabular-nums')}
                        />
                        <span className={PHONE_LEAD}>{t('week_to')}</span>
                        <Input
                          type="time"
                          value={draft.end}
                          onChange={(event) => change(day, { end: event.target.value, hoursOnly: '' })}
                          aria-label={t('week_end')}
                          className={cn(PHONE_FIELD, 'min-w-0 flex-1 tabular-nums')}
                        />
                      </div>
                      <div className={cn('mt-3', PHONE_LEAD)}>{t('week_rest')}</div>
                      <div className="mt-1 grid grid-cols-4 gap-2">
                        {RESTS.map((minutes) => (
                          <button
                            key={minutes}
                            type="button"
                            aria-pressed={draft.rest === minutes}
                            onClick={() => change(day, { rest: minutes })}
                            className={cn(
                              'min-h-11 rounded-md border-hairline text-base tabular-nums transition-colors duration-150',
                              draft.rest === minutes ? 'bg-primary text-primary-foreground' : 'hover:bg-secondary/60',
                            )}
                          >
                            {minutes === 0 ? t('week_rest_none') : t('week_rest_minutes', { minutes })}
                          </button>
                        ))}
                      </div>
                    </>
                  )}
                  {hours !== null && <div className={cn('mt-3', PHONE_TEXT)}>{t('week_day_total', { hours })}</div>}
                  <div className="mt-1">
                    {/* Not while the page cannot tell which days the person is reported away for. */}
                    {hours !== null && index < 5 && prefill && <QuietRow onClick={() => copyToWeekdays(day)}>{t('week_copy')}</QuietRow>}
                    <QuietRow
                      onClick={() => {
                        setHoursOnlyFor((all) => ({ ...all, [day]: !all[day] }))
                        change(day, emptyDay())
                      }}
                    >
                      {hoursOnlyFor[day] ? t('week_by_clock') : t('week_hours_only')}
                    </QuietRow>
                    <QuietRow
                      onClick={() => {
                        change(day, emptyDay())
                        setOpen(null)
                      }}
                    >
                      {t('week_day_off')}
                    </QuietRow>
                  </div>
                </div>
              )}
            </li>
          )
        })}
        {!weekendShown && (
          <li className="border-b-hairline">
            <button type="button" className={cn('flex min-h-12 w-full items-center gap-3 text-left', PHONE_PRESS)} onClick={() => setWeekendOpen(true)}>
              <span className={cn('w-[92px] shrink-0', PHONE_TEXT, 'text-strong')}>{t('week_weekend')}</span>
              <span className="flex-1 text-base text-muted-foreground">{t('week_off')}</span>
              <span className="shrink-0 text-sm text-foreground underline decoration-foreground/25 underline-offset-[3px]">{t('week_weekend_worked')}</span>
            </button>
          </li>
        )}
      </ul>

      <div className={cn('mt-3', PHONE_TEXT)}>{ready.length > 0 ? t('week_total', { hours: total, count: ready.length }) : t('week_nothing')}</div>
      {problems.map((problem) => (
        <PhoneNotice key={problem} alert>
          {problem}
        </PhoneNotice>
      ))}

      <BottomBar>
        <Button size="lg" className={PHONE_BUTTON} loading={sending} disabled={ready.length === 0} onClick={() => void send()}>
          {t('week_send', { company })}
        </Button>
      </BottomBar>
    </>
  )
}
