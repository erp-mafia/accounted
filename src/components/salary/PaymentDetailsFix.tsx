'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { RowFailure } from '@/components/ui/row-failure'
import { DefRow } from '@/components/ui/detail-section'
import { HelpPopover } from '@/components/ui/help-popover'
import { Input } from '@/components/ui/input'
import { saveSettingsInDialog } from '@/components/settings/use-save-settings'
import { useCompany } from '@/contexts/CompanyContext'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'
import type { BankFileIdField } from '@/lib/payments/initiating-party'
import type { PayingAccountMissing } from '@/lib/payments/paying-account'
import type { PaymentFileFix } from '@/lib/salary/payment/missing-bank-details'
import type { CompanySettings } from '@/types'

type FixField = PayingAccountMissing | BankFileIdField

/** The field's label and help, from the namespace the settings page words it in. */
const FIELD_COPY: Record<FixField, { ns: 'salary_payments' | 'settings_swedbank_file_ids' | 'settings_nordea_signer_id'; label: string; help: string }> = {
  iban: { ns: 'salary_payments', label: 'fix_iban_label', help: 'fix_iban_help' },
  bic: { ns: 'salary_payments', label: 'fix_bic_label', help: 'fix_bic_help' },
  swedbank_signer_id: { ns: 'settings_swedbank_file_ids', label: 'signer_id_label', help: 'signer_id_help' },
  swedbank_corporate_pay_id: { ns: 'settings_swedbank_file_ids', label: 'corporate_pay_id_label', help: 'corporate_pay_id_help' },
  nordea_signer_id: { ns: 'settings_nordea_signer_id', label: 'signer_id_label', help: 'signer_id_help' },
  nordea_agreement_id: { ns: 'settings_nordea_signer_id', label: 'agreement_id_label', help: 'agreement_id_help' },
}

/** The examples the settings fields show. */
const PLACEHOLDER: Partial<Record<FixField, string>> = {
  swedbank_signer_id: '123456789ORI0001',
  swedbank_corporate_pay_id: '123456789CPO0001',
  nordea_signer_id: 'NB10000123456',
  nordea_agreement_id: 'NB123456',
}

/**
 * The bank details a refused payment file lacks, asked for under the
 * refusal: one field per missing value with its help behind the "?", saved
 * where the settings page saves it (the paying account's IBAN or BIC on that
 * cash account, the banks' file ids in company settings), then `onSaved`
 * reads the panel again. Shown to an owner or admin, who alone may change
 * payment details; anyone else follows the refusal's link.
 */
export function PaymentDetailsFix({ fix, onSaved }: { fix: PaymentFileFix; onSaved: () => void }) {
  const t = useTranslations('salary_payments')
  const tSwedbank = useTranslations('settings_swedbank_file_ids')
  const tNordea = useTranslations('settings_nordea_signer_id')
  const locale = useLocale() as ErrorLocale
  const { role } = useCompany()
  const [values, setValues] = useState<Partial<Record<FixField, string>>>({})
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

  if (role !== 'owner' && role !== 'admin') return null

  const fields: FixField[] = fix.fields
  const copy = (field: FixField, key: 'label' | 'help') => {
    const entry = FIELD_COPY[field]
    const translate = entry.ns === 'settings_swedbank_file_ids' ? tSwedbank : entry.ns === 'settings_nordea_signer_id' ? tNordea : t
    return translate(entry[key])
  }
  const value = (field: FixField) => (values[field] ?? '').trim()
  const complete = fields.every((field) => value(field) !== '')

  async function save(): Promise<string | null> {
    if (fix.target === 'cash_account') {
      const body: Partial<Record<PayingAccountMissing, string>> = {}
      for (const field of fix.fields) body[field] = value(field)
      try {
        const res = await fetch(`/api/cash-accounts/${encodeURIComponent(fix.cashAccountId)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
        if (res.ok) return null
        const json = await res.json().catch(() => null)
        return getErrorMessage(json, { locale, context: 'settings', statusCode: res.status })
      } catch (err) {
        return getErrorMessage(err, { locale })
      }
    }
    const updates: Partial<Pick<CompanySettings, BankFileIdField>> = {}
    for (const field of fix.fields) updates[field] = value(field)
    return saveSettingsInDialog(updates, locale)
  }

  async function handleSave() {
    if (saving || !complete) return
    setSaving(true)
    setFailure(null)
    const failed = await save()
    setSaving(false)
    if (failed) {
      setFailure(failed)
      return
    }
    void invalidateReferenceData(fix.target === 'cash_account' ? 'ref:cash-accounts' : 'company_settings')
    setValues({})
    onSaved()
  }

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        void handleSave()
      }}
    >
      {fields.map((field) => (
        <DefRow key={field} label={copy(field, 'label')}>
          <div className="flex items-center gap-2">
            <Input
              aria-label={copy(field, 'label')}
              className="max-w-xs"
              value={values[field] ?? ''}
              onChange={(event) => setValues((prev) => ({ ...prev, [field]: event.target.value }))}
              placeholder={PLACEHOLDER[field]}
              autoComplete="off"
              spellCheck={false}
              maxLength={field === 'iban' ? 42 : 35}
            />
            <HelpPopover>{copy(field, 'help')}</HelpPopover>
          </div>
        </DefRow>
      ))}
      <RowFailure className="mt-1">{failure}</RowFailure>
      <div className="mt-2 flex justify-end">
        <Button type="submit" variant="outline" disabled={!complete} loading={saving}>
          {t('fix_save')}
        </Button>
      </div>
    </form>
  )
}
