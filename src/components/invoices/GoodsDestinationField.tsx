'use client'

import { useMemo } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { HelpPopover } from '@/components/ui/help-popover'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import type { CarriedInvoiceVat } from '@/lib/invoices/copy-invoice'
import { getAllCountryOptions } from '@/lib/vat/country-codes'

// The answer "the customer's card decides the VAT": an empty option value
// renders as the placeholder in Radix Select.
const CUSTOMER_VAT = '__customer_vat__'

/**
 * Where goods sold abroad go, asked when the customer changes
 * (carriedInvoiceVat): on a copied invoice and on a kundorder.
 */
export function GoodsDestinationField({
  id,
  carried,
  onAnswer,
  disabled,
  labelClassName,
}: {
  id: string
  carried: CarriedInvoiceVat
  /** The country, or null when the customer's card decides. */
  onAnswer: (deliveryCountry: string | null) => void
  disabled: boolean
  labelClassName?: string
}) {
  const t = useTranslations('invoice_editor_form')
  const locale = useLocale()
  const options = useMemo(() => getAllCountryOptions(locale === 'en' ? 'en' : 'sv'), [locale])
  return (
    <>
      <div className="flex items-center gap-1">
        <Label htmlFor={id} className={labelClassName}>
          {t('goods_destination_label')}
        </Label>
        <HelpPopover className="shrink-0">{t('goods_destination_hint')}</HelpPopover>
      </div>
      <Select
        value={
          carried.kind === 'stated'
            ? carried.pair.delivery_country ?? ''
            : carried.kind === 'customer'
              ? CUSTOMER_VAT
              : ''
        }
        onValueChange={(value) => {
          // The select clears itself while its options change; only a pick is an answer.
          if (value) onAnswer(value === CUSTOMER_VAT ? null : value)
        }}
        disabled={disabled}
      >
        <SelectTrigger id={id} className="text-[13px]">
          <SelectValue placeholder={t('goods_destination_placeholder')} />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={CUSTOMER_VAT}>{t('goods_destination_customer_vat')}</SelectItem>
          {options.map((option) => (
            <SelectItem key={option.code} value={option.code}>
              {option.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </>
  )
}
