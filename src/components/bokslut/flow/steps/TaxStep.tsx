'use client'

import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { AttnLine } from '@/components/ui/attn-line'
import { BOLAGSSKATT_RATE, bolagsskattAfterGava, bolagsskattOn } from '@/lib/reports/ink2/corporate-tax'
import { ink2sTaxComputation } from '@/lib/reports/ink2/tax-computation'
import { cn, formatCurrency, formatRowAmount } from '@/lib/utils'
import { useAnnualReportFlow } from '../flow-context'
import { FlowFigures, FlowFooter, FlowSection, FlowStepHead, FlowStepIssues, FlowStepQuestions } from '../parts'

/** The rate as the form prints it ("20,6 %"), from the one definition. */
const RATE = new Intl.NumberFormat('sv-SE', { style: 'percent', maximumFractionDigits: 1 }).format(BOLAGSSKATT_RATE)

/** One line of the computation: its sign, what it is, the INK2S point to find it by, the amount. */
function CalcLine({
  op,
  point,
  amount,
  total,
  children,
}: {
  op: string
  point?: string
  amount: number
  total?: boolean
  children: React.ReactNode
}) {
  return (
    <div
      className={cn(
        'grid grid-cols-[24px_1fr_auto] items-baseline gap-2 border-b-hairline px-3 py-2.5 text-sm',
        total && 'border-t-total font-medium text-strong',
      )}
    >
      <span className="text-center text-muted-foreground">{op}</span>
      <span>
        {children}
        {point ? <span className="ml-1.5 text-xs font-normal text-muted-foreground">{point}</span> : null}
      </span>
      <span className="whitespace-nowrap tabular-nums">{formatRowAmount(amount)}</span>
    </div>
  )
}

/**
 * Steg 4: how the bolagsskatt was worked out, read from the INK2
 * declaration (the same figures the Inkomstdeklaration page files). Nothing
 * to answer here: the tax is set in the bokslut, and the declaration is
 * filed in Lämna in.
 */
export function TaxStep() {
  const t = useTranslations('annualReportFlow')
  const { report, tax, issues, periodId } = useAnnualReportFlow()
  const bokslutHref = `/bookkeeping/year-end?period=${encodeURIComponent(periodId)}`
  // The declaration page picks its year by a date window (ResultStep links it the same way).
  const yearEnd = report.fiscal_period.period_end
  const declarationHref = `/reports/ink2-declaration?from_date=${yearEnd}&to_date=${yearEnd}`

  if (tax.status === 'failed') {
    return (
      <div className="space-y-6">
        <FlowStepHead step="tax" lead={t('tax.lead')} />
        <AttnLine
          action={{ label: t('tax.open_declaration'), href: declarationHref }}
        >
          {tax.message ?? t('tax.failed')}
        </AttnLine>
        {/* Approvable all the same: the report's tax comes from the books, and the step asks again once the declaration can be read. */}
        <FlowFooter step="tax" />
      </div>
    )
  }

  const { lines, surplus, deficit, bookedTax } = ink2sTaxComputation(tax.facts.ink2s)
  const computedTax = bolagsskattOn(surplus)
  // INK2 1.16: the skattereduktion for gåvor comes off the tax.
  const taxAfterGava = bolagsskattAfterGava(surplus, tax.gavaUnderlag)
  const gavaReduction = computedTax - taxAfterGava

  return (
    <div className="space-y-6">
      <FlowStepHead step="tax" lead={t('tax.lead')} />
      <FlowFigures
        figures={[
          { label: t('tax.figure_booked'), amount: formatCurrency(bookedTax), note: t('tax.figure_booked_note') },
          {
            label: deficit > 0 ? t('tax.figure_deficit') : t('tax.figure_taxable'),
            amount: formatCurrency(deficit > 0 ? deficit : surplus),
            note: deficit > 0 ? t('tax.figure_deficit_note') : t('tax.figure_taxable_note'),
          },
          { label: t('tax.figure_computed', { rate: RATE }), amount: formatCurrency(taxAfterGava), note: t(gavaReduction > 0 ? 'tax.figure_computed_gava_note' : 'tax.figure_computed_note') },
        ]}
      />
      <FlowStepIssues issues={issues.tax.deviations} />
      <FlowStepQuestions step="tax" issues={issues.tax.questions} />
      {tax.warnings.map((warning, i) => (
        <AttnLine key={i}>{warning}</AttnLine>
      ))}
      <FlowSection title={t('tax.calculation')}>
        <div data-ph-mask="">
          {lines.map((line) => (
            <CalcLine key={line.key} op={line.sign === '-' ? '−' : line.sign} point={line.point} amount={line.amount}>
              {t(`tax.rows.${line.key}`)}
            </CalcLine>
          ))}
          <CalcLine op="=" point={deficit > 0 ? '4.16' : '4.15'} amount={deficit > 0 ? -deficit : surplus} total>
            {deficit > 0 ? t('tax.rows.deficit') : t('tax.rows.surplus')}
          </CalcLine>
          {deficit === 0 ? (
            <CalcLine op="" amount={computedTax}>
              {t('tax.rows.computed_tax', { rate: RATE })}
            </CalcLine>
          ) : null}
          {gavaReduction > 0 ? (
            <>
              <CalcLine op="−" point="1.16" amount={gavaReduction}>
                {t('tax.rows.gava_reduction')}
              </CalcLine>
              <CalcLine op="=" amount={taxAfterGava} total>
                {t('tax.rows.tax_after_gava')}
              </CalcLine>
            </>
          ) : null}
        </div>
        <div className="text-xs leading-[18px] text-muted-foreground">
          {t('tax.change_in_bokslut')}{' '}
          <Link href={bokslutHref} className="font-medium text-foreground hover:underline">
            {t('tax.open_bokslut')}
          </Link>
        </div>
      </FlowSection>
      <FlowFooter step="tax" note={t('tax.footer_note', { year: report.fiscal_period.name })} />
    </div>
  )
}
