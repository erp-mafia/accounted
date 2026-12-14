'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { LoadError } from '@/components/ui/empty-state'
import { SegmentedControl } from '@/components/ui/segmented-control'
import {
  StandaloneHeading,
  StandaloneMessage,
  StandalonePage,
  StandaloneSmall,
  STANDALONE_LINK_CLASS,
} from '@/components/standalone/StandalonePage'
import { useAbsenceTypeLabel } from '@/components/salary/absence-type-label'
import { ABSENCE_TYPES, type AbsenceType } from '@/lib/salary/absence-types'
import { signOutAndNavigate } from '@/lib/auth/session-client'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { formatDate } from '@/lib/utils'
import { parseDecimalInput } from '@/lib/money'
import type { NamedPayInputReportRow, ReportablePayType } from '@/lib/salary/pay-input-reports'
import { EmployeeWorkedHoursSection } from './employee-worked-hours-section'
import { EmployeePayInputSection, type PayInputReportsState } from './employee-pay-input-section'
import { OwnReportsList, type OwnReport } from './own-reports-list'

interface Employment {
  id: string
  company_name: string
  employee_name: string
}

interface AbsenceReport extends OwnReport {
  date_from: string
  date_to: string
  absence_type: string
  hours_per_day: number | null
  note: string | null
}

/**
 * The employee's own page: report absence, worked hours or tillägg to the
 * employer and see what was reported and decided. Tillägg shows only when
 * the employer opened a pay type to employees. Reads and writes only through
 * /api/account/employments, which answers for the signed-in person alone.
 */
