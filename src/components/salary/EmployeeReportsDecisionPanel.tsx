'use client'

/**
 * The employer's list of what employees reported through their own login and
 * wait for a decision, one row per report: worked hours
 * (WorkedHoursReportsPanel) and tillägg (PayInputReportsPanel) give their
 * own columns, route and texts. Approving or rejecting posts the decision;
 * approve all approves the listed reports one at a time and stops at the
 * first refusal, said on its row. A report the reader made through an
 * employee login of their own shows no buttons and approve all passes it:
 * someone else decides it.
 *
 * Renders nothing until something waits, or a line with a retry when the
 * list could not be read: on the payroll page for the whole company, beside
 * an employee's calendar on the payslip for that employee.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { DetailSection } from '@/components/ui/detail-section'
import { HelpPopover } from '@/components/ui/help-popover'
import { TD_CLASS, TH_CLASS } from '@/components/ui/dry-table'
import { DestructiveConfirmDialog, useDestructiveConfirm } from '@/components/ui/destructive-confirm-dialog'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { cn } from '@/lib/utils'
import type { EmployeeReportsPanelProps } from '@/components/salary/AbsenceRequestsPanel'

/** What every waiting report of the list has, whatever was reported. */
export interface DecidableReport {
  id: string
  employee_name: string
  note: string | null
  /** Made by the reader through an employee login of their own: someone else decides it. */
  own: boolean
}

/** One column of what was reported, between the employee and the note. */
export interface DecidableReportColumn<T> {
  header: string
  headerClassName?: string
  cellClassName?: string
  cell: (report: T) => ReactNode
}

