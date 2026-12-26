'use client'

import { useTranslations } from 'next-intl'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useVatRegistrations } from '@/lib/reference-data/hooks'
import {
  ACCOUNT_VAT_BOX_CODES,
  basVatBox,
  vatBoxDeviationFromName,
  vatBoxLabel,
  type AccountVatBox,
} from '@/lib/vat/account-vat-box'
import { accountSuitsPurpose } from '@/lib/vat/vat-registration-rules'

interface AccountVatBoxSelectProps {
  value: AccountVatBox | 'bas'
  onValueChange: (value: AccountVatBox | 'bas') => void
  accountNumber: string
  accountName: string
}

/**
 * Momsruta for a 26xx VAT account. 'bas' (stored as null) keeps the mapping
 * by account number; a box code routes the balance there. Renders only for
 * accounts that may carry an override (isVatBoxAccount), so the caller gates
 * on that.
 */
export function AccountVatBoxSelect({
  value,
  onValueChange,
  accountNumber,
  accountName,
}: AccountVatBoxSelectProps) {
  const t = useTranslations('chart_of_accounts')
  const basBox = basVatBox(accountNumber)
  // VAT under a registration in another country goes to no ruta, whatever the name says. Read only for a number that can be one's.
  const { registrations } = useVatRegistrations({ enabled: accountSuitsPurpose(accountNumber, 'output_vat') })
  const registered = registrations.some(({ accounts }) => accounts.some((account) => account.account_number === accountNumber))
  const deviation = value === 'bas' && !registered ? vatBoxDeviationFromName(accountNumber, accountName) : null

  return (
    <div className="space-y-2">
      <Label>{t('vat_box_label')}</Label>
      <Select value={value} onValueChange={(next) => onValueChange(next as AccountVatBox | 'bas')} disabled={registered}>
        <SelectTrigger aria-label={t('vat_box_label')}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="bas">
            {basBox
              ? t('vat_box_bas', { box: basBox, label: vatBoxLabel(basBox) })
              : t('vat_box_bas_unknown')}
          </SelectItem>
          {ACCOUNT_VAT_BOX_CODES.map((box) => (
            <SelectItem key={box} value={box}>
              {t('vat_box_option', { box, label: vatBoxLabel(box) })}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <p className="text-xs text-muted-foreground">
        {registered
          ? t('vat_treatment_foreign_registration_help')
          : deviation
            ? t('vat_box_deviation', { box: deviation, label: vatBoxLabel(deviation) })
            : t('vat_box_help')}
      </p>
    </div>
  )
}
