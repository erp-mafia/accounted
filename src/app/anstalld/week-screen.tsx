'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { ChevronLeftIcon, ChevronRightIcon } from '@/components/icons'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { roundOre } from '@/lib/money'
import type { PremiumRule } from '@/lib/salary/shift-premium-engine'
import { isSwedishHolidayISO } from '@/lib/tax/swedish-holidays'
import { cn } from '@/lib/utils'
import { addDays, dayInWords, isoWeekNumber, mondayOf } from './days'
import { BottomBar, PHONE_BUTTON, PHONE_FIELD, PHONE_LEAD, PHONE_PRESS, PHONE_TEXT, PhoneNotice, PhoneTitle, QuietRow } from './phone'
import { breaksBetween, draftFromEarlier, emptyDay, readDay, reportOf, reportWorked, withBreak, withdrawWorked, type DayDraft, type DayRead, type WorkedReport } from './worked'

/** The breaks to choose between, in minutes. */
const RESTS = [0, 30, 45, 60]

/** What a day's row says while the day has something left to say. */
const LEFT_TEXT = {
  day: 'week_unfinished',
  rest: 'week_rest_choose',
  rest_from: 'week_rest_when',
  rest_outside: 'week_rest_when',
} as const satisfies Record<NonNullable<DayRead['left']>, string>

/** Brings what the page has to say into view, clear of the bar at the bottom. */
const toMiddle = (element: HTMLElement | null) => element?.scrollIntoView({ block: 'center' })

/**
 * The week's worked time on one screen. In this week, each day opens filled
 * in as the same weekday was last reported, so a week like the last one is
 * confirmed with one press, and only a day that differs is touched. Nothing
 * is filled in for a day the person did not ordinarily work: a public
 * holiday, a day with an absence report, a day in an earlier week (what was
 * left unreported there was left on purpose). A day is filled
 * in by when the person began and ended and how long the break was: the
 * hours are counted. On a day whose OB or overtime depends on it, the page
 * also asks when the break began, and takes more than one. Days already sent
 * are shown as sent; days that have not come yet cannot be sent. Each day is
 * one report to the employer (/api/account/employments/[id]/worked-hours).
 */
