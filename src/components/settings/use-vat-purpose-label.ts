'use client'

import { useLocale, useTranslations } from 'next-intl'
import type { VatRegistrationSlot } from '@/lib/vat/vat-registration-rules'

/** What an account is for in a VAT registration abroad, in the reader's language: "Försäljning med 21 % moms". */
export function useVatPurposeLabel(): (use: VatRegistrationSlot) => string {
  const t = useTranslations('vat_registrations')
  const locale = useLocale() === 'en' ? 'en-US' : 'sv-SE'
  return ({ purpose, rate }) =>
    rate === null ? t(`purpose_${purpose}`) : t(`purpose_${purpose}_rate`, { rate: rate.toLocaleString(locale) })
}
