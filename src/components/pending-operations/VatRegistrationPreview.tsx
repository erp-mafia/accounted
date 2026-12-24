'use client'

import { useLocale, useTranslations } from 'next-intl'
import { useVatPurposeLabel } from '@/components/settings/use-vat-purpose-label'
import { getCountryName } from '@/lib/vat/country-codes'
import { registrationRatesText, slotKey } from '@/lib/vat/vat-registration-form'
import type { VatRegistrationDto } from '@/lib/vat/vat-registrations'
import { Fact, FactGroupLabel, FactList } from './preview-parts'

/** previewOf in lib/vat/vat-registrations.ts, as a staged proposal carries it. */
type StagedVatRegistration = Omit<VatRegistrationDto, 'vat_registration_id'> & {
  new_accounts: Array<{ account_number: string }>
  removed_accounts: Array<{ account_number: string; account_name: string }>
}

/**
 * create_vat_registration and update_vat_registration: the registration as it
 * will be, and which account each kind of sale and VAT goes to, with the ones
 * the approval adds to the kontoplan marked, and the default where several
 * serve one use, then the accounts it takes out.
 */
export function VatRegistrationPreview({ data }: { data: Record<string, unknown> }) {
  const t = useTranslations('vat_registrations')
  const locale = useLocale() === 'en' ? 'en' : 'sv'
  const purposeLabel = useVatPurposeLabel()
  const staged = data as unknown as StagedVatRegistration
  const added = new Set(staged.new_accounts.map((account) => account.account_number))
  const accountText = (account: VatRegistrationDto['accounts'][number]) => {
    const text = added.has(account.account_number)
      ? t('new_account', { account: account.account_number })
      : `${account.account_number} ${account.account_name}`
    const shared = staged.accounts.some((other) => other !== account && slotKey(other) === slotKey(account))
    return shared && account.is_default ? t('default_account', { account: text }) : text
  }
  return (
    <FactList>
      <Fact label={t('country')}>{getCountryName(staged.country, locale)}</Fact>
      <Fact label={t('vat_number')}>{staged.vat_number}</Fact>
      <Fact label={t('rates')}>{registrationRatesText(staged.rates, locale)}</Fact>
      <Fact label={t('currency')}>{staged.currency}</Fact>
      {staged.valid_from && <Fact label={t('valid_from')}>{staged.valid_from}</Fact>}
      {staged.valid_to && <Fact label={t('valid_to')}>{staged.valid_to}</Fact>}
      {staged.archived && <Fact label={t('status')}>{t('archived')}</Fact>}
      {staged.accounts.length + staged.removed_accounts.length > 0 && <FactGroupLabel>{t('accounts')}</FactGroupLabel>}
      {staged.accounts.map((account) => (
        <Fact key={account.account_number} label={purposeLabel(account)} nested>
          {accountText(account)}
        </Fact>
      ))}
      {staged.removed_accounts.map((account) => (
        <Fact key={account.account_number} label={t('account_taken_out')} nested>
          {`${account.account_number} ${account.account_name}`}
        </Fact>
      ))}
    </FactList>
  )
}
