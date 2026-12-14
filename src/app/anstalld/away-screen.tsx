'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { cn } from '@/lib/utils'
import type { AbsenceReport } from './absence'
import { absenceCovering, reportAbsence, withdrawAbsence } from './absence'
import { PHONE_BUTTON, PHONE_LEAD, PhoneNotice, PhoneTitle, QuietRow } from './phone'

/** Hours away to choose between, for a day that was partly worked. */
const PART_HOURS = [2, 4, 6]

/**
 * Sick, or home with a sick child (vab): said with one press, for today.
 * Nobody knows how long it lasts, so nothing asks: the start page asks the
 * next day whether the person is back. A report for today that still waits
 * can be made a part of the day, or undone, here. Another day than today
 * goes through the calendar.
 */
export function AwayScreen({
  employmentId,
  company,
  today,
  absence,
  onSent,
  onOtherDay,
}: {
  employmentId: string
  company: string
  today: string
  /** The person's own absence reports, as the page read them. */
  absence: AbsenceReport[]
  /** Something was sent or undone: back to the start page, which reads again. */
  onSent: (message: string) => void
  onOtherDay: (kind: 'sick' | 'vab') => void
}) {
  const t = useTranslations('employee_page')
  const locale = useLocale() as ErrorLocale
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [partOpen, setPartOpen] = useState(false)
  const current = absenceCovering(absence, today)

  const run = async (work: () => Promise<{ ok: true } | { ok: false; body: unknown; status: number }>, done: string) => {
    setBusy(true)
    setProblem(null)
    try {
      const result = await work()
      if (!result.ok) return setProblem(getErrorMessage(result.body, { statusCode: result.status, locale }))
      onSent(done)
    } catch (error) {
      // The request never got an answer: nothing was sent.
      setProblem(getErrorMessage(error, { locale }))
    } finally {
      setBusy(false)
    }
  }

  const report = (kind: 'sick' | 'vab') =>
    void run(
      () => reportAbsence(employmentId, { date_from: today, date_to: today, absence_type: kind, hours_per_day: null }),
      kind === 'sick' ? t('away_sent_sick', { company }) : t('away_sent_vab', { company }),
    )

  /** The whole day becomes a part of it: the report that waits is replaced by one with the hours away. */
  const partOfDay = (hours: number) => {
    if (!current) return
    void run(async () => {
      const withdrawn = await withdrawAbsence(employmentId, current.id)
      if (!withdrawn.ok) return withdrawn
      return reportAbsence(employmentId, {
        date_from: today,
        date_to: today,
        absence_type: current.absence_type,
        hours_per_day: hours,
      })
    }, t('away_part_sent', { hours }))
  }

  if (current) {
    const waits = current.status === 'pending'
    return (
      <>
        <PhoneTitle
          title={current.absence_type === 'vab' ? t('away_today_vab') : t('away_today_sick')}
          lead={waits ? t('away_waits', { company }) : t('away_decided', { company })}
        />
        {problem && <PhoneNotice alert>{problem}</PhoneNotice>}
        {waits && (
          <div className="mt-6">
            {current.hours_per_day === null &&
              (partOpen ? (
                <div className="animate-rise">
                  <div className={cn('mb-2', PHONE_LEAD)}>{t('away_part_question')}</div>
                  <div className="grid grid-cols-3 gap-2">
                    {PART_HOURS.map((hours) => (
                      <Button key={hours} size="lg" variant="outline" className={PHONE_BUTTON} disabled={busy} onClick={() => partOfDay(hours)}>
                        {t('row_hours', { hours })}
                      </Button>
                    ))}
                  </div>
                </div>
              ) : (
                <QuietRow onClick={() => setPartOpen(true)}>{t('away_part')}</QuietRow>
              ))}
            <QuietRow disabled={busy} onClick={() => void run(() => withdrawAbsence(employmentId, current.id), t('away_undone'))}>
              {t('away_undo')}
            </QuietRow>
          </div>
        )}
      </>
    )
  }

  return (
    <>
      <PhoneTitle title={t('away_title')} lead={t('away_lead')} />
      {problem && <PhoneNotice alert>{problem}</PhoneNotice>}
      <div className="mt-6 flex flex-col gap-2">
        <Button size="lg" variant="outline" className={PHONE_BUTTON} loading={busy} onClick={() => report('sick')}>
          {t('away_sick')}
        </Button>
        <Button size="lg" variant="outline" className={PHONE_BUTTON} disabled={busy} onClick={() => report('vab')}>
          {t('away_vab')}
        </Button>
      </div>
      <div className="mt-4">
        <QuietRow onClick={() => onOtherDay('sick')}>{t('away_other_day_sick')}</QuietRow>
        <QuietRow onClick={() => onOtherDay('vab')}>{t('away_other_day_vab')}</QuietRow>
      </div>
    </>
  )
}