export function EmployeeReportsDecisionPanel<T extends DecidableReport>({
  employeeId,
  canWrite,
  onDecided,
  className,
  namespace,
  endpoint,
  columns,
  footnote,
}: EmployeeReportsPanelProps & {
  /** Message namespace with the requests_* texts (title, help, buttons, headers, load failure). */
  namespace: 'employee_worked_hours' | 'employee_pay_inputs'
  /** The waiting list's route; a decision posts to `${endpoint}/{id}/decision`. */
  endpoint: '/api/salary/worked-hours-reports' | '/api/salary/pay-input-reports'
  columns: DecidableReportColumn<T>[]
  /** Under the table, for a writer: what approving does. */
  footnote: string
}) {
  const t = useTranslations(namespace)
  const locale = useLocale() as ErrorLocale
  const { dialogProps, confirm } = useDestructiveConfirm()
  const [reports, setReports] = useState<T[]>([])
  const [busyId, setBusyId] = useState<string | null>(null)
  const [approvingAll, setApprovingAll] = useState(false)
  const [rowError, setRowError] = useState<{ id: string; message: string } | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [loading, setLoading] = useState(false)
  // Only the newest load's answer is shown: an older one arriving late never
  // overwrites it.
  const loadSeq = useRef(0)

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    setLoading(true)
    try {
      const query = employeeId ? `?employee_id=${encodeURIComponent(employeeId)}` : ''
      const res = await fetch(`${endpoint}${query}`)
      if (!res.ok) throw new Error(String(res.status))
      const body = (await res.json()) as { data: T[] }
      if (seq !== loadSeq.current) return
      setReports(body.data ?? [])
      setLoadFailed(false)
    } catch {
      // Said, with a retry: a hidden panel would read as nothing waiting.
      if (seq === loadSeq.current) setLoadFailed(true)
    } finally {
      if (seq === loadSeq.current) setLoading(false)
    }
  }, [employeeId, endpoint])

  useEffect(() => {
    void load()
  }, [load])

  const decide = async (report: T, decision: 'approve' | 'reject'): Promise<boolean> => {
    setBusyId(report.id)
    setRowError(null)
    try {
      const res = await fetch(`${endpoint}/${report.id}/decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision }),
      })
      if (!res.ok) {
        const body = await res.json().catch(() => null)
        setRowError({ id: report.id, message: getErrorMessage(body, { statusCode: res.status, locale }) })
        return false
      }
      setReports((rows) => rows.filter((r) => r.id !== report.id))
      return true
    } catch (error) {
      // No answer at all: said on the row, and approve all stops here.
      setRowError({ id: report.id, message: getErrorMessage(error, { locale }) })
      return false
    } finally {
      setBusyId(null)
    }
  }

  const approveOne = async (report: T) => {
    if (await decide(report, 'approve')) onDecided?.()
  }

  const approveAll = async () => {
    setApprovingAll(true)
    let approved = 0
    try {
      for (const report of reports.filter((r) => !r.own)) {
        if (!(await decide(report, 'approve'))) break
        approved += 1
      }
    } finally {
      setApprovingAll(false)
      if (approved > 0) onDecided?.()
    }
  }

  const reject = async (report: T) => {
    await confirm(
      {
        title: t('requests_reject_confirm_title'),
        description: t('requests_reject_confirm_body'),
        confirmLabel: t('requests_reject'),
      },
      async () => {
        if (await decide(report, 'reject')) onDecided?.()
      },
    )
  }

  if (reports.length === 0) {
    if (!loadFailed) return null
    return (
      <div className={cn('flex flex-wrap items-center gap-2 text-sm', className)} role="alert">
        <span>{t('requests_load_failed')}</span>
        <Button type="button" variant="row" loading={loading} disabled={loading} onClick={() => void load()}>
          {t('requests_retry')}
        </Button>
      </div>
    )
  }

  const busy = busyId !== null || approvingAll
  const decidable = reports.filter((r) => !r.own).length

  return (
    <DetailSection
      className={className}
      kicker={t('requests_title', { count: reports.length })}
      help={<HelpPopover>{t('requests_help')}</HelpPopover>}
      aside={
        canWrite && decidable > 1 ? (
          <Button
            type="button"
            variant="row"
            loading={approvingAll}
            disabled={busy && !approvingAll}
            onClick={() => void approveAll()}
          >
            {t('requests_approve_all')}
          </Button>
        ) : undefined
      }
    >
      <div className="-mx-2 overflow-x-auto">
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr>
              {!employeeId && <th className={TH_CLASS}>{t('requests_th_employee')}</th>}
              {columns.map((column) => (
                <th key={column.header} className={cn(TH_CLASS, column.headerClassName)}>
                  {column.header}
                </th>
              ))}
              <th className={cn(TH_CLASS, 'w-full')}>{t('requests_th_note')}</th>
              {canWrite && <th className={TH_CLASS} aria-label={t('requests_th_actions')} />}
            </tr>
          </thead>
          <tbody className="stagger-enter">
            {reports.map((report) => (
              <tr key={report.id} className="group transition-colors duration-150 hover:bg-secondary/35">
                {!employeeId && (
                  <td className={cn(TD_CLASS, 'whitespace-nowrap')} data-ph-mask="">
                    {report.employee_name}
                  </td>
                )}
                {columns.map((column) => (
                  <td key={column.header} className={cn(TD_CLASS, column.cellClassName)}>
                    {column.cell(report)}
                  </td>
                ))}
                <td className={cn(TD_CLASS, 'max-w-0 w-full truncate text-muted-foreground')} data-ph-mask="">
                  {rowError?.id === report.id ? (
                    <span className="text-foreground">{rowError.message}</span>
                  ) : (
                    report.note ?? ''
                  )}
                </td>
                {canWrite && report.own && (
                  <td className={cn(TD_CLASS, 'whitespace-nowrap text-right text-xs text-muted-foreground')}>
                    {t('requests_own')}
                  </td>
                )}
                {canWrite && !report.own && (
                  <td className={cn(TD_CLASS, 'whitespace-nowrap text-right')}>
                    <span className="inline-flex gap-1">
                      <Button type="button" variant="row" disabled={busy} onClick={() => void reject(report)}>
                        {t('requests_reject')}
                      </Button>
                      <Button
                        type="button"
                        variant="row-primary"
                        loading={busyId === report.id}
                        disabled={busy && busyId !== report.id}
                        onClick={() => void approveOne(report)}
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
      {canWrite && <p className="mt-2 text-xs text-muted-foreground">{footnote}</p>}
      <DestructiveConfirmDialog {...dialogProps} />
    </DetailSection>
  )
}
