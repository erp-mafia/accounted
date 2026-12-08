'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { formatDate } from '@/lib/utils'
import { parseDecimalInput } from '@/lib/money'
import { OwnReportsList, type OwnReport } from './own-reports-list'

interface WorkedHoursReport extends OwnReport {
  work_date: string
  hours: number
  start_time: string | null
  end_time: string | null
  note: string | null
}

/**
 * The employee's own worked hours, one day per report: report a day to the
 * employer and see what was reported and decided. Reads and writes only
 * through /api/account/employments/[id]/worked-hours, which answers for the
 * signed-in person alone.
 */
export function EmployeeWorkedHoursSection({ employmentId }: { employmentId: string }) {
  const t = useTranslations('employee_worked_hours')
  const locale = useLocale() as ErrorLocale
  const [reports, setReports] = useState<WorkedHoursReport[] | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)

  const [workDate, setWorkDate] = useState(todayIsoStockholm())
  const [hours, setHours] = useState('')
  const [startTime, setStartTime] = useState('')
  const [endTime, setEndTime] = useState('')
  const [note, setNote] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [formMessage, setFormMessage] = useState<{ text: string; sent: boolean } | null>(null)
  const [withdrawingId, setWithdrawingId] = useState<string | null>(null)
  // Only the latest load sets the list: a slow first load answering after
  // the one a new report started must not bring the old list back.
  const loadSeq = useRef(0)

  const loadReports = useCallback(async () => {
    const seq = ++loadSeq.current
    setLoadFailed(false)
    try {
      const res = await fetch(`/api/account/employments/${employmentId}/worked-hours`)
      if (!res.ok) throw new Error(String(res.status))
      const body = (await res.json()) as { data: WorkedHoursReport[] }
      if (seq === loadSeq.current) setReports(body.data)
    } catch {
      if (seq === loadSeq.current) setLoadFailed(true)
    }
  }, [employmentId])

  useEffect(() => {
    setReports(null)
    void loadReports()
  }, [loadReports])

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    const hoursValue = parseDecimalInput(hours)
    if (hoursValue === null || !(hoursValue > 0 && hoursValue <= 24)) {
      setFormMessage({ text: t('form_hours_invalid'), sent: false })
      return
    }
    if ((startTime === '') !== (endTime === '')) {
      setFormMessage({ text: t('form_shift_invalid'), sent: false })
      return
    }
    setSubmitting(true)
    setFormMessage(null)
    try {
      const res = await fetch(`/api/account/employments/${employmentId}/worked-hours`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          work_date: workDate,
          hours: hoursValue,
          start_time: startTime === '' ? null : startTime,
          end_time: endTime === '' ? null : endTime,
          note: note.trim() === '' ? null : note,
        }),
      })
      if (!res.ok) {
        const body = await res.json().catch(() => null)
        setFormMessage({ text: getErrorMessage(body, { statusCode: res.status, locale }), sent: false })
        return
      }
      setFormMessage({ text: t('form_sent'), sent: true })
      setHours('')
      setStartTime('')
      setEndTime('')
      setNote('')
      await loadReports()
    } catch (error) {
      // The request never got an answer: what was typed stays in the form.
      setFormMessage({ text: getErrorMessage(error, { locale }), sent: false })
    } finally {
      setSubmitting(false)
    }
  }

  const withdraw = async (report: WorkedHoursReport) => {
    setWithdrawingId(report.id)
    setFormMessage(null)
    try {
      const res = await fetch(`/api/account/employments/${employmentId}/worked-hours/${report.id}`, {
        method: 'DELETE',
      })
      if (!res.ok) {
        // Most often the employer has just decided it: the list shows that.
        const body = await res.json().catch(() => null)
        setFormMessage({ text: getErrorMessage(body, { statusCode: res.status, locale }), sent: false })
      }
      await loadReports()
    } catch (error) {
      setFormMessage({ text: getErrorMessage(error, { locale }), sent: false })
    } finally {
      setWithdrawingId(null)
    }
  }

  return (
    <>
      <form className="mt-5 flex flex-col gap-4" onSubmit={(event) => void submit(event)}>
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <Label htmlFor="work-date">{t('form_date')}</Label>
            <Input
              id="work-date"
              type="date"
              value={workDate}
              onChange={(e) => setWorkDate(e.target.value)}
              className="tabular-nums"
              required
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="worked-hours">{t('form_hours')}</Label>
            <Input
              id="worked-hours"
              inputMode="decimal"
              value={hours}
              onChange={(e) => setHours(e.target.value)}
              className="tabular-nums"
              required
            />
          </div>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <Label htmlFor="start-time">{t('form_start')}</Label>
            <Input
              id="start-time"
              type="time"
              value={startTime}
              onChange={(e) => setStartTime(e.target.value)}
              className="tabular-nums"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="end-time">{t('form_end')}</Label>
            <Input
              id="end-time"
              type="time"
              value={endTime}
              onChange={(e) => setEndTime(e.target.value)}
              className="tabular-nums"
            />
          </div>
        </div>
        <p className="-mt-2 text-xs text-muted-foreground">{t('form_shift_hint')}</p>
        <div className="space-y-1.5">
          <Label htmlFor="worked-note">{t('form_note')}</Label>
          <Textarea id="worked-note" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} rows={2} />
        </div>
        {formMessage && (
          <p role={formMessage.sent ? 'status' : 'alert'} className="text-sm text-foreground">
            {formMessage.text}
          </p>
        )}
        <Button type="submit" size="lg" loading={submitting}>
          {t('form_submit')}
        </Button>
      </form>

      <OwnReportsList
        title={t('list_title')}
        empty={t('list_empty')}
        reports={reports}
        failedText={loadFailed ? t('load_failed') : null}
        withdrawingId={withdrawingId}
        onWithdraw={(report) => void withdraw(report)}
        summary={(report) => (
          <>
            <span className="date-figures">{formatDate(report.work_date)}</span>
            <span className="text-muted-foreground tabular-nums">
              {' · '}
              {t('hours_value', { hours: report.hours })}
            </span>
            {report.start_time && report.end_time && (
              <span className="block truncate text-xs text-muted-foreground tabular-nums">
                {t('shift_value', { start: report.start_time, end: report.end_time })}
              </span>
            )}
          </>
        )}
      />
    </>
  )
}
