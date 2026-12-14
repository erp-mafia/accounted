'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useAbsenceTypeLabel } from '@/components/salary/absence-type-label'
import { ABSENCE_TYPES, type AbsenceType } from '@/lib/salary/absence-types'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { formatDate } from '@/lib/utils'
import { parseDecimalInput } from '@/lib/money'
import { OwnReportsList, type OwnReport } from './own-reports-list'
import { PhoneNotice } from './phone'

export interface AbsenceReport extends OwnReport {
  date_from: string
  date_to: string
  absence_type: string
  hours_per_day: number | null
  note: string | null
  created_at: string
}

/**
 * The employee's own absence: report a period to the employer and see what
 * was reported and decided. The page around it reads the list (it shows the
 * same reports on its start page); this part reports and withdraws through
 * /api/account/employments/[id]/absence-requests, which answers for the
 * signed-in person alone, and asks the page to read again. Opens on the type
 * the page asked for.
 */
export function EmployeeAbsenceSection({
  employmentId,
  initialType = 'sick',
  reports,
  failed,
  reload,
}: {
  employmentId: string
  initialType?: AbsenceType
  /** The person's own absence reports, read by the page around this part; null while they load. */
  reports: AbsenceReport[] | null
  /** The page could not read them: said in place of the list. */
  failed?: boolean
  /** Ask the page to read them again. */
  reload: () => Promise<void>
}) {
  const t = useTranslations('employee_absence')
  const typeLabel = useAbsenceTypeLabel()
  const locale = useLocale() as ErrorLocale

  const today = todayIsoStockholm()
  const [absenceType, setAbsenceType] = useState<AbsenceType>(initialType)
  const [dateFrom, setDateFrom] = useState(today)
  const [dateTo, setDateTo] = useState(today)
  const [hours, setHours] = useState('')
  const [note, setNote] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [formMessage, setFormMessage] = useState<{ text: string; sent: boolean } | null>(null)
  const [withdrawingId, setWithdrawingId] = useState<string | null>(null)

  // Vacation is whole days (Semesterlagen 3 a §): no hours to give.
  const isVacation = absenceType === 'vacation'

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    const hoursGiven = !isVacation && hours.trim() !== ''
    const hoursValue = hoursGiven ? parseDecimalInput(hours) : null
    if (hoursGiven && (hoursValue === null || !(hoursValue > 0 && hoursValue <= 24))) {
      setFormMessage({ text: t('form_hours_invalid'), sent: false })
      return
    }
    setSubmitting(true)
    setFormMessage(null)
    try {
      const res = await fetch(`/api/account/employments/${employmentId}/absence-requests`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          date_from: dateFrom,
          date_to: dateTo,
          absence_type: absenceType,
          hours_per_day: hoursValue,
          note: note.trim() === '' ? null : note,
        }),
      })
      if (!res.ok) {
        const body = await res.json().catch(() => null)
        setFormMessage({ text: getErrorMessage(body, { statusCode: res.status, locale }), sent: false })
        return
      }
      setFormMessage({ text: t('form_sent'), sent: true })
      setNote('')
      setHours('')
      await reload()
    } catch (error) {
      // The request never got an answer: what was typed stays in the form.
      setFormMessage({ text: getErrorMessage(error, { locale }), sent: false })
    } finally {
      setSubmitting(false)
    }
  }

  const withdraw = async (report: AbsenceReport) => {
    setWithdrawingId(report.id)
    try {
      const res = await fetch(`/api/account/employments/${employmentId}/absence-requests/${report.id}`, {
        method: 'DELETE',
      })
      if (res.ok) await reload()
    } finally {
      setWithdrawingId(null)
    }
  }

  return (
    <>
      <form className="mt-5 flex flex-col gap-4" onSubmit={(event) => void submit(event)}>
        <div className="space-y-1.5">
          <Label htmlFor="absence-type">{t('form_type')}</Label>
          <Select value={absenceType} onValueChange={(value) => setAbsenceType(value as AbsenceType)}>
            <SelectTrigger id="absence-type">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {ABSENCE_TYPES.map((type) => (
                <SelectItem key={type} value={type}>
                  {typeLabel(type)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <Label htmlFor="date-from">{t('form_from')}</Label>
            <Input
              id="date-from"
              type="date"
              value={dateFrom}
              onChange={(e) => {
                setDateFrom(e.target.value)
                if (e.target.value && dateTo < e.target.value) setDateTo(e.target.value)
              }}
              className="tabular-nums"
              required
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="date-to">{t('form_to')}</Label>
            <Input
              id="date-to"
              type="date"
              value={dateTo}
              onChange={(e) => setDateTo(e.target.value)}
              className="tabular-nums"
              required
            />
          </div>
        </div>
        {isVacation ? (
          <p className="text-sm text-muted-foreground">{t('form_vacation_hint')}</p>
        ) : (
          <div className="space-y-1.5">
            <Label htmlFor="hours">{t('form_hours')}</Label>
            <Input
              id="hours"
              inputMode="decimal"
              value={hours}
              onChange={(e) => setHours(e.target.value)}
              placeholder={t('form_hours_placeholder')}
              className="max-w-40 tabular-nums"
            />
          </div>
        )}
        <div className="space-y-1.5">
          <Label htmlFor="note">{t('form_note')}</Label>
          <Textarea id="note" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} rows={2} />
        </div>
        {formMessage && <PhoneNotice alert={!formMessage.sent}>{formMessage.text}</PhoneNotice>}
        <Button type="submit" size="lg" loading={submitting}>
          {t('form_submit')}
        </Button>
      </form>

      <OwnReportsList
        title={t('list_title')}
        empty={t('list_empty')}
        reports={reports}
        failedText={failed ? t('load_failed') : null}
        withdrawingId={withdrawingId}
        onWithdraw={(report) => void withdraw(report)}
        summary={(report) => (
          <>
            {typeLabel(report.absence_type)}
            <span className="date-figures text-muted-foreground">
              {' · '}
              {report.date_from === report.date_to
                ? formatDate(report.date_from)
                : t('range', { from: formatDate(report.date_from), to: formatDate(report.date_to) })}
            </span>
          </>
        )}
      />
    </>
  )
}
