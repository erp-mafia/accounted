'use client'

import { useMemo, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { ChevronLeftIcon, ChevronRightIcon } from '@/components/icons'
import { useAbsenceTypeLabel } from '@/components/salary/absence-type-label'
import type { AbsenceType } from '@/lib/salary/absence-types'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { parseDecimalInput } from '@/lib/money'
import { cn } from '@/lib/utils'
import { addDays, dayInWords, daysBetween, daysOfMonth, firstOfMonth, isWeekend, mondayOf, monthInWords, weekdayInWords, weekdayOf } from './days'
import { BottomBar, PHONE_BUTTON, PHONE_FIELD, PHONE_LEAD, PHONE_TEXT, PhoneNotice, PhoneTitle, QuietRow } from './phone'

/** Leave that is planned: the kinds the screen opens with, and the ones behind "other leave". */
const FIRST_KINDS: AbsenceType[] = ['vacation', 'parental']
const OTHER_KINDS: AbsenceType[] = ['pregnancy', 'care_relative', 'study', 'unpaid_leave', 'other_leave']

/**
 * A period away, reported by pressing its first and its last day in a month.
 * Planned leave (vacation, parental leave and the other kinds) from the
 * start page, or sick days and vab for another day than today (`kind`
 * given: no kind to choose, and days that have passed can be pressed).
 * Posts to /api/account/employments/[id]/absence-requests, which answers
 * for the signed-in person alone; what the server refuses (a vacation over a
 * holiday week, a period with no weekday) is said in its own words.
 */
export function LeaveScreen({
  employmentId,
  company,
  today,
  kind,
  onSent,
}: {
  employmentId: string
  company: string
  today: string
  /** Sick or vab for another day than today; absent for planned leave. */
  kind?: 'sick' | 'vab'
  onSent: (message: string) => void
}) {
  const t = useTranslations('employee_page')
  const tAbsence = useTranslations('employee_absence')
  const typeLabel = useAbsenceTypeLabel()
  const locale = useLocale() as ErrorLocale
  const [type, setType] = useState<AbsenceType>(kind ?? 'vacation')
  const [otherOpen, setOtherOpen] = useState(false)
  const [month, setMonth] = useState(firstOfMonth(today))
  const [from, setFrom] = useState<string | null>(null)
  const [to, setTo] = useState<string | null>(null)
  const [partOpen, setPartOpen] = useState(false)
  const [hours, setHours] = useState('')
  const [noteOpen, setNoteOpen] = useState(false)
  const [note, setNote] = useState('')
  const [sending, setSending] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)

  // Sick days and vab are reported after the fact; planned leave is ahead.
  const earliest = kind ? addDays(today, -60) : today
  const last = to ?? from
  const weekdays = useMemo(() => (from && last ? daysBetween(from, last).filter((day) => !isWeekend(day)).length : 0), [from, last])
  // Vacation is whole days (Semesterlagen 3 a §): no hours to give.
  const wholeDaysOnly = type === 'vacation'

  const press = (day: string) => {
    setProblem(null)
    if (!from || to || day < from) {
      setFrom(day)
      setTo(null)
    } else setTo(day)
  }

  const send = async () => {
    if (!from || !last) return
    const partial = partOpen && !wholeDaysOnly && hours.trim() !== ''
    const hoursValue = partial ? parseDecimalInput(hours) : null
    if (partial && (hoursValue === null || !(hoursValue > 0 && hoursValue <= 24))) {
      return setProblem(tAbsence('form_hours_invalid'))
    }
    setSending(true)
    setProblem(null)
    try {
      const res = await fetch(`/api/account/employments/${employmentId}/absence-requests`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          date_from: from,
          date_to: last,
          absence_type: type,
          hours_per_day: hoursValue,
          note: note.trim() === '' ? null : note,
        }),
      })
      if (!res.ok) {
        const body = await res.json().catch(() => null)
        return setProblem(getErrorMessage(body, { statusCode: res.status, locale }))
      }
      onSent(t('sent_to', { company }))
    } catch (error) {
      // The request never got an answer: what was chosen stays on the screen.
      setProblem(getErrorMessage(error, { locale }))
    } finally {
      setSending(false)
    }
  }

  const days = daysOfMonth(month)
  const kinds = otherOpen ? [...FIRST_KINDS, ...OTHER_KINDS] : FIRST_KINDS

  return (
    <>
      <PhoneTitle
        title={typeLabel(type)}
        lead={!from ? t('leave_first') : !to ? t('leave_last') : t('leave_again')}
      />

      {!kind && (
        <div className="mt-3 flex flex-wrap gap-2">
          {kinds.map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={type === option}
              onClick={() => setType(option)}
              className={cn(
                'min-h-11 rounded-md border-hairline px-3 text-base transition-colors duration-150',
                type === option ? 'bg-primary text-primary-foreground' : 'hover:bg-secondary/60',
              )}
            >
              {typeLabel(option)}
            </button>
          ))}
          {!otherOpen && (
            <button
              type="button"
              onClick={() => setOtherOpen(true)}
              className="min-h-11 rounded-md border-hairline px-3 text-base transition-colors duration-150 hover:bg-secondary/60"
            >
              {t('leave_other')}
            </button>
          )}
        </div>
      )}

      <div className="mt-2 flex items-center justify-between">
        <button
          type="button"
          aria-label={t('month_prev')}
          disabled={firstOfMonth(month) <= firstOfMonth(earliest)}
          className="flex h-12 w-12 items-center justify-center rounded-md transition-colors duration-150 hover:bg-secondary/60 disabled:opacity-40"
          onClick={() => setMonth(firstOfMonth(month, -1))}
        >
          <ChevronLeftIcon className="h-5 w-5" />
        </button>
        <span className="text-base text-strong">{monthInWords(month, locale)}</span>
        <button
          type="button"
          aria-label={t('month_next')}
          className="flex h-12 w-12 items-center justify-center rounded-md transition-colors duration-150 hover:bg-secondary/60"
          onClick={() => setMonth(firstOfMonth(month, 1))}
        >
          <ChevronRightIcon className="h-5 w-5" />
        </button>
      </div>
      {/* Keyed by the month: turning the page lets the new month settle in. */}
      <div key={month} className="grid animate-fade-in grid-cols-7 gap-y-1 text-center">
        {Array.from({ length: 7 }, (_, index) => addDays(mondayOf(today), index)).map((day) => (
          <span key={day} className="pb-1 text-sm text-muted-foreground">
            {weekdayInWords(day, locale).slice(0, 1)}
          </span>
        ))}
        {Array.from({ length: weekdayOf(days[0]) }, (_, index) => (
          <span key={`blank-${index}`} />
        ))}
        {days.map((day) => {
          const outside = day < earliest
          const inRange = from !== null && last !== null && day >= from && day <= last
          const isEnd = inRange && (day === from || day === last)
          return (
            <button
              key={day}
              type="button"
              disabled={outside}
              aria-pressed={inRange}
              aria-label={dayInWords(day, locale)}
              onClick={() => press(day)}
              className={cn(
                'h-11 rounded-md text-base tabular-nums transition-colors duration-150',
                isEnd ? 'bg-primary text-primary-foreground' : inRange ? 'bg-secondary text-foreground' : 'hover:bg-secondary/60 active:bg-secondary/60',
                !inRange && (isWeekend(day) || outside) && 'text-muted-foreground',
                !inRange && day === today && 'font-semibold underline underline-offset-[3px]',
                outside && 'opacity-40',
              )}
            >
              {Number(day.slice(8))}
            </button>
          )
        })}
      </div>

      <div className={cn('mt-3 min-h-12', PHONE_TEXT)}>
        {from && last && (
          <span key={`${from}:${last}`} className="animate-fade-in">
            {t('leave_days', { count: weekdays })}
            {', '}
            {from === last ? dayInWords(from, locale) : tAbsence('range', { from: dayInWords(from, locale), to: dayInWords(last, locale) })}
          </span>
        )}
      </div>
      {wholeDaysOnly && <div className={PHONE_LEAD}>{tAbsence('form_vacation_hint')}</div>}

      {problem && <PhoneNotice alert>{problem}</PhoneNotice>}

      <div className="mt-2">
        {!wholeDaysOnly &&
          (partOpen ? (
            <label className="flex animate-rise items-center gap-3 py-2">
              <span className={PHONE_TEXT}>{t('leave_part_label')}</span>
              <Input
                inputMode="decimal"
                enterKeyHint="done"
                value={hours}
                onChange={(event) => setHours(event.target.value)}
                className={cn(PHONE_FIELD, 'w-24 tabular-nums')}
              />
            </label>
          ) : (
            <QuietRow onClick={() => setPartOpen(true)}>{t('leave_part')}</QuietRow>
          ))}
        {noteOpen ? (
          <label className="block animate-rise py-2">
            <span className={PHONE_TEXT}>{tAbsence('form_note')}</span>
            <Textarea value={note} maxLength={500} onChange={(event) => setNote(event.target.value)} rows={2} className="mt-1.5" />
          </label>
        ) : (
          <QuietRow onClick={() => setNoteOpen(true)}>{t('leave_note')}</QuietRow>
        )}
      </div>

      <BottomBar>
        <Button size="lg" className={PHONE_BUTTON} loading={sending} disabled={!from || weekdays === 0} onClick={() => void send()}>
          {t('send_to', { company })}
        </Button>
      </BottomBar>
    </>
  )
}
