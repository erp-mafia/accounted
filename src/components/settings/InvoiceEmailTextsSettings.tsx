'use client'

import { useCallback, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Switch } from '@/components/ui/switch'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { useSaveSettings } from '@/components/settings/use-save-settings'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import {
  SettingsGroup,
  SettingsInput,
  SettingsRow,
  SettingsRowEnd,
  SettingsRowNote,
  SettingsSeg,
  SettingsTextarea,
} from '@/components/settings/SettingsRows'
import {
  INVOICE_EMAIL_DEFAULT_TEXTS,
  INVOICE_EMAIL_PLACEHOLDER_KEYS,
} from '@/lib/email/invoice-templates'
import type { CompanySettings, InvoiceEmailTextOverrides, InvoiceEmailTexts } from '@/types'

interface InvoiceEmailTextsSettingsProps {
  settings: CompanySettings
  onUpdate: (updates: Partial<CompanySettings>) => void
}

type Lang = 'sv' | 'en'
type Field = keyof InvoiceEmailTextOverrides

const LANGS: Lang[] = ['sv', 'en']

const FIELD_CONFIG: Array<{ field: Field; labelKey: string; multiline?: boolean }> = [
  { field: 'subject', labelKey: 'subject_label' },
  { field: 'greeting', labelKey: 'greeting_label' },
  { field: 'body', labelKey: 'body_label', multiline: true },
  { field: 'signoff', labelKey: 'signoff_label' },
]

// The editor always shows the EFFECTIVE text (override or standard), never an
// empty field: users see and edit the mail that actually goes out.
type DisplayTexts = Record<Lang, Record<Field, string>>

function buildDisplay(stored: InvoiceEmailTexts | null | undefined): DisplayTexts {
  const result = {} as DisplayTexts
  for (const lang of LANGS) {
    result[lang] = {} as Record<Field, string>
    for (const { field } of FIELD_CONFIG) {
      const value = stored?.[lang]?.[field]
      result[lang][field] =
        typeof value === 'string' && value.trim() !== ''
          ? value
          : INVOICE_EMAIL_DEFAULT_TEXTS[lang][field]
    }
  }
  return result
}

// Cleared fields have no meaning of their own: snap them back to standard.
function normalize(display: DisplayTexts): DisplayTexts {
  const result = {} as DisplayTexts
  for (const lang of LANGS) {
    result[lang] = {} as Record<Field, string>
    for (const { field } of FIELD_CONFIG) {
      const value = display[lang][field]
      result[lang][field] =
        value.trim() === '' ? INVOICE_EMAIL_DEFAULT_TEXTS[lang][field] : value
    }
  }
  return result
}

// Store only changes: a field equal to the standard text is NOT an override,
// so future improvements to the standard wording reach every company that
// hasn't customized. Empty result → null (column reads "all defaults").
function toOverrides(display: DisplayTexts): InvoiceEmailTexts | null {
  const result: InvoiceEmailTexts = {}
  for (const lang of LANGS) {
    const langOverrides: InvoiceEmailTextOverrides = {}
    for (const { field } of FIELD_CONFIG) {
      const value = display[lang][field].trim()
      if (value !== '' && value !== INVOICE_EMAIL_DEFAULT_TEXTS[lang][field]) {
        langOverrides[field] = value
      }
    }
    if (Object.keys(langOverrides).length > 0) result[lang] = langOverrides
  }
  return Object.keys(result).length > 0 ? result : null
}

/** RowFailure key of the texts, which save together when a field is left. */
const TEXTS_ROW = 'texts'

