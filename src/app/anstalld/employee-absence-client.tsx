'use client'

import { useCallback, useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { LoadError } from '@/components/ui/empty-state'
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
import { cn, formatDate } from '@/lib/utils'
import { parseDecimalInput } from '@/lib/money'

interface Employment {
  id: string
  company_name: string
  employee_name: string
}

interface AbsenceReport {
  id: string
  date_from: string
  date_to: string
  absence_type: string
  hours_per_day: number | null
  note: string | null
  /** approving: the employer is approving it right now; shown as waiting. */
  status: 'pending' | 'approving' | 'approved' | 'rejected' | 'withdrawn'
  decision_note: string | null
}

/**
 * The employee's own absence page: report absence to the employer and see
 * what was reported and decided. Reads and writes only through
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

  useEffect(() => {
    void loadEmployments()
  }, [loadEmployments])

  useEffect(() => {
    if (!selectedId) return
    setReports(null)
    void loadReports(selectedId)
  }, [selectedId, loadReports])

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!selectedId) return
    const hoursGiven = hours.trim() !== ''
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

  const statusText = (report: AbsenceReport) => {
    switch (report.status) {
      case 'approved':
        return t('status_approved')
      case 'rejected':
        return t('status_rejected')
      case 'withdrawn':
        return t('status_withdrawn')
      default:
        return t('status_pending')
    }
  }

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

      <section className="mt-8">
        <h2 className="border-b-hairline pb-2 text-xs font-medium text-muted-foreground">{t('list_title')}</h2>
        {reports === null ? (
          <LateReveal>
            <Skeleton className="mt-3 h-9 w-full" />
          </LateReveal>
        ) : reports.length === 0 ? (
          <p className="py-3 text-sm text-muted-foreground">{t('list_empty')}</p>
        ) : (
          <ul className="stagger-enter">
            {reports.map((report) => (
              <li key={report.id} className="flex min-h-11 items-center gap-3 border-b-hairline py-2 text-sm">
                <div className="min-w-0 flex-1">
                  <p className="truncate">
                    {typeLabel(report.absence_type)}
                    <span className="date-figures text-muted-foreground">
                      {' · '}
                      {report.date_from === report.date_to
                        ? formatDate(report.date_from)
                        : t('range', { from: formatDate(report.date_from), to: formatDate(report.date_to) })}
                    </span>
                  </p>
                  {report.decision_note && (
                    <p className="truncate text-xs text-muted-foreground">{report.decision_note}</p>
                  )}
                </div>
                <span
                  className={cn(
                    'whitespace-nowrap text-muted-foreground',
                    (report.status === 'pending' || report.status === 'approving') && 'text-foreground',
                  )}
                >
                  {statusText(report)}
                </span>
                {report.status === 'pending' && (
                  <Button
                    type="button"
                    variant="ghost"
                    loading={withdrawingId === report.id}
                    onClick={() => void withdraw(report)}
                  >
                    {t('withdraw')}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <StandaloneSmall>
        {t('only_own')} {signOutLink}
      </StandaloneSmall>
    </StandalonePage>
  )
}