export function EmployeeAbsenceClient() {
  const t = useTranslations('employee_absence')
  const typeLabel = useAbsenceTypeLabel()
  const locale = useLocale() as ErrorLocale
  const [employments, setEmployments] = useState<Employment[] | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [reports, setReports] = useState<AbsenceReport[] | null>(null)

  const today = todayIsoStockholm()
  const [absenceType, setAbsenceType] = useState<AbsenceType>('sick')
  const [dateFrom, setDateFrom] = useState(today)
  const [dateTo, setDateTo] = useState(today)
  const [hours, setHours] = useState('')
  const [note, setNote] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [formMessage, setFormMessage] = useState<{ text: string; sent: boolean } | null>(null)
  const [withdrawingId, setWithdrawingId] = useState<string | null>(null)
  const [mode, setMode] = useState<'absence' | 'worked' | 'pay'>('absence')
  const [payInputs, setPayInputs] = useState<PayInputReportsState | null>(null)
  // Only the latest load sets the tillägg: a slow load for an employer the
  // person has since switched away from must not bring its list back.
  const payInputSeq = useRef(0)

  // Vacation is whole days (Semesterlagen 3 a §): no hours to give.
  const isVacation = absenceType === 'vacation'

  const loadEmployments = useCallback(async () => {
    setLoadFailed(false)
    try {
      const res = await fetch('/api/account/employments')
      if (!res.ok) throw new Error(String(res.status))
      const body = (await res.json()) as { data: Employment[] }
      setEmployments(body.data)
      setSelectedId((current) => current ?? body.data[0]?.id ?? null)
    } catch {
      setLoadFailed(true)
    }
  }, [])

  const loadReports = useCallback(async (employmentId: string) => {
    try {
      const res = await fetch(`/api/account/employments/${employmentId}/absence-requests`)
      if (!res.ok) throw new Error(String(res.status))
      const body = (await res.json()) as { data: AbsenceReport[] }
      setReports(body.data)
    } catch {
      setLoadFailed(true)
    }
  }, [])

  const loadPayInputs = useCallback(async (employmentId: string) => {
    const seq = ++payInputSeq.current
    try {
      const res = await fetch(`/api/account/employments/${employmentId}/pay-input-reports`)
      if (!res.ok) throw new Error(String(res.status))
      const body = (await res.json()) as { data: NamedPayInputReportRow[]; pay_types: ReportablePayType[] }
      if (seq === payInputSeq.current) setPayInputs({ reports: body.data, payTypes: body.pay_types, failed: false })
    } catch {
      // Said in the tillägg part when it shows; the rest of the page carries on.
      if (seq === payInputSeq.current) {
        setPayInputs((current) => (current ? { ...current, failed: true } : current))
      }
    }
  }, [])

  useEffect(() => {
    void loadEmployments()
  }, [loadEmployments])

  useEffect(() => {
    if (!selectedId) return
    setPayInputs(null)
    void loadPayInputs(selectedId)
  }, [selectedId, loadPayInputs])

  useEffect(() => {
    if (!selectedId) return
    setReports(null)
    void loadReports(selectedId)
  }, [selectedId, loadReports])

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!selectedId) return
    const hoursGiven = !isVacation && hours.trim() !== ''
    const hoursValue = hoursGiven ? parseDecimalInput(hours) : null
    if (hoursGiven && (hoursValue === null || !(hoursValue > 0 && hoursValue <= 24))) {
      setFormMessage({ text: t('form_hours_invalid'), sent: false })
      return
    }
    setSubmitting(true)
    setFormMessage(null)
    try {
      const res = await fetch(`/api/account/employments/${selectedId}/absence-requests`, {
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
      await loadReports(selectedId)
    } finally {
      setSubmitting(false)
    }
  }

  const withdraw = async (report: AbsenceReport) => {
    if (!selectedId) return
    setWithdrawingId(report.id)
    try {
      const res = await fetch(`/api/account/employments/${selectedId}/absence-requests/${report.id}`, {
        method: 'DELETE',
      })
      if (res.ok) await loadReports(selectedId)
    } finally {
      setWithdrawingId(null)
    }
  }

  const signOutLink = (
    <button type="button" className={STANDALONE_LINK_CLASS} onClick={() => void signOutAndNavigate('/login')}>
      {t('sign_out')}
    </button>
  )

  if (loadFailed) {
    return (
      <StandalonePage width="form">
        <LoadError title={t('load_failed')} onRetry={() => void loadEmployments()} />
      </StandalonePage>
    )
  }

  if (!employments) {
    return (
      <StandalonePage width="form" busy>
        <LateReveal>
          <Skeleton className="h-7 w-40" />
          <Skeleton className="mt-5 h-8 w-full" />
          <Skeleton className="mt-3 h-8 w-full" />
        </LateReveal>
      </StandalonePage>
    )
  }

  if (employments.length === 0) {
    return (
      <StandaloneMessage title={t('none_title')} body={t('none_body')}>
        {signOutLink}
      </StandaloneMessage>
    )
  }

  const selected = employments.find((e) => e.id === selectedId) ?? employments[0]
  // Tillägg are offered while the employer has opened a pay type, or the
  // person has reports of their own to follow.
  const offersPayInputs = !!payInputs && (payInputs.payTypes.length > 0 || payInputs.reports.length > 0)
  const shownMode = mode === 'pay' && !offersPayInputs ? 'absence' : mode

  return (
    <StandalonePage width="form">
      <StandaloneHeading
        title={t('title')}
        sub={t('employee_at', { name: selected.employee_name, company: selected.company_name })}
      />

      {employments.length > 1 && (
        <div className="mt-5 space-y-1.5">
          <Label htmlFor="employment">{t('employer_label')}</Label>
          <Select value={selected.id} onValueChange={setSelectedId}>
            <SelectTrigger id="employment">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {employments.map((employment) => (
                <SelectItem key={employment.id} value={employment.id}>
                  {employment.company_name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}

      <SegmentedControl
        className="mt-5"
        value={shownMode}
        onChange={setMode}
        aria-label={t('mode_label')}
        options={[
          { value: 'absence', label: t('mode_absence') },
          { value: 'worked', label: t('mode_worked') },
          ...(offersPayInputs ? [{ value: 'pay' as const, label: t('mode_pay') }] : []),
        ]}
      />

      {shownMode === 'pay' && payInputs ? (
        <EmployeePayInputSection
          key={selected.id}
          employmentId={selected.id}
          state={payInputs}
          reload={() => loadPayInputs(selected.id)}
        />
      ) : shownMode === 'worked' ? (
        <EmployeeWorkedHoursSection key={selected.id} employmentId={selected.id} />
      ) : (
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
      )}

      <StandaloneSmall>
        {t('only_own')} {signOutLink}
      </StandaloneSmall>
    </StandalonePage>
  )
}