export function InvoiceEmailTextsSettings({ settings, onUpdate }: InvoiceEmailTextsSettingsProps) {
  const t = useTranslations('settings_email_texts')
  const saveSettings = useSaveSettings()
  const { canWrite } = useCanWrite()
  const [lang, setLang] = useState<Lang>('sv')
  const [savingSwitch, setSavingSwitch] = useState(false)
  // A failed save says so where it was made (RowFailure), never in a toast.
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()
  const [texts, setTexts] = useState<DisplayTexts>(() => buildDisplay(settings.invoice_email_texts))
  // Serialized last-persisted overrides: skips no-op PUTs on blur without
  // edits. toOverrides() builds keys in a fixed order, so comparison is stable.
  const lastSavedRef = useRef<string>(
    JSON.stringify(toOverrides(buildDisplay(settings.invoice_email_texts))),
  )

  const setField = (lang: Lang, field: Field, value: string) => {
    setTexts((prev) => ({ ...prev, [lang]: { ...prev[lang], [field]: value } }))
  }

  // Whole-object save: a JSONB column update replaces the stored value, and
  // the inactive language's fields are unmounted (conditional render below),
  // so per-field PATCHes can't work.
  const persist = useCallback(async (display: DisplayTexts) => {
    const overrides = toOverrides(display)
    const serialized = JSON.stringify(overrides)
    if (serialized === lastSavedRef.current) return
    clearRowFailure()
    const saved = await saveSettings(
      { invoice_email_texts: overrides },
      { failedTitle: t('toast_save_failed'), onFailure: (line) => failRow(TEXTS_ROW, line) },
    )
    if (!saved) return
    lastSavedRef.current = serialized
    onUpdate({ invoice_email_texts: overrides })
  }, [onUpdate, saveSettings, t, clearRowFailure, failRow])

  const saveSwitch = async (field: 'invoice_email_simple' | 'invoice_email_show_logo', value: boolean) => {
    clearRowFailure()
    setSavingSwitch(true)
    const saved = await saveSettings(
      { [field]: value },
      { failedTitle: t('toast_save_failed'), onFailure: (line) => failRow(field, line) },
    )
    if (saved) onUpdate({ [field]: value })
    setSavingSwitch(false)
  }

  const handleBlur = () => {
    const normalized = normalize(texts)
    setTexts(normalized)
    void persist(normalized)
  }

  const resetField = (lang: Lang, field: Field) => {
    const next = {
      ...texts,
      [lang]: { ...texts[lang], [field]: INVOICE_EMAIL_DEFAULT_TEXTS[lang][field] },
    }
    setTexts(next)
    void persist(next)
  }

  return (
    <SettingsGroup
      label={t('heading')}
      help={
        <div className="space-y-2">
          <p>{t('description')}</p>
          {/* Legend is rendered from code, not messages/*.json: ICU message
              syntax treats literal braces as interpolation. */}
          <p>
            {t('placeholders_help')}{' '}
            {INVOICE_EMAIL_PLACEHOLDER_KEYS.map((key) => (
              <code key={key} className="mr-1 rounded-sm bg-muted px-1 text-xs">{`{${key}}`}</code>
            ))}
          </p>
          <p>{t('firstname_note')}</p>
        </div>
      }
    >
      <SettingsRow label={t('simple_label')} help={t('simple_help')} htmlFor="invoice-email-simple">
        <SettingsRowEnd>
          <Switch
            id="invoice-email-simple"
            checked={settings.invoice_email_simple ?? false}
            onCheckedChange={(value) => void saveSwitch('invoice_email_simple', value)}
            disabled={!canWrite || savingSwitch}
          />
        </SettingsRowEnd>
        <RowFailure className="basis-full">{failureFor('invoice_email_simple')}</RowFailure>
      </SettingsRow>

      <SettingsRow label={t('logo_label')} help={t('logo_help')} htmlFor="invoice-email-show-logo">
        <SettingsRowEnd>
          <Switch
            id="invoice-email-show-logo"
            checked={settings.invoice_email_show_logo ?? false}
            onCheckedChange={(value) => void saveSwitch('invoice_email_show_logo', value)}
            disabled={!canWrite || savingSwitch}
          />
        </SettingsRowEnd>
        <RowFailure className="basis-full">{failureFor('invoice_email_show_logo')}</RowFailure>
      </SettingsRow>

      <div className="flex flex-wrap items-center gap-3 border-b-hairline px-1 py-3">
        <SettingsSeg
          value={lang}
          onChange={setLang}
          options={[
            { value: 'sv', label: t('tab_sv') },
            { value: 'en', label: t('tab_en') },
          ]}
          aria-label={t('heading')}
        />
        {lang === 'en' && <SettingsRowNote>{t('en_tab_hint')}</SettingsRowNote>}
      </div>

      {FIELD_CONFIG.map(({ field, labelKey, multiline }) => {
        const id = `invoice-email-${field}-${lang}`
        const modified =
          texts[lang][field].trim() !== INVOICE_EMAIL_DEFAULT_TEXTS[lang][field]
        const common = {
          id,
          value: texts[lang][field],
          onBlur: handleBlur,
          disabled: !canWrite,
        }
        return (
          <SettingsRow key={`${lang}-${field}`} label={t(labelKey)} htmlFor={id} align="baseline">
            {multiline ? (
              <SettingsTextarea
                {...common}
                rows={4}
                onChange={(e) => setField(lang, field, e.target.value)}
              />
            ) : (
              <SettingsInput
                {...common}
                onChange={(e) => setField(lang, field, e.target.value)}
              />
            )}
            {modified && canWrite && (
              <SettingsRowEnd>
                <button
                  type="button"
                  onClick={() => resetField(lang, field)}
                  className="text-xs text-muted-foreground transition-colors duration-150 hover:text-foreground"
                >
                  {t('reset_label')}
                </button>
              </SettingsRowEnd>
            )}
          </SettingsRow>
        )
      })}
      {/* The texts save when a field is left: a failure says so under them. */}
      <RowFailure className="px-1 pt-2">{failureFor(TEXTS_ROW)}</RowFailure>
    </SettingsGroup>
  )
}
