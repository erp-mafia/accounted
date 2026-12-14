'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { parseDecimalInput } from '@/lib/money'
import { cn } from '@/lib/utils'
import type { AbsenceReport } from './absence'
import { absenceCovering, reportAbsence, withdrawAbsence } from './absence'
import { PHONE_BUTTON, PHONE_FIELD, PHONE_LEAD, PhoneNotice, PhoneTitle, QuietRow } from './phone'

/**
 * Sick, or home with a sick child (vab): said with one press, for today.
 * Nobody knows how long it lasts, so nothing asks: the start page asks the
 * next day whether the person is back. A report for today alone that still
 * waits can be made a part of the day, or undone, here; one that covers more
 * days than today is changed on its own screen, where the whole period it
 * says is in view. Another day than today goes through the calendar.
 */
export function AwayScreen({
  employmentId,
  company,
  today,
  absence,
  period,
  onReported,
  onWithdrawn,
  onSent,
  onChanged,
  onOpenReport,
  onOtherDay,
}: {
  employmentId: string
  company: string
  today: string
  /** The person's own absence reports, as the page read them. */
  absence: AbsenceReport[]
  /** A report's period in words. */
  period: (report: AbsenceReport) => string
  /** A report was made: the page holds it at once, before it reads again. */
  onReported: (report: AbsenceReport) => void
  /** A report was withdrawn: the page drops it at once, so nothing here acts on it again. */
  onWithdrawn: (report: AbsenceReport) => void
  /** Something was sent or undone: back to the start page, which reads again. */
  onSent: (message: string) => void
  /** Something changed while the screen stays: the page reads again. */
  onChanged: () => void
  onOpenReport: (report: AbsenceReport) => void
  onOtherDay: (kind: 'sick' | 'vab') => void
}) {
  const t = useTranslations('employee_page')
  const locale = useLocale() as ErrorLocale
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [partOpen, setPartOpen] = useState(false)
  const [hoursAway, setHoursAway] = useState('')
  const current = absenceCovering(absence, today)
  const refusalText = (refusal: { body: unknown; status: number }) => getErrorMessage(refusal.body, { statusCode: refusal.status, locale })

  const report = async (kind: 'sick' | 'vab') => {
    setBusy(true)
    setProblem(null)
    try {
      const result = await reportAbsence(employmentId, { date_from: today, date_to: today, absence_type: kind, hours_per_day: null })
      if (!result.ok) return setProblem(refusalText(result))
      onReported(result.report)
      onSent(kind === 'sick' ? t('away_sent_sick', { company }) : t('away_sent_vab', { company }))
    } catch (error) {
      // The request never got an answer: nothing was sent.
      setProblem(getErrorMessage(error, { locale }))
    } finally {
      setBusy(false)
    }
  }

  const undo = async (whole: AbsenceReport) => {
    setBusy(true)
    setProblem(null)
    try {
      const result = await withdrawAbsence(employmentId, whole.id)
      if (!result.ok) return setProblem(refusalText(result))
      onWithdrawn(whole)
      onSent(t('away_undone'))
    } catch (error) {
      // No answer: whether it was withdrawn is not known here. The page reads again and shows what stands.
      setProblem(getErrorMessage(error, { locale }))
      onChanged()
    } finally {
      setBusy(false)
    }
  }

  /**
   * The whole day becomes a part of it: the report that waits is replaced by
   * one with the hours away. A report is never changed, so it is withdrawn
   * and made again; when the new one is refused, the whole day is reported
   * again, and when that cannot be done either the page says there is no
   * report left. A step that gets no answer at all may or may not have
   * happened: nothing more is sent then, the page reads again what stands,
   * and says to check it.
   */
  const partOfDay = async (whole: AbsenceReport) => {
    const hours = parseDecimalInput(hoursAway)
    if (hours === null || !(hours > 0 && hours <= 24)) return setProblem(t('away_part_invalid'))
    const day = { date_from: today, date_to: today, absence_type: whole.absence_type }
    setBusy(true)
    setProblem(null)
    try {
      const withdrawn = await withdrawAbsence(employmentId, whole.id)
      if (!withdrawn.ok) return setProblem(refusalText(withdrawn))
      // From here the day has no report until one of the two below is in.
      onWithdrawn(whole)
      const part = await reportAbsence(employmentId, { ...day, hours_per_day: hours })
      if (part.ok) {
        onReported(part.report)
        return onSent(t('away_part_sent', { hours }))
      }
      // Refused, so it was not made: the whole day is reported again.
      const restored = await reportAbsence(employmentId, { ...day, hours_per_day: null })
      if (restored.ok) onReported(restored.report)
      setProblem(restored.ok ? t('away_part_kept', { reason: refusalText(part) }) : t('away_lost'))
      onChanged()
    } catch {
      // A step got no answer, so it may or may not have happened: nothing more
      // is sent on a guess. The page reads again, and the person is told to check.
      setProblem(t('away_unknown'))
      onChanged()
    } finally {
      setBusy(false)
    }
  }

  if (current) {
    const waits = current.status === 'pending'
    const todayAlone = current.date_from === today && current.date_to === today
    return (
      <>
        <PhoneTitle
          title={current.absence_type === 'vab' ? t('away_today_vab') : t('away_today_sick')}
          lead={waits ? t('away_waits', { company }) : t('away_decided', { company })}
        />
        {problem && <PhoneNotice alert>{problem}</PhoneNotice>}
        {waits && todayAlone && (
          <div className="mt-6">
            {current.hours_per_day === null &&
              (partOpen ? (
                <form
                  className="animate-rise"
                  onSubmit={(event) => {
                    event.preventDefault()
                    void partOfDay(current)
                  }}
                >
                  <label className="flex items-center gap-2">
                    <span className={cn('flex-1', PHONE_LEAD)}>{t('away_part_question')}</span>
                    <Input
                      inputMode="decimal"
                      enterKeyHint="done"
                      value={hoursAway}
                      onChange={(event) => setHoursAway(event.target.value)}
                      className={cn(PHONE_FIELD, 'w-20 tabular-nums')}
                    />
                    <Button type="submit" size="lg" variant="outline" loading={busy} disabled={hoursAway.trim() === ''}>
                      {t('save')}
                    </Button>
                  </label>
                </form>
              ) : (
                <QuietRow onClick={() => setPartOpen(true)}>{t('away_part')}</QuietRow>
              ))}
            <QuietRow disabled={busy} onClick={() => void undo(current)}>
              {t('away_undo')}
            </QuietRow>
          </div>
        )}
        {/* More days than today: what it says, and the way to its own screen, where the whole period is withdrawn or kept. */}
        {!todayAlone && (
          <div className="mt-6">
            <div className={PHONE_LEAD}>{t('away_period', { period: period(current) })}</div>
            <QuietRow onClick={() => onOpenReport(current)}>{t('away_open_report')}</QuietRow>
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
        <Button size="lg" variant="outline" className={PHONE_BUTTON} loading={busy} onClick={() => void report('sick')}>
          {t('away_sick')}
        </Button>
        <Button size="lg" variant="outline" className={PHONE_BUTTON} disabled={busy} onClick={() => void report('vab')}>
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
