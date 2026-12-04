'use client'

import { useTranslations } from 'next-intl'
import { formatCurrency, formatDate } from '@/lib/utils'
import { addDaysIso } from '@/lib/dates/iso'
import type { HelarsmomsDecisions } from '@/types'

/**
 * The VAT page's sentence on a helårsmoms period of a räkenskapsår that
 * Skatteverket decided in shorter periods up to a switch (resolvePeriodDates,
 * VatDeclaration.helarsmomsDecisions): where the period starts and why. A
 * muted line when the period starts after those periods; the attention line
 * (design rule 6: one ochre sentence) when it stays the whole räkenskapsår,
 * naming what is missing or which amounts differ.
 */
export function VatHelarsmomsDecisionsLine({
  decisions,
  periodEnd,
}: {
  decisions: HelarsmomsDecisions
  /** The declaration's period end: the räkenskapsår's last day. */
  periodEnd: string
}) {
  const t = useTranslations('reports')
  const values = {
    start: formatDate(decisions.remainderStart),
    lastEnd: formatDate(addDaysIso(decisions.remainderStart, -1)),
    end: formatDate(periodEnd),
    decided: decisions.yearEndDecidedNet === null ? '' : formatCurrency(decisions.yearEndDecidedNet),
    books: decisions.remainderNet === null ? '' : formatCurrency(decisions.remainderNet),
  }

  if (decisions.applied) {
    return <p className="text-xs text-muted-foreground">{t('vat_year_after_decisions_applied', values)}</p>
  }
  return (
    <p className="attn text-xs">
      {decisions.yearEndDecidedNet === null || decisions.remainderNet === null
        ? t('vat_year_after_decisions_missing', values)
        : t('vat_year_after_decisions_differs', values)}
    </p>
  )
}
