'use client'

/**
 * Frånvaro att godkänna: absence employees reported through their own login
 * (lib/salary/absence-requests.ts), waiting for the employer. Approving
 * registers the days in the payroll calendar, the calendar's own write path
 * (locks and late days apply); rejecting keeps the report with the decision.
 * A report the reader made through an employee login of their own shows no
 * buttons: someone else decides it.
 *
 * Renders nothing until something waits: on the payroll page for the whole
 * company, beside an employee's calendar on the payslip for that employee.
 */
import { useCallback, useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { DetailSection } from '@/components/ui/detail-section'
import { HelpPopover } from '@/components/ui/help-popover'
import { TD_CLASS, TH_CLASS } from '@/components/ui/dry-table'
import { DestructiveConfirmDialog, useDestructiveConfirm } from '@/components/ui/destructive-confirm-dialog'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { cn, formatDate } from '@/lib/utils'
import { useAbsenceTypeLabel } from '@/components/salary/absence-type-label'

interface PendingRequest {
  id: string
  employee_id: string
  employee_name: string
  date_from: string
  date_to: string
  absence_type: string
  hours_per_day: number | null
  note: string | null
  /** Made by the reader through an employee login of their own: someone else decides it. */
  own: boolean
}

/** The props of the employer's lists of what employees reported: absence here, worked hours in WorkedHoursReportsPanel. */
export interface EmployeeReportsPanelProps {
  /** Only this employee's reports (the payslip's calendar); all of the company's when left out. */
  employeeId?: string
  canWrite: boolean
  /** After a decision, so the host can reload what the approval registered. */
  onDecided?: () => void
  className?: string
}

export function AbsenceRequestsPanel({ employeeId, canWrite, onDecided, className }: EmployeeReportsPanelProps) {
  const t = useTranslations('employee_absence')
  const typeLabel = useAbsenceTypeLabel()
  const locale = useLocale() as ErrorLocale
  const { dialogProps, confirm } = useDestructiveConfirm()
  const [requests, setRequests] = useState<PendingRequest[]>([])
  const [busyId, setBusyId] = useState<string | null>(null)
  const [rowError, setRowError] = useState<{ id: string; message: string } | null>(null)

  const load = useCallback(async () => {
    try {
      const query = employeeId ? `?employee_id=${encodeURIComponent(employeeId)}` : ''
      const res = await fetch(`/api/salary/absence-requests${query}`)
      if (!res.ok) return
      const body = (await res.json()) as { data: PendingRequest[] }
      setRequests(body.data ?? [])
    } catch {
      // A secondary list: the page around it carries on without it.
    }
  }, [employeeId])

  useEffect(() => {
    void load()
  }, [load])

  const decide = async (request: PendingRequest, decision: 'approve' | 'reject'): Promise<boolean> => {
    setBusyId(request.id)
    setRowError(null)
    try {
      const res = await fetch(`/api/salary/absence-requests/${request.id}/decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision }),
      })
      if (!res.ok) {
        const body = await res.json().catch(() => null)
        setRowError({ id: request.id, message: getErrorMessage(body, { statusCode: res.status, locale }) })
        return false
      }
      setRequests((rows) => rows.filter((r) => r.id !== request.id))
      onDecided?.()
      return true
    } finally {
      setBusyId(null)
    }
  }

  const reject = async (request: PendingRequest) => {
    await confirm(
      {
        title: t('requests_reject_confirm_title'),
        description: t('requests_reject_confirm_body'),
        confirmLabel: t('requests_reject'),
      },
      async () => {
        await decide(request, 'reject')
      },
    )
  }

  if (requests.length === 0) return null

  return (
    <DetailSection
      className={className}
      kicker={t('requests_title', { count: requests.length })}
      help={<HelpPopover>{t('requests_help')}</HelpPopover>}
    >
      <div className="-mx-2 overflow-x-auto">
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr>
              {!employeeId && <th className={TH_CLASS}>{t('requests_th_employee')}</th>}
              <th className={TH_CLASS}>{t('requests_th_type')}</th>
              <th className={TH_CLASS}>{t('requests_th_dates')}</th>
              <th className={cn(TH_CLASS, 'w-full')}>{t('requests_th_note')}</th>
              {canWrite && <th className={TH_CLASS} aria-label={t('requests_th_actions')} />}
            </tr>
          </thead>
          <tbody className="stagger-enter">
            {requests.map((request) => (
              <tr key={request.id} className="group transition-colors duration-150 hover:bg-secondary/35">
                {!employeeId && (
                  <td className={cn(TD_CLASS, 'whitespace-nowrap')} data-ph-mask="">
                    {request.employee_name}
                  </td>
                )}
                <td className={cn(TD_CLASS, 'whitespace-nowrap')}>
                  {typeLabel(request.absence_type)}
                  {request.hours_per_day != null && (
                    <span className="text-muted-foreground tabular-nums">
                      {' · '}
                      {t('hours_value', { hours: request.hours_per_day })}
                    </span>
                  )}
                </td>
                <td className={cn(TD_CLASS, 'whitespace-nowrap date-figures')}>
                  {request.date_from === request.date_to
                    ? formatDate(request.date_from)
                    : t('range', { from: formatDate(request.date_from), to: formatDate(request.date_to) })}
                </td>
                <td className={cn(TD_CLASS, 'max-w-0 w-full truncate text-muted-foreground')} data-ph-mask="">
                  {rowError?.id === request.id ? (
                    <span className="text-foreground">{rowError.message}</span>
                  ) : (
                    request.note ?? ''
                  )}
                </td>
                {canWrite && request.own && (
                  <td className={cn(TD_CLASS, 'whitespace-nowrap text-right text-xs text-muted-foreground')}>
                    {t('requests_own')}
                  </td>
                )}
                {canWrite && !request.own && (
                  <td className={cn(TD_CLASS, 'whitespace-nowrap text-right')}>
                    <span className="inline-flex gap-1">
                      <Button
                        type="button"
                        variant="row"
                        disabled={busyId !== null}
                        onClick={() => void reject(request)}
                      >
                        {t('requests_reject')}
                      </Button>
                      <Button
                        type="button"
                        variant="row-primary"
                        loading={busyId === request.id}
                        disabled={busyId !== null && busyId !== request.id}
                        onClick={() => void decide(request, 'approve')}
                      >
                        {t('requests_approve')}
                      </Button>
                    </span>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {canWrite && <p className="mt-2 text-xs text-muted-foreground">{t('requests_approve_overwrites')}</p>}
      <DestructiveConfirmDialog {...dialogProps} />
    </DetailSection>
  )
}