export function WeekScreen({
  employmentId,
  company,
  today,
  reports,
  premiumRules,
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
  /** The OB and overtime rules that pay the person: they say on what days it matters when a break was. */
  premiumRules: PremiumRule[]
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
  /** How many times the week was to be sent while a day had something left to say; that day then says that nothing went. */
  const [held, setHeld] = useState(0)
  const [problems, setProblems] = useState<string[]>([])

  const days = Array.from({ length: 7 }, (_, index) => addDays(monday, index))
  // Only this week opens filled in, and never a day the person is reported
  // away for or a public holiday: they say so themselves if they did work.
  const fillsIn = (day: string) => prefill && monday === mondayOf(today) && !away[day] && !isSwedishHolidayISO(day)
  const draftOf = (day: string): DayDraft => edited[day] ?? (fillsIn(day) ? draftFromEarlier(reports, day) : emptyDay())
  const change = (day: string, patch: Partial<DayDraft>) => setEdited((all) => ({ ...all, [day]: { ...draftOf(day), ...patch } }))
  const readOf = (day: string) => readDay(day, draftOf(day), premiumRules)
  /** A day off has neither hours nor anything left to say. */
  const isWorked = ({ left, hours }: DayRead) => left !== null || hours !== null
  const sendable = days.filter((day) => day <= today && !reportOf(reports, day)).map((day) => ({ day, ...readOf(day) }))
  /** The days of this week that can be sent now: not sent already, not ahead of today, and counted. */
  const ready = sendable.filter((entry): entry is typeof entry & { hours: number } => entry.hours !== null)
  /** The first day with something left to say: the week is not sent without it. */
  const waiting = sendable.find((entry) => entry.left)?.day
  const total = roundOre(ready.reduce((sum, entry) => sum + entry.hours, 0))
  const prefilled = sendable.some((entry) => !edited[entry.day] && isWorked(entry))
  const weekendShown = weekendOpen || days.slice(5).some((day) => reportOf(reports, day) || isWorked(readOf(day)))

  const send = async () => {
    setProblems([])
    setHeld((times) => (waiting ? times + 1 : 0))
    if (waiting) return setOpen(waiting)
    setSending(true)
    const failed: string[] = []
    for (const { day, hours, shifts } of ready) {
      try {
        const result = await reportWorked(employmentId, { work_date: day, hours, shifts })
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
          const { left, hours, shifts } = readDay(day, draft, premiumRules)
          const breaks = breaksBetween(sent ? sent.shifts : shifts)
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
                <span className="min-w-0 flex-1 tabular-nums">
                  <span className={cn('block truncate text-base', sent || hours !== null ? 'text-foreground' : 'text-muted-foreground')}>
                    {sent
                      ? sent.start_time && sent.end_time
                        ? t('week_times', { start: sent.start_time.slice(0, 5), end: sent.end_time.slice(0, 5) })
                        : t('row_hours', { hours: sent.hours })
                      : ahead
                        ? t('week_ahead')
                        : left
                          ? t(LEFT_TEXT[left])
                          : draft.start && draft.end
                            ? t('week_times', { start: draft.start, end: draft.end })
                            : hours !== null
                              ? t('row_hours', { hours })
                              : (away[day] ?? (isSwedishHolidayISO(day) ? t('week_holiday') : t('week_off')))}
                  </span>
                  {!ahead &&
                    breaks.map((rest) => (
                      <span key={rest.start} className="block text-sm text-muted-foreground">
                        {t('week_rest_times', rest)}
                      </span>
                    ))}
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
                        onChange={(event) => change(day, { ...emptyDay(), hoursOnly: event.target.value })}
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
                      {/* One block per break: the first is there to be answered, and "none" in another takes it away. */}
                      {(draft.breaks?.length ? draft.breaks : [null]).map((rest, at, all) => {
                        const label = all.length > 1 ? t('week_rest_number', { number: at + 1 }) : t('week_rest')
                        const chosen = rest?.minutes ?? (draft.breaks ? 0 : null)
                        return (
                          <div key={at} role="group" aria-label={label} className="mt-3">
                            <div className={PHONE_LEAD}>{label}</div>
                            <div className="mt-1 grid grid-cols-4 gap-2">
                              {RESTS.map((minutes) => (
                                <button
                                  key={minutes}
                                  type="button"
                                  aria-pressed={chosen === minutes}
                                  onClick={() => change(day, { breaks: withBreak(draft.breaks, at, minutes) })}
                                  className={cn(
                                    'min-h-11 rounded-md border-hairline text-base tabular-nums transition-colors duration-150',
                                    chosen === minutes ? 'bg-primary text-primary-foreground' : 'hover:bg-secondary/60',
                                  )}
                                >
                                  {minutes === 0 ? t('week_rest_none') : t('week_rest_minutes', { minutes })}
                                </button>
                              ))}
                            </div>
                            {rest && (rest.from !== null || left === 'rest_from') && (
                              <label className="mt-3 flex animate-rise items-center gap-3">
                                <span className={PHONE_LEAD}>{t('week_rest_from')}</span>
                                <Input
                                  type="time"
                                  value={rest.from ?? ''}
                                  onChange={(event) =>
                                    change(day, { breaks: all.flatMap((one, i) => (one ? { ...one, from: i === at ? event.target.value : one.from } : [])) })
                                  }
                                  className={cn(PHONE_FIELD, 'min-w-0 flex-1 tabular-nums')}
                                />
                              </label>
                            )}
                          </div>
                        )
                      })}
                      {!!draft.breaks?.length && draft.breaks.every((rest) => rest.from) && (
                        <QuietRow onClick={() => change(day, { breaks: [...(draft.breaks ?? []), { minutes: RESTS[1], from: null }] })}>
                          {t('week_rest_more')}
                        </QuietRow>
                      )}
                    </>
                  )}
                  {(left === 'rest_outside' || (held > 0 && day === waiting)) && (
                    <div key={held} ref={held > 0 ? toMiddle : undefined}>
                      <PhoneNotice alert>
                        {left === 'rest_outside' ? t('week_rest_outside', { count: draft.breaks?.length ?? 1 }) : t('week_finish_first')}
                      </PhoneNotice>
                    </div>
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
        <Button size="lg" className={PHONE_BUTTON} loading={sending} disabled={ready.length === 0 && !waiting} onClick={() => void send()}>
          {t('week_send', { company })}
        </Button>
      </BottomBar>
    </>
  )
}
