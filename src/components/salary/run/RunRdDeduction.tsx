'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { DetailSection } from '@/components/ui/detail-section'
import { HelpPopover } from '@/components/ui/help-popover'
import { RowFailure } from '@/components/ui/row-failure'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { agiReportingPeriod, formatAgiPeriodDashed } from '@/lib/deadlines/agi-reporting-period'
import { PRE_APPROVAL_STATUSES } from '@/lib/salary/calculation-state'
import { payslipsAsBooked } from '@/lib/salary/avgifter-to-pay'
import { rdDeductionForRun } from '@/lib/salary/rd-deduction'
import {
  asksRdMonth,
  RD_MONTH_ANSWERS,
  rdMonthAnswer,
  rdMonthUnanswered,
  rdMonthWithoutAvdrag,
  type RdMonthAnswer,
} from '@/lib/salary/rd-month-answers'
import { formatMonth } from '@/lib/utils'
import type { SalaryRunEmployee } from '@/types'
import { formatRunAmount, type RunDetail } from './types'

const ANSWER_LABEL: Record<RdMonthAnswer, string> = {
  hours_met: 'rd_answer_hours_met',
  four_months_before: 'rd_answer_four_months_before',
  not_met: 'rd_answer_not_met',
}

function nameOf(sre: SalaryRunEmployee): string {
  return [sre.employee?.first_name, sre.employee?.last_name].filter(Boolean).join(' ')
}

/**
 * The month's FoU-avdrag answers, one row per employee the run asks about
 * (lib/salary/rd-month-answers.ts). Nothing is shown for a run without one.
 */
export function RunRdDeduction({
  run,
  employees,
  canWrite,
  isCalculated,
  busy,
  onSaved,
}: {
  run: RunDetail
  employees: SalaryRunEmployee[]
  canWrite: boolean
  isCalculated: boolean
  /** Another action on the run is going on. */
  busy: boolean
  onSaved: () => Promise<void> | void
}) {
  const t = useTranslations('salary_run')
  const locale = useLocale() as ErrorLocale
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

  const month = formatAgiPeriodDashed(agiReportingPeriod(run))
  const asked = employees.filter((sre) => asksRdMonth(sre, month))
  if (asked.length === 0) return null

  const editable = canWrite && (PRE_APPROVAL_STATUSES as readonly string[]).includes(run.status)
  const unanswered = asked.filter((sre) => rdMonthUnanswered(sre, month))
  const payslips = run.status === 'booked' || run.status === 'corrected' ? payslipsAsBooked(employees) : employees
  const deduction = isCalculated ? rdDeductionForRun(payslips, run.calculation_params) : null
  const without = isCalculated ? rdMonthWithoutAvdrag(payslips, month, run.calculation_params) : []

  async function save(rows: SalaryRunEmployee[], answer: RdMonthAnswer) {
    setSaving(true)
    setFailure(null)
    try {
      const res = await fetch(`/api/salary/runs/${run.id}/rd-deduction`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ month, answers: rows.map((sre) => ({ employee_id: sre.employee_id, answer })) }),
      })
      if (!res.ok) {
        const result = await res.json().catch(() => ({}))
        setFailure(getErrorMessage(result, { context: 'salary', statusCode: res.status, locale }))
      }
      // A refusal means the page is behind the run: read it again too.
      await onSaved()
    } catch (err) {
      setFailure(err instanceof Error ? getErrorMessage(err, { locale }) : t('unknown_error'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <DetailSection
      kicker={t('rd_title', { month: formatMonth(`${month}-01`, locale, { year: true }) })}
      help={
        <HelpPopover>
          <p>{t('rd_help_conditions')}</p>
          <p className="mt-2">{t('rd_help_deduction')}</p>
          <p className="mt-2">{t('rd_help_limits')}</p>
          <p className="mt-2">{t('rd_help_correction')}</p>
        </HelpPopover>
      }
      aside={
        editable && unanswered.length > 1 ? (
          <Button variant="outline" className="-my-1" disabled={busy || saving} onClick={() => void save(unanswered, 'hours_met')}>
            {t('rd_yes_for_all')}
          </Button>
        ) : undefined
      }
    >
      <ul>
        {asked.map((sre) => {
          const name = nameOf(sre)
          const own = deduction?.byEmployee.get(sre.employee_id)
          const answered = rdMonthAnswer(sre, month)
          return (
            <li key={sre.id} className="flex min-h-9 flex-wrap items-center gap-x-4 gap-y-1 py-1.5 text-sm">
              <span className="min-w-0 flex-1">{name}</span>
              {own ? <span className="tabular-nums text-muted-foreground">{formatRunAmount(-own)}</span> : null}
              {editable ? (
                <Select
                  value={answered ?? ''}
                  onValueChange={(value) => void save([sre], value as RdMonthAnswer)}
                  disabled={busy || saving}
                >
                  <SelectTrigger className="h-8 w-full text-sm sm:w-[300px]" aria-label={t('rd_answer_label', { name })}>
                    <SelectValue placeholder={t('rd_answer_placeholder')} />
                  </SelectTrigger>
                  <SelectContent>
                    {RD_MONTH_ANSWERS.map((answer) => (
                      <SelectItem key={answer} value={answer}>
                        {t(ANSWER_LABEL[answer])}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <span className="w-full sm:w-auto">{answered ? t(ANSWER_LABEL[answered]) : t('rd_not_answered')}</span>
              )}
            </li>
          )
        })}
      </ul>
      {editable && unanswered.length > 0 && <p className="mt-1 text-sm text-muted-foreground">{t('rd_unanswered_note')}</p>}
      {without.map(({ row, adjusted }) => (
        <p key={row.id} className="mt-1 text-sm text-muted-foreground">
          {t(adjusted ? 'rd_none_adjusted' : 'rd_none_only_pension', { name: nameOf(row) })}
        </p>
      ))}
      <RowFailure className="mt-1">{failure}</RowFailure>
      {deduction && (
        <p className="mt-2 flex justify-between gap-4 border-t-total pt-2 text-sm tabular-nums">
          <span>{t('rd_total')}</span>
          <span>{formatRunAmount(-deduction.deduction)}</span>
        </p>
      )}
    </DetailSection>
  )
}
