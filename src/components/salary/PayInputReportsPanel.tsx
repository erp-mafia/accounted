'use client'

/**
 * Tillägg att godkänna: quantities of a pay type employees reported through
 * their own login (lib/salary/pay-input-reports.ts), restid or mattillägg on
 * a date, waiting for the employer. Approving writes a row of the pay-input
 * register (Löneunderlag), which the run whose avvikelseperiod holds the
 * date pays at the pay type's price (register locks apply); rejecting keeps
 * the report with the decision. The list itself is
 * EmployeeReportsDecisionPanel.
 */
import { useTranslations } from 'next-intl'
import { formatCurrency, formatDate } from '@/lib/utils'
import type { EmployeeReportsPanelProps } from '@/components/salary/AbsenceRequestsPanel'
import type { CompanyPayInputReportRow } from '@/lib/salary/pay-input-reports'
import { EmployeeReportsDecisionPanel } from './EmployeeReportsDecisionPanel'

export function PayInputReportsPanel(props: EmployeeReportsPanelProps) {
  const t = useTranslations('employee_pay_inputs')
  return (
    <EmployeeReportsDecisionPanel<CompanyPayInputReportRow>
      {...props}
      namespace="employee_pay_inputs"
      endpoint="/api/salary/pay-input-reports"
      footnote={t('requests_approve_effect')}
      columns={[
        {
          header: t('requests_th_date'),
          cellClassName: 'whitespace-nowrap date-figures',
          cell: (report) => formatDate(report.input_date),
        },
        { header: t('requests_th_pay_type'), cellClassName: 'whitespace-nowrap', cell: (report) => report.pay_type_name },
        {
          header: t('requests_th_quantity'),
          headerClassName: 'text-right',
          cellClassName: 'whitespace-nowrap text-right tabular-nums',
          cell: (report) => (
            <>
              {t('quantity_value', { quantity: report.quantity })}
              {report.unit_price !== null && (
                <span className="text-muted-foreground">
                  {' · '}
                  {t('price_value', { price: formatCurrency(report.unit_price) })}
                </span>
              )}
            </>
          ),
        },
      ]}
    />
  )
}
