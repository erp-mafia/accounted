'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { DefRow, DetailSection } from '@/components/ui/detail-section'
import { HelpPopover } from '@/components/ui/help-popover'
import { formatKronor } from '@/lib/utils'
import { deadlineDateLabel } from './DeadlineRow'
import type { FyllnadsinbetalningEstimate } from '@/lib/tax/fyllnadsinbetalning-estimate'

/**
 * The fyllnadsinbetalning estimate (GitHub #3652) above the deadline list,
 * for a company that has the fyllnadsinbetalning reminders on: the slutlig
 * skatt the books give the räkenskapsår that has ended against its debiterad
 * F-skatt, and what to pay in by each of the two days. Shows nothing when
 * there is nothing to estimate or the estimate cannot be read.
 */
export function FyllnadsinbetalningEstimateCard() {
  const t = useTranslations('deadlines')
  const [estimate, setEstimate] = useState<FyllnadsinbetalningEstimate | null>(null)

  useEffect(() => {
    let cancelled = false
    fetch('/api/tax-deadlines/fyllnadsinbetalning')
      .then((response) => (response.ok ? response.json() : null))
      .then((body: { data?: FyllnadsinbetalningEstimate | null } | null) => {
        if (!cancelled) setEstimate(body?.data ?? null)
      })
      .catch(() => {
        if (!cancelled) setEstimate(null)
      })
    return () => {
      cancelled = true
    }
  }, [])

  if (!estimate) return null
  const { debited, remaining, over30k, rest } = estimate

  return (
    <DetailSection
      kicker={t('fyll_title', { year: estimate.fiscalYear.name })}
      help={
        <HelpPopover>
          <p>{t('fyll_help')}</p>
        </HelpPopover>
      }
    >
      <DefRow label={t('fyll_tax')}>
        {formatKronor(estimate.estimatedTax)}
        <span className="text-muted-foreground">
          {' · '}
          {t('fyll_tax_parts', { bolagsskatt: formatKronor(estimate.bolagsskatt) })}
          {estimate.sarskildLoneskatt
            ? `, ${t('fyll_tax_slp', { slp: formatKronor(estimate.sarskildLoneskatt) })}`
            : ''}
          {estimate.sarskildLoneskatt === null ? `, ${t('fyll_tax_slp_negative')}` : ''}
        </span>
      </DefRow>
      <DefRow label={t('fyll_debited')}>
        {debited ? (
          <>
            {formatKronor(debited.amount)}
            <span className="text-muted-foreground">
              {' · '}
              {debited.source === 'skattekonto' ? t('fyll_debited_skattekonto') : t('fyll_debited_stated')}
            </span>
          </>
        ) : (
          <span className="text-muted-foreground">{t('fyll_debited_unknown')}</span>
        )}
      </DefRow>
      {remaining !== null && (
        <DefRow label={t('fyll_pay')}>
          {remaining <= 0 ? (
            t('fyll_pay_none')
          ) : (
            <>
              {over30k.amount > 0 &&
                t('fyll_pay_by', { amount: formatKronor(over30k.amount), date: deadlineDateLabel(over30k.dueDate) })}
              {over30k.amount > 0 ? ' · ' : ''}
              {t('fyll_pay_by', { amount: formatKronor(rest.amount), date: deadlineDateLabel(rest.dueDate) })}
            </>
          )}
        </DefRow>
      )}
      {estimate.preliminary && (
        <p className="mt-2 text-xs text-muted-foreground">{t('fyll_preliminary')}</p>
      )}
    </DetailSection>
  )
}
