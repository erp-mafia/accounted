'use client'

import { useTranslations } from 'next-intl'
import { ChevronRightIcon } from '@/components/icons'
import { DetailSection } from '@/components/ui/detail-section'
import { TaxTableStatus } from '@/components/salary/TaxTableStatus'
import { declaredAvgifterNote } from '@/lib/salary/effective-figures'
import { formatCurrency } from '@/lib/utils'
import type { SalaryRunEmployee } from '@/types'
import { formatRunAmount } from './types'

type SreWithEmployee = SalaryRunEmployee & {
  employee?: { first_name: string; last_name: string }
}

interface RunCalculationDetailsProps {
  periodYear: number
  employees: SalaryRunEmployee[]
  /** The run's frozen payroll-config snapshot (sats and caps for the AGI figure). */
  calculationParams: Record<string, unknown> | null
  /** False once an input changed: what the run declares then waits for a new calculation. */
  isCalculated: boolean
}

export function RunCalculationDetails({ periodYear, employees, calculationParams, isCalculated }: RunCalculationDetailsProps) {
  const t = useTranslations('salary_run')
  const withBreakdown = employees.filter(e => e.calculation_breakdown)
  if (withBreakdown.length === 0) return null
  // The per-employee steps end in öre-exact avgifter; the AGI declares the
  // run's avgift in whole kronor (Skatteverket's computation, the function
  // the AGI generator files with). When they differ, close the trace with
  // both so the declared amount is explained where the math is read
  // (crm#1149), and with the avdrag between them when there is one.
  const declared = isCalculated ? declaredAvgifterNote(employees, calculationParams) : null
  const wholeKronor = declared && t('calculation_declared_formula', { underlag: formatCurrency(declared.declaredUnderlag) })
  const declaredSteps: Array<{ label: string; formula?: string | null; amount: number }> = !declared
    ? []
    : declared.beforeDeductions === declared.declared
      ? [
          { label: t('calculation_computed_label'), amount: declared.computed },
          { label: t('calculation_declared_label'), formula: wholeKronor, amount: declared.declared },
        ]
      : [
          { label: t('calculation_computed_label'), amount: declared.computed },
          { label: t('calculation_before_deductions_label'), formula: wholeKronor, amount: declared.beforeDeductions },
          ...(declared.rdDeduction > 0 ? [{ label: t('calculation_rd_deduction_label'), amount: -declared.rdDeduction }] : []),
          ...(declared.regionalSupport > 0
            ? [{ label: t('calculation_regional_support_label'), amount: -declared.regionalSupport }]
            : []),
          { label: t('calculation_declared_label'), amount: declared.declared },
        ]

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
                <div className="mt-1 divide-y-hairline pl-6 text-xs">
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
        {declaredSteps.length > 0 && (
          <div>
            <h4 className="text-sm font-medium">{t('calculation_declared_title')}</h4>
            <div className="mt-1 divide-y-hairline text-xs">
              {declaredSteps.map(({ label, formula, amount }) => (
                <div key={label} className="flex justify-between gap-4 py-1">
                  <span className="min-w-0 text-muted-foreground">
                    {label}
                    {formula && (
                      <>
                        : <span className="font-mono">{formula}</span>
                      </>
                    )}
                  </span>
                  <span className="shrink-0 tabular-nums">{formatRunAmount(amount)}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </DetailSection>
  )
}
