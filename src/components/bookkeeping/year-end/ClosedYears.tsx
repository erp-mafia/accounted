'use client'

import { useTranslations } from 'next-intl'
import type { EntityType, FiscalPeriod } from '@/types'
import { DetailSection } from '@/components/ui/detail-section'
import { IntentLink } from '@/components/ui/intent-link'
import { closedFiscalPeriods } from '@/lib/reference-data/fiscal-scope'
import { yearDocumentHref, yearDocumentReports } from '@/lib/reports/year-documents'

/**
 * The company's closed räkenskapsår, newest first, each with its year-end
 * documents (årsredovisning or förenklat årsbokslut, and the income
 * declaration) for the legal form. The Bokslut page lists only years that can
 * still be closed, so without this a closed year was a dead end here and its
 * årsredovisning was reached only through Rapporter. IntentLink: the page
 * renders two links per closed year on every load, and few loads open one.
 */
export function ClosedYears({
  periods,
  entityType,
  className,
}: {
  periods: readonly FiscalPeriod[]
  entityType: EntityType | undefined
  className?: string
}) {
  const t = useTranslations('yearEndClosedYears')
  const tReports = useTranslations('reports')
  const closed = closedFiscalPeriods(periods)
  const documents = yearDocumentReports(entityType)
  if (closed.length === 0 || documents.length === 0) return null

  return (
    <DetailSection kicker={t('title')} className={className}>
      <ul>
        {closed.map((period) => (
          <li
            key={period.id}
            className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 border-b-hairline py-2 text-sm last:border-b-0"
          >
            <div className="min-w-0">
              <span className="font-medium text-strong">{period.name}</span>
              <span className="ml-2 tabular-nums text-muted-foreground">
                {t('dates', { start: period.period_start, end: period.period_end })}
              </span>
            </div>
            <div className="flex flex-wrap gap-x-4 gap-y-1">
              {documents.map((report) => (
                <IntentLink
                  key={report.slug}
                  href={yearDocumentHref(report, period)}
                  className="text-foreground underline decoration-foreground/25 underline-offset-[3px] transition-colors duration-150 hover:decoration-foreground/60"
                >
                  {tReports(report.labelKey)}
                </IntentLink>
              ))}
            </div>
          </li>
        ))}
      </ul>
    </DetailSection>
  )
}
