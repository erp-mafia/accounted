'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { ArrowDownTrayIcon, SpinnerIcon } from '@/components/icons'
import { downloadFile, RENDERED_DOWNLOAD_TIMEOUT_MS } from '@/lib/browser/download-file'
import type { ErrorLocale } from '@/lib/errors/get-error-message'
import { formatRunPeriod } from '@/lib/salary/next-run-period'
import type { OwnPayslip } from '@/lib/salary/payslips/own-payslips'
import { cn, formatCurrency, formatDate } from '@/lib/utils'
import { monthInWords } from './days'
import { PHONE_BUTTON, PHONE_LEAD, PHONE_LIST_ROW, PhoneNotice, PhoneTitle } from './phone'

/**
 * The person's own payslips from one employer, newest first: those the
 * employer has sent. A press on a row saves its PDF, the copy the mailed link
 * gives. `payslips` is null when they could not be read.
 */
export function PayslipsScreen({
  employmentId,
  company,
  payslips,
  onRetry,
}: {
  employmentId: string
  company: string
  payslips: OwnPayslip[] | null
  onRetry: () => void
}) {
  const t = useTranslations('employee_page')
  const locale = useLocale() as ErrorLocale
  /** The payslip being fetched: one at a time. */
  const [fetching, setFetching] = useState<string | null>(null)
  const [refusal, setRefusal] = useState<string | null>(null)

  const save = async (payslip: OwnPayslip) => {
    setFetching(payslip.salary_run_id)
    setRefusal(null)
    const result = await downloadFile({
      url: `/api/account/employments/${employmentId}/payslips/${payslip.salary_run_id}/pdf`,
      filename: `${formatRunPeriod(payslip)}.pdf`,
      preferServerFilename: true,
      locale,
      timeoutMs: RENDERED_DOWNLOAD_TIMEOUT_MS,
    })
    setFetching(null)
    if (!result.ok) setRefusal(result.reason === 'timeout' ? t('payslip_timeout') : result.message)
  }

  return (
    <>
      <PhoneTitle title={t('action_payslips')} lead={<span data-ph-mask="">{company}</span>} />
      {refusal && <PhoneNotice alert>{refusal}</PhoneNotice>}
      {payslips === null ? (
        <PhoneNotice alert>
          {t('payslips_failed')}
          <Button size="lg" variant="outline" className={cn(PHONE_BUTTON, 'mt-3')} onClick={onRetry}>
            {t('retry')}
          </Button>
        </PhoneNotice>
      ) : payslips.length === 0 ? (
        <div className={cn('mt-4', PHONE_LEAD)}>{t('payslips_empty')}</div>
      ) : (
        <ul className="stagger-enter mt-4 border-t-hairline">
          {payslips.map((payslip) => (
            <li key={payslip.salary_run_id} className="border-b-hairline">
              <button
                type="button"
                disabled={fetching !== null}
                aria-busy={fetching === payslip.salary_run_id || undefined}
                onClick={() => void save(payslip)}
                className={PHONE_LIST_ROW}
              >
                <span className="min-w-0 flex-1">
                  <span className="block text-base text-strong first-letter:uppercase">
                    {monthInWords(`${formatRunPeriod(payslip)}-01`, locale)}
                  </span>
                  <span className="block text-sm tabular-nums text-foreground" data-ph-mask="">
                    {t('payslip_net', { amount: formatCurrency(payslip.net_salary) })}
                  </span>
                  <span className="block text-sm text-muted-foreground">
                    {t('payslip_paid', { date: formatDate(payslip.payment_date) })}
                  </span>
                </span>
                {fetching === payslip.salary_run_id ? (
                  <SpinnerIcon className="h-5 w-5 shrink-0 animate-spin text-muted-foreground" />
                ) : (
                  <ArrowDownTrayIcon className="h-5 w-5 shrink-0 text-muted-foreground" />
                )}
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  )
}
