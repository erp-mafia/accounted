'use client'

import { useId, useMemo } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { useVatPurposeLabel } from '@/components/settings/use-vat-purpose-label'
import { AttnLine } from '@/components/ui/attn-line'
import { HelpPopover } from '@/components/ui/help-popover'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import {
  registrationDestinations,
  registrationSaleNeedsDestination,
  type RegistrationChoice,
} from '@/lib/invoices/editor/registration-choice'
import {
  buyerOwesLocalVatWhen,
  registrationSalePurposes,
  type RegistrationSalePurpose,
} from '@/lib/invoices/registration-vat-rules'
import { getAllCountryOptions, getCountryName } from '@/lib/vat/country-codes'
import type { VatRegistrationDto } from '@/lib/vat/vat-registrations'

// The Swedish number: an empty option value renders as the placeholder in Radix Select.
const SWEDEN = '__sweden__'

/**
 * Which of the company's VAT numbers the invoice is made under, shown only to
 * a company that holds one in another country. Under such a number the
 * customer's card no longer decides the VAT, so the kind of sale is chosen
 * too, and the country the goods go to when that is why there is no VAT.
 */
export function InvoiceVatRegistrationField({
  registrations,
  swedishVatNumber,
  current,
  destinationId,
  attention,
  note,
  onRegistration,
  onPurpose,
  onDestination,
  labelClassName,
}: {
  registrations: readonly VatRegistrationDto[]
  swedishVatNumber: string | null
  /** Null under the Swedish number. */
  current: { choice: RegistrationChoice; registration: VatRegistrationDto } | null
  /** The destination's DOM id: the next step line puts the focus there. */
  destinationId: string
  /** Why the invoice cannot be saved as it stands, with a way out where there is one. */
  attention: { text: string; action?: { label: string; href?: string; onClick?: () => void } } | null
  /** Something to know about a sale that can be saved. */
  note: string | null
  onRegistration: (registration: VatRegistrationDto | null) => void
  onPurpose: (purpose: RegistrationSalePurpose) => void
  onDestination: (country: string) => void
  labelClassName?: string
}) {
  const t = useTranslations('invoice_editor_form')
  const locale = useLocale() === 'en' ? 'en' : 'sv'
  const purposeLabel = useVatPurposeLabel()
  const id = useId()
  const countries = useMemo(() => getAllCountryOptions(locale), [locale])
  const purpose = current?.choice.purpose
  const buyerOwes = current ? buyerOwesLocalVatWhen(current.registration.country) : null

  return (
    <div className="mt-4 space-y-4">
      <div className="space-y-2">
        <div className="flex items-center gap-1">
          <Label htmlFor={`${id}-registration`} className={labelClassName}>
            {t('vat_registration_label')}
          </Label>
          <HelpPopover className="shrink-0">{t('vat_registration_hint')}</HelpPopover>
        </div>
        <Select
          value={current?.registration.vat_registration_id ?? SWEDEN}
          onValueChange={(value) =>
            onRegistration(registrations.find((row) => row.vat_registration_id === value) ?? null)
          }
        >
          <SelectTrigger id={`${id}-registration`} className="text-[13px] tabular-nums" data-ph-mask="">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={SWEDEN}>
              {[getCountryName('SE', locale), swedishVatNumber].filter(Boolean).join(', ')}
            </SelectItem>
            {registrations.map((row) => (
              <SelectItem key={row.vat_registration_id} value={row.vat_registration_id}>
                {getCountryName(row.country, locale)}, {row.vat_number}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {current && purpose && (
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="min-w-0 space-y-2">
            <div className="flex items-center gap-1">
              <Label htmlFor={`${id}-sale`} className={labelClassName}>
                {t('registration_sale_label')}
              </Label>
              <HelpPopover className="shrink-0">
                {t('registration_sale_hint')}
                {buyerOwes && (
                  <span className="mt-2 block">
                    {t(`registration_buyer_owes_${buyerOwes}`, {
                      country: getCountryName(current.registration.country, locale),
                    })}
                  </span>
                )}
              </HelpPopover>
            </div>
            <Select value={purpose} onValueChange={(value) => onPurpose(value as RegistrationSalePurpose)}>
              <SelectTrigger id={`${id}-sale`} className="text-[13px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {registrationSalePurposes(current.registration.country).map((each) => (
                  <SelectItem key={each} value={each}>
                    {purposeLabel({ purpose: each, rate: null })}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {registrationSaleNeedsDestination(purpose) && (
            <div className="min-w-0 space-y-2">
              <Label htmlFor={destinationId} className={labelClassName}>
                {t('goods_destination_label')}
              </Label>
              <Select value={current.choice.delivery_country ?? ''} onValueChange={onDestination}>
                <SelectTrigger id={destinationId} className="text-[13px]">
                  <SelectValue placeholder={t('goods_destination_placeholder')} />
                </SelectTrigger>
                <SelectContent>
                  {registrationDestinations(purpose, current.registration.country, countries).map((country) => (
                    <SelectItem key={country.code} value={country.code}>
                      {country.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
        </div>
      )}
      {attention ? (
        <AttnLine className="text-muted-foreground" action={attention.action}>
          {attention.text}
        </AttnLine>
      ) : note ? (
        <p className="text-xs leading-5 text-muted-foreground">{note}</p>
      ) : null}
    </div>
  )
}
