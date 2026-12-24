'use client'

import { useLocale, useTranslations } from 'next-intl'
import type { AgreementTerms } from '@/lib/byra/time/invoicing/compute'
import { formatHours } from '@/lib/byra/time/hours'
import { priceText } from './price-text'

/** What a client pays, in one line: "Per timme, 950 kr", "3 600 kr i månaden, upp till 4 h". */
export function useAgreementWords(): (terms: AgreementTerms | null, firmRate: number | null) => string {
  const t = useTranslations('byra_time_invoicing')
  const locale = useLocale()
  return (terms, firmRate) => {
    if (!terms || terms.model === 'hourly') {
      const rate = terms?.hourly_rate ?? firmRate
      return rate === null ? t('pays_hourly') : t('pays_hourly_rate', { rate: priceText(rate) })
    }
    const price = t(`pays_${terms.billing_interval ?? 'month'}`, { price: priceText(terms.fixed_price ?? 0) })
    return terms.model === 'capped' ? t('pays_capped', { price, hours: formatHours(terms.included_hours ?? 0, locale) }) : price
  }
}
