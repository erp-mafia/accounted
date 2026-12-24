'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { RowFailure } from '@/components/ui/row-failure'
import { DefRow } from '@/components/ui/detail-section'
import { Input } from '@/components/ui/input'
import { saveSettingsInDialog } from '@/components/settings/use-save-settings'
import { useCompanySettings } from '@/components/settings/useSettings'
import { useCompany } from '@/contexts/CompanyContext'
import { isEntityType, usesPersonnummerAsOrgNumber } from '@/lib/company/entity-type'
import type { ErrorLocale } from '@/lib/errors/get-error-message'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'
import {
  AGI_CONTACT_LIMITS,
  agiCompanyFieldColumn,
  type AgiCompanyField,
  type AgiCompanyFieldColumn,
} from '@/lib/salary/agi/missing-company-data'
import type { CompanySettings } from '@/types'

const FIELD_LABEL_KEY = {
  organisationsnummer: 'fix_org_number_label',
  'kontaktperson (namn)': 'fix_contact_name_label',
  telefon: 'fix_contact_phone_label',
  'e-post': 'fix_contact_email_label',
} as const satisfies Record<AgiCompanyField, string>

// The contact fields stop at the length Skatteverket's schema takes.
const FIELD_INPUT: Record<
  AgiCompanyField,
  { type: string; autoComplete: string; inputMode?: 'tel' | 'email' | 'numeric'; maxLength?: number }
> = {
  organisationsnummer: { type: 'text', autoComplete: 'off', inputMode: 'numeric' },
  'kontaktperson (namn)': { type: 'text', autoComplete: 'name', maxLength: AGI_CONTACT_LIMITS.name },
  telefon: { type: 'tel', autoComplete: 'tel', inputMode: 'tel', maxLength: AGI_CONTACT_LIMITS.phone },
  'e-post': { type: 'email', autoComplete: 'email', inputMode: 'email', maxLength: AGI_CONTACT_LIMITS.emailMax },
}

/**
 * The company data a refused AGI step named (AGI_INCOMPLETE_DATA with
 * details.reason company_data_missing), asked for in place: one field per
 * missing value, saved through the settings save every settings page uses
 * (PUT /api/settings; the kontaktperson goes to the tax contact, which the
 * AGI files with), then the step that was refused runs again. Shown to an
 * owner or admin, who alone may write company settings; anyone else reads
 * the refusal above it, which says where the data is filled in.
 */
export function AgiCompanyDataFix({ fields, onSaved }: { fields: AgiCompanyField[]; onSaved: () => void }) {
  const t = useTranslations('salary_agi')
  // The organisationsnummer field says what the settings page says: the
  // number to fill in (the owner's personnummer for a form that files on it)
  // and that a saved valid number is final (lib/company/org-number-rule.ts).
  const tCompany = useTranslations('settings_company')
  const locale = useLocale() as ErrorLocale
  const { role, company } = useCompany()
  const { settings } = useCompanySettings()
  const entityType = settings?.entity_type ?? company?.entity_type
  const isPersonnummerForm = isEntityType(entityType) && usesPersonnummerAsOrgNumber(entityType)
  const [values, setValues] = useState<Partial<Record<AgiCompanyField, string>>>({})
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

  if (fields.length === 0 || (role !== 'owner' && role !== 'admin')) return null

  const complete = fields.every((field) => (values[field] ?? '').trim() !== '')

  async function handleSave() {
    if (saving || !complete) return
    setSaving(true)
    setFailure(null)
    const updates: Partial<Pick<CompanySettings, AgiCompanyFieldColumn>> = {}
    for (const field of fields) updates[agiCompanyFieldColumn(field)] = (values[field] ?? '').trim()
    const failed = await saveSettingsInDialog(updates, locale)
    setSaving(false)
    if (failed) {
      setFailure(failed)
      return
    }
    void invalidateReferenceData('company_settings')
    setValues({})
    onSaved()
  }

  return (
    <form
      className="mt-2"
      onSubmit={(event) => {
        event.preventDefault()
        void handleSave()
      }}
    >
      {fields.map((field) => (
        <DefRow key={field} label={t(FIELD_LABEL_KEY[field])}>
          <Input
            aria-label={t(FIELD_LABEL_KEY[field])}
            className="max-w-xs"
            value={values[field] ?? ''}
            onChange={(event) => setValues((prev) => ({ ...prev, [field]: event.target.value }))}
            type={FIELD_INPUT[field].type}
            autoComplete={FIELD_INPUT[field].autoComplete}
            inputMode={FIELD_INPUT[field].inputMode}
            maxLength={FIELD_INPUT[field].maxLength}
            spellCheck={false}
            placeholder={
              field === 'organisationsnummer'
                ? tCompany(isPersonnummerForm ? 'org_number_placeholder_ef' : 'org_number_placeholder')
                : undefined
            }
          />
          {/* Said before the save, as on the settings page: a saved valid number is final. */}
          {field === 'organisationsnummer' && (
            <p className="mt-1 text-xs text-muted-foreground">
              {tCompany(isPersonnummerForm ? 'org_number_fill_note_ef' : 'org_number_fill_note')}
            </p>
          )}
        </DefRow>
      ))}
      <RowFailure className="mt-1">{failure}</RowFailure>
      <div className="mt-2 flex justify-end">
        <Button type="submit" variant="outline" disabled={!complete} loading={saving}>
          {t('fix_save_retry')}
        </Button>
      </div>
    </form>
  )
}
