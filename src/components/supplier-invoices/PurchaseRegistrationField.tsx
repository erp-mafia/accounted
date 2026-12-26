'use client'

import type { Ref } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { HelpPopover } from '@/components/ui/help-popover'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import type { PurchaseAbroad } from '@/lib/supplier-invoices/editor-registration'
import {
  registrationPurchaseKinds,
  type PurchaseVatRegistration,
} from '@/lib/supplier-invoices/registration-purchase-rules'
import { getCountryName } from '@/lib/vat/country-codes'
import type { RegistrationPurchase } from '@/lib/bookkeeping/registration-purchases'
import { registrationAccountFor } from '@/lib/vat/vat-registration-rules'

// The Swedish return: an empty option value renders as the placeholder in Radix Select.
const SWEDEN = '__sweden__'

const LABEL_CLASS = 'text-xs font-normal text-muted-foreground'

/**
 * Which country's VAT return the purchase belongs in, shown only to a company
 * that is VAT-registered in another country, and there the kind of purchase:
 * it says who owes the VAT.
 */
export function PurchaseRegistrationField({
  registrations,
  swedishVatNumber,
  abroad,
  gone,
  fromDocument,
  problem,
  onRegistration,
  onPurchase,
  triggerRef,
}: {
  /** The live registrations. */
  registrations: readonly PurchaseVatRegistration[]
  swedishVatNumber: string | null
  /** Null under the Swedish return. */
  abroad: PurchaseAbroad | null
  /** A registration was chosen that is not among the live ones any more: nothing stands as chosen. */
  gone: boolean
  /** The document pointed to the registration, and nobody has chosen yet. */
  fromDocument: boolean
  /** Why the invoice cannot be saved under the registration as it stands. */
  problem: string | null
  onRegistration: (registration: PurchaseVatRegistration | null) => void
  onPurchase: (purchase: RegistrationPurchase) => void
  triggerRef?: Ref<HTMLButtonElement>
}) {
  const t = useTranslations('supplier_invoice_editor')
  const locale = useLocale() === 'en' ? 'en' : 'sv'
  const inputVatAccount = abroad ? registrationAccountFor(abroad.registration.accounts, 'input_vat') : null

  return (
    <div className="mt-4 space-y-2">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div className="min-w-0 space-y-2">
          <div className="flex items-center gap-1">
            <Label htmlFor="si-vat-registration" className={LABEL_CLASS}>
              {t('vat_registration_label')}
            </Label>
            <HelpPopover className="shrink-0">
              {t('vat_registration_hint')}
              <span className="mt-2 block">{t('vat_registration_hint_services')}</span>
            </HelpPopover>
          </div>
          <Select
            value={abroad?.registration.vat_registration_id ?? (gone ? '' : SWEDEN)}
            onValueChange={(value) =>
              onRegistration(registrations.find((row) => row.vat_registration_id === value) ?? null)
            }
          >
            <SelectTrigger ref={triggerRef} id="si-vat-registration" className="h-9 tabular-nums" data-ph-mask="">
              <SelectValue placeholder={t('vat_registration_choose')} />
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
        {abroad && (
          <div className="min-w-0 space-y-2">
            <div className="flex items-center gap-1">
              <Label htmlFor="si-registration-purchase" className={LABEL_CLASS}>
                {t('registration_purchase_label')}
              </Label>
              <HelpPopover className="shrink-0">
                {t('registration_purchase_hint')}
                {abroad.purchase === 'import' && (
                  <span className="mt-2 block">{t('registration_purchase_hint_import')}</span>
                )}
                {inputVatAccount && (
                  <span className="mt-2 block">
                    {t('registration_purchase_hint_customs', { account: inputVatAccount })}
                  </span>
                )}
              </HelpPopover>
            </div>
            <Select value={abroad.purchase} onValueChange={(value) => onPurchase(value as RegistrationPurchase)}>
              <SelectTrigger id="si-registration-purchase" className="h-9">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {registrationPurchaseKinds(abroad.registration.country).map((purchase) => (
                  <SelectItem key={purchase} value={purchase}>
                    {t(`registration_purchase_${purchase}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
      </div>
      {problem ? (
        <p role="alert" className="text-xs text-destructive">
          {problem}
        </p>
      ) : abroad && fromDocument ? (
        <p className="text-xs text-muted-foreground">{t('vat_registration_from_document')}</p>
      ) : null}
    </div>
  )
}
