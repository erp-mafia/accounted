'use client'

/**
 * Arbetad tid att godkänna: hours employees reported through their own login
 * (lib/salary/worked-hours-reports.ts), one day per report, waiting for the
 * employer. Approving registers the day in the payroll calendar, the
 * calendar's own write path (register locks apply); rejecting keeps the
 * report with the decision. The list itself is EmployeeReportsDecisionPanel.
 */
import { useTranslations } from 'next-intl'
import { formatDate } from '@/lib/utils'
import type { EmployeeReportsPanelProps } from '@/components/salary/AbsenceRequestsPanel'
import { EmployeeReportsDecisionPanel, type DecidableReport } from './EmployeeReportsDecisionPanel'

interface PendingReport extends DecidableReport {
  employee_id: string
  work_date: string
  hours: number
  start_time: string | null
  end_time: string | null
}

export function WorkedHoursReportsPanel(props: EmployeeReportsPanelProps) {
  const t = useTranslations('employee_worked_hours')
  return (
    <EmployeeReportsDecisionPanel<PendingReport>
      {...props}
      namespace="employee_worked_hours"
      endpoint="/api/salary/worked-hours-reports"
      footnote={t('requests_approve_overwrites')}
      columns={[
        {
          header: t('requests_th_date'),
          cellClassName: 'whitespace-nowrap date-figures',
          cell: (report) => formatDate(report.work_date),
        },
        {
          header: t('requests_th_hours'),
          cellClassName: 'whitespace-nowrap tabular-nums',
          cell: (report) => (
            <>
              {t('hours_value', { hours: report.hours })}
              {report.start_time && report.end_time && (
                <span className="text-muted-foreground">
                  {' · '}
                  {t('shift_value', { start: report.start_time, end: report.end_time })}
                </span>
              )}
            </>
          ),
        },
      ]}
    />
  )
}
