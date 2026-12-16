'use client'

import { useTranslations } from 'next-intl'
import { ChevronRightIcon } from '@/components/icons'
import { DetailSection } from '@/components/ui/detail-section'
import { TaxTableStatus } from '@/components/salary/TaxTableStatus'
import { declaredAvgifterNote } from '@/lib/salary/effective-figures'
import { avgiftAfterDeductionsForRun } from '@/lib/salary/fou-avdrag'
import { formatCurrency } from '@/lib/utils'
import type { SalaryRunEmployee } from '@/types'
import { formatRunAmount } from './types'

type SreWithEmployee = SalaryRunEmployee & {
  employee?: { first_name: string; last_name: string }
}

interface RunCalculationDetailsProps {
  periodYear: number
  employees: SalaryRunEmployee[]
  /** False while a change waits for a new calculation. */
  isCalculated: boolean
  /** The run's frozen payroll-config snapshot (sats and caps for the AGI figure). */
  calculationParams: Record<string, unknown> | null
}

export function RunCalculationDetails({ periodYear, employees, isCalculated, calculationParams }: RunCalculationDetailsProps) {
  const t = useTranslations('salary_run')
  const withBreakdown = employees.filter(e => e.calculation_breakdown)
  if (withBreakdown.length === 0) return null
  // The per-employee steps end in öre-exact avgifter; the AGI declares the
  // run's avgift in whole kronor (Skatteverket's computation, the function
  // the AGI generator files with). When they differ, close the trace with
  // both so the declared amount is explained where the math is read
  // (crm#1149).
  const declared = declaredAvgifterNote(employees, calculationParams)
  // With an FoU-avdrag or regionalt stöd the declared avgift is not what
  // Skatteverket draws: the block then ends in FK487, the amount on 2731.
  // Not while the run waits for a new calculation, as in RunEmployeesTable.
  const afterDeductions = isCalculated ? avgiftAfterDeductionsForRun(employees, calculationParams) : null

  return (
    <DetailSection kicker={t('calculation_details_title')}>
      <div className="space-y-6">
        <TaxTableStatus year={periodYear} compact />
        <div className="space-y-1">
          {withBreakdown.map(sre => {
            const breakdown = sre.calculation_breakdown as {
              steps?: Array<{ label: string; formula: string; output: number | null }>
            }
            const employee = (sre as SreWithEmployee).employee
            // One line per employee, the trace behind it: the ten-odd steps
            // stay one click away instead of filling the page on every visit.
            return (
              <details key={sre.id} className="group">
                <summary className="flex cursor-pointer list-none items-center gap-2 py-1 text-sm transition-colors duration-150 hover:bg-secondary/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
                  <ChevronRightIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform duration-150 group-open:rotate-90" />
                  <span className="font-medium">
                    {employee
                      ? `${employee.first_name} ${employee.last_name}`
                      : sre.employee_id.slice(0, 8)}
                  </span>
                  <span className="text-muted-foreground" aria-hidden>·</span>
                  <span className="text-muted-foreground">{t('calculation_show')}</span>
                </summary>
                {/* Flat calculation steps: one hairline per step, no box. */}
                <div className="mt-1 divide-y divide-border pl-6 text-xs">
                  {(breakdown?.steps || []).map((step, i) => (
                    <div key={i} className="flex justify-between gap-4 py-1">
                      <span className="min-w-0 text-muted-foreground">
                        {step.label}: <span className="font-mono">{step.formula}</span>
                      </span>
                      {step.output !== null && (
                        <span className="shrink-0 tabular-nums">{formatRunAmount(step.output)}</span>
                      )}
                    </div>
                  ))}
                </div>
              </details>
            )
          })}
        </div>
        {(declared || afterDeductions !== null) && (
          <div>
            <h4 className="text-sm font-medium">{t('calculation_declared_title')}</h4>
            <div className="mt-1 divide-y divide-border text-xs">
              {declared && (
                <>
                  <div className="flex justify-between gap-4 py-1">
                    <span className="min-w-0 text-muted-foreground">{t('calculation_computed_label')}</span>
                    <span className="shrink-0 tabular-nums">{formatRunAmount(declared.computed)}</span>
                  </div>
                  <div className="flex justify-between gap-4 py-1">
                    <span className="min-w-0 text-muted-foreground">
                      {t('calculation_declared_label')}:{' '}
                      <span className="font-mono">
                        {t('calculation_declared_formula', { underlag: formatCurrency(declared.declaredUnderlag) })}
                      </span>
                    </span>
                    <span className="shrink-0 tabular-nums">{formatRunAmount(declared.declared)}</span>
                  </div>
                </>
              )}
              {afterDeductions !== null && (
                <div className="flex justify-between gap-4 py-1">
                  <span className="min-w-0 text-muted-foreground">{t('calculation_after_deductions_label')}</span>
                  <span className="shrink-0 tabular-nums">{formatRunAmount(afterDeductions)}</span>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </DetailSection>
  )
}
