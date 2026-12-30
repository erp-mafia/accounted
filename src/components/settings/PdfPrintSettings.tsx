'use client'

import { useTranslations, useLocale } from 'next-intl'
import { useState, useCallback, useEffect, useRef, type ChangeEvent } from 'react'
import { ArrowUpTrayIcon, SpinnerIcon, TrashIcon } from '@/components/icons'
import { Switch } from '@/components/ui/switch'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { useSaveSettings } from '@/components/settings/use-save-settings'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { HelpPopover } from '@/components/ui/help-popover'
import {
  SettingsGroup,
  SettingsInput,
  SettingsRow,
  SettingsRowEnd,
  SettingsRowNote,
  SettingsSelect,
  SettingsTextarea,
} from '@/components/settings/SettingsRows'
import {
  DEFAULT_INVOICE_ACCENT_COLOR,
  DEFAULT_INVOICE_PRIMARY_COLOR,
  brandingUploadMaxMb,
  INVOICE_FONT_FAMILIES,
  INVOICE_FONT_UPLOAD_MAX_MB,
  INVOICE_FOOTER_TEXT_MAX_LENGTH,
  INVOICE_HEADER_TEXT_MAX_LENGTH,
  normalizeInvoiceColor,
} from '@/lib/invoices/branding-constants'
import { getContrastRatio } from '@/lib/invoices/contrast-check'
import { mayHideSellerOrgNumber } from '@/lib/invoices/seller-org-number'
import { getErrorMessage as getUserErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { cn } from '@/lib/utils'
import {
  INVOICE_LAYOUTS,
  INVOICE_LOGO_SIZES,
  INVOICE_QR_MODES,
  type CompanySettings,
  type InvoiceFontFamily,
  type InvoiceLayout,
  type InvoiceLogoSize,
  type InvoiceQrMode,
} from '@/types'

interface PdfPrintSettingsProps {
  settings: CompanySettings
  onUpdate: (updates: Partial<CompanySettings>) => void
}

type PdfToggleField =
  | 'ore_rounding'
  | 'invoice_show_ocr'
  | 'invoice_ocr_length_digit'
  | 'invoice_show_bankgiro'
  | 'invoice_show_plusgiro'
  | 'invoice_show_swish'
  | 'invoice_show_logo'
  | 'invoice_show_article_number'
  | 'invoice_show_project'
  | 'invoice_show_org_number'

/** RowFailure key of the font row (choice, upload and removal). */
const FONT_ROW = 'invoice_font'

/** Compact switch row for the show/hide grid: small label, "?", Switch. */
function PdfToggleRow({
  id,
  label,
  help,
  checked,
  onCheckedChange,
  failure = null,
}: {
  id: string
  label: string
  help?: React.ReactNode
  checked: boolean
  onCheckedChange: (value: boolean) => void
  /** Why the last save failed, said under the switch (RowFailure). */
  failure?: string | null
}) {
  const { canWrite, lockedTitle } = useViewerLock()
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b-hairline px-1 py-3">
      <span className="flex min-w-0 items-center gap-2">
        <label htmlFor={id} className="truncate text-sm">
          {label}
        </label>
        {help ? <HelpPopover className="shrink-0">{help}</HelpPopover> : null}
      </span>
      <Switch id={id} checked={checked} onCheckedChange={onCheckedChange} disabled={!canWrite} title={lockedTitle} />
      <RowFailure className="basis-full">{failure}</RowFailure>
    </div>
  )
}

/** Text on the invoice is 7 to 14 pt on white: WCAG AA for normal text. */
const INVOICE_TEXT_MIN_CONTRAST = 4.5

/**
 * One invoice colour: the browser's colour picker beside the hex code, either
 * of which saves. The picker fires on every step of a drag, so its save waits
 * until the hand has stopped; the hex field saves on blur or Enter. Saves go
 * one at a time, the newest choice last, so a save still on its way can
 * neither swallow a later choice nor land after it. A colour too pale to read
 * on white is saved, with a note saying so.
 */
function InvoiceColorRow({
  id,
  label,
  help,
  value,
  defaultColor,
  onSave,
  failure = null,
}: {
  id: string
  label: string
  help: string
  value: string
  defaultColor: string
  /** Resolves true once the server holds the colour. */
  onSave: (color: string) => Promise<boolean>
  /** Why the last save failed, said under the row (RowFailure). */
  failure?: string | null
}) {
  const t = useTranslations('settings_pdf_print')
  const [draft, setDraft] = useState(value)
  const pickerTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // The colour the server holds as far as this row knows, the newest choice
  // not yet sent, and whether a save is under way.
  const stored = useRef(value.toLowerCase())
  const wanted = useRef<string | null>(null)
  const saving = useRef(false)

  useEffect(() => () => {
    if (pickerTimer.current) clearTimeout(pickerTimer.current)
  }, [])

  const normalized = normalizeInvoiceColor(draft)
  const shown = normalized ?? value

  function cancelPick() {
    if (pickerTimer.current) clearTimeout(pickerTimer.current)
    pickerTimer.current = null
  }

  async function send() {
    if (saving.current) return
    saving.current = true
    while (wanted.current !== null) {
      const color = wanted.current
      wanted.current = null
      if (color !== stored.current && (await onSave(color))) stored.current = color
    }
    saving.current = false
  }

  function commit(next: string) {
    // The newest choice wins: a picker save still waiting would otherwise
    // land after a typed code or "Återställ" and put the older colour back.
    cancelPick()
    const color = normalizeInvoiceColor(next)
    if (!color) return
    setDraft(color)
    wanted.current = color
    void send()
  }

  function pick(next: string) {
    setDraft(next)
    cancelPick()
    pickerTimer.current = setTimeout(() => commit(next), 400)
  }

  return (
    <SettingsRow label={label} htmlFor={id} help={help}>
      <input
        type="color"
        aria-label={label}
        value={shown.toLowerCase()}
        onChange={(event) => pick(event.target.value)}
        className="h-8 w-10 shrink-0 cursor-pointer rounded-lg border-hairline bg-transparent p-0.5 disabled:cursor-not-allowed pointer-coarse:h-10"
      />
      <SettingsInput
        id={id}
        value={draft}
        maxLength={7}
        spellCheck={false}
        autoComplete="off"
        aria-invalid={normalized ? undefined : true}
        onChange={(event) => {
          // Typing over a picked colour: the picker's waiting save is dropped.
          cancelPick()
          setDraft(event.target.value)
        }}
        onBlur={() => commit(draft)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') commit(draft)
        }}
      />
      {shown.toLowerCase() !== defaultColor && (
        <SettingsRowEnd>
          <button
            type="button"
            onClick={() => commit(defaultColor)}
            className="text-xs text-muted-foreground transition-colors duration-150 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
          >
            {t('color_reset')}
          </button>
        </SettingsRowEnd>
      )}
      {!normalized ? (
        <SettingsRowNote className="basis-full">{t('color_invalid')}</SettingsRowNote>
      ) : getContrastRatio(normalized, '#ffffff') < INVOICE_TEXT_MIN_CONTRAST ? (
        <SettingsRowNote className="basis-full">{t('color_low_contrast')}</SettingsRowNote>
      ) : null}
      <RowFailure className="basis-full">{failure}</RowFailure>
    </SettingsRow>
  )
}

/**
 * The one QR code invoices print (lib/invoices/payment-qr.ts): a radio list
 * with a short hint under each choice. It fills the control column like the
 * other settings controls. Also the invoice editor's "Betalning och
 * utseende" panel, where the per-invoice list adds "as all invoices", and
 * the layout choice below.
 */
export function QrModeRadioGroup<T extends string = InvoiceQrMode>({
  value,
  onChange,
  options,
  label,
  disabled,
}: {
  value: T
  onChange: (mode: T) => void
  options: Array<{ value: T; label: string; hint: string }>
  label: string
  disabled?: boolean
}) {
  return (
    <div role="radiogroup" aria-label={label} className="flex w-full flex-col gap-1">
      {options.map((option) => {
        const checked = option.value === value
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={checked}
            disabled={disabled}
            onClick={() => onChange(option.value)}
            data-ph-unmask=""
            className="flex w-full items-start gap-3 rounded-lg px-2 py-2 text-left transition-colors duration-150 hover:bg-secondary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60"
          >
            <span
              aria-hidden
              className={cn(
                'mt-1 flex h-3 w-3 shrink-0 items-center justify-center rounded-full border transition-colors duration-150',
                checked ? 'border-foreground' : 'border-muted-foreground',
              )}
            >
              {checked && <span className="h-1 w-1 rounded-full bg-foreground" />}
            </span>
            <span className="min-w-0">
              <span className="block text-[13px] text-foreground">{option.label}</span>
              <span className="block text-xs text-muted-foreground">{option.hint}</span>
            </span>
          </button>
        )
      })}
    </div>
  )
}

export function PdfPrintSettings({ settings, onUpdate }: PdfPrintSettingsProps) {
  const t = useTranslations('settings_pdf_print')
  const errorLocale = useLocale() as ErrorLocale
  const saveSettings = useSaveSettings()
  const [lateFeeText, setLateFeeText] = useState(settings.invoice_late_fee_text || '')
  const [creditTermsText, setCreditTermsText] = useState(settings.invoice_credit_terms_text || '')
  const [lateFeeTextEn, setLateFeeTextEn] = useState(settings.invoice_late_fee_text_en || '')
  const [creditTermsTextEn, setCreditTermsTextEn] = useState(settings.invoice_credit_terms_text_en || '')
  const [headerText, setHeaderText] = useState(settings.invoice_header_text || '')
  const [footerText, setFooterText] = useState(settings.invoice_footer_text || '')
  const [isSavingFont, setIsSavingFont] = useState(false)
  const [isUploadingFont, setIsUploadingFont] = useState(false)
  const [isDeletingFont, setIsDeletingFont] = useState(false)
  const fontInputRef = useRef<HTMLInputElement>(null)

  // Every save shows the server's reason on a refusal (useSaveSettings);
  // these used to show a bare "could not save", and the font save rendered
  // the error envelope as "[object Object]".
  // A failed save says so under the row it was made in (RowFailure), never in a toast.
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()
  const failedTitle = t('toast_save_failed')
  const saveToggle = useCallback(async (field: string, value: boolean) => {
    clearRowFailure()
    const update = { [field]: value } as Partial<CompanySettings>
    if (await saveSettings(update, { failedTitle, onFailure: (line) => failRow(field, line) })) onUpdate(update)
  }, [onUpdate, saveSettings, failedTitle, clearRowFailure, failRow])

  const saveQrMode = useCallback(async (mode: InvoiceQrMode) => {
    clearRowFailure()
    if (await saveSettings({ invoice_qr_mode: mode }, { failedTitle, onFailure: (line) => failRow('invoice_qr_mode', line) })) {
      onUpdate({ invoice_qr_mode: mode })
    }
  }, [onUpdate, saveSettings, failedTitle, clearRowFailure, failRow])

  const saveLayout = useCallback(async (layout: InvoiceLayout) => {
    clearRowFailure()
    if (await saveSettings({ invoice_layout: layout }, { failedTitle, onFailure: (line) => failRow('invoice_layout', line) })) {
      onUpdate({ invoice_layout: layout })
    }
  }, [onUpdate, saveSettings, failedTitle, clearRowFailure, failRow])

  const saveLogoSize = useCallback(async (size: InvoiceLogoSize) => {
    clearRowFailure()
    if (await saveSettings({ invoice_logo_size: size }, { failedTitle, onFailure: (line) => failRow('invoice_logo_size', line) })) {
      onUpdate({ invoice_logo_size: size })
    }
  }, [onUpdate, saveSettings, failedTitle, clearRowFailure, failRow])

  const saveText = useCallback(async (field: string, value: string) => {
    clearRowFailure()
    const update = { [field]: value || null } as Partial<CompanySettings>
    if (await saveSettings(update, { failedTitle, onFailure: (line) => failRow(field, line) })) onUpdate(update)
  }, [onUpdate, saveSettings, failedTitle, clearRowFailure, failRow])

  // The English fine print saves only a change, so tabbing through an
  // empty field writes nothing (crm#1735).
  const saveEnglishText = useCallback(
    (field: 'invoice_late_fee_text_en' | 'invoice_credit_terms_text_en', value: string) => {
      if (value !== (settings[field] ?? '')) void saveText(field, value)
    },
    [settings, saveText],
  )

  // The header and footer line save only a change, like the English texts.
  const saveBrandingText = useCallback(
    (field: 'invoice_header_text' | 'invoice_footer_text', value: string) => {
      if (value !== (settings[field] ?? '')) void saveText(field, value)
    },
    [settings, saveText],
  )

  const saveColor = useCallback(
    async (field: 'invoice_primary_color' | 'invoice_accent_color', color: string) => {
      clearRowFailure()
      const update = { [field]: color } as Partial<CompanySettings>
      if (!(await saveSettings(update, { failedTitle, onFailure: (line) => failRow(field, line) }))) return false
      onUpdate(update)
      return true
    },
    [onUpdate, saveSettings, failedTitle, clearRowFailure, failRow],
  )

  const saveFont = useCallback(async (fontFamily: InvoiceFontFamily) => {
    clearRowFailure()
    setIsSavingFont(true)
    if (await saveSettings({ invoice_font_family: fontFamily }, { failedTitle, onFailure: (line) => failRow(FONT_ROW, line) })) {
      onUpdate({ invoice_font_family: fontFamily })
    }
    setIsSavingFont(false)
  }, [onUpdate, saveSettings, failedTitle, clearRowFailure, failRow])

  const fontMaxMb = brandingUploadMaxMb(INVOICE_FONT_UPLOAD_MAX_MB)

  async function uploadFont(file: File) {
    clearRowFailure()
    if (file.size > fontMaxMb * 1024 * 1024) {
      failRow(FONT_ROW, t('font_too_large', { max: fontMaxMb }))
      if (fontInputRef.current) fontInputRef.current.value = ''
      return
    }
    setIsUploadingFont(true)
    try {
      const formData = new FormData()
      formData.append('file', file)
      const response = await fetch('/api/settings/invoice-font', {
        method: 'POST',
        body: formData,
      })
      const result = await response.json()
      if (!response.ok) throw new Error(getUserErrorMessage(result, { locale: errorLocale, fallback: t('font_upload_failed') }))
      onUpdate(result.data as Partial<CompanySettings>)
    } catch (error) {
      failRow(FONT_ROW, error instanceof Error ? `${t('font_upload_failed')}: ${getUserErrorMessage(error)}` : t('font_upload_failed'))
    } finally {
      setIsUploadingFont(false)
      if (fontInputRef.current) fontInputRef.current.value = ''
    }
  }

  async function deleteFont() {
    clearRowFailure()
    setIsDeletingFont(true)
    try {
      const response = await fetch('/api/settings/invoice-font', { method: 'DELETE' })
      const result = await response.json()
      if (!response.ok) throw new Error(getUserErrorMessage(result, { locale: errorLocale, fallback: t('font_delete_failed') }))
      onUpdate(result.data as Partial<CompanySettings>)
    } catch (error) {
      failRow(FONT_ROW, error instanceof Error ? `${t('font_delete_failed')}: ${getUserErrorMessage(error)}` : t('font_delete_failed'))
    } finally {
      setIsDeletingFont(false)
    }
  }

  function handleFontChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    if (file) void uploadFont(file)
  }

  const fontLabels: Record<InvoiceFontFamily, string> = {
    Helvetica: t('font_helvetica'),
    'Times-Roman': t('font_times'),
    Courier: t('font_courier'),
    'Source Sans 3': t('font_source_sans'),
    'Source Serif 4': t('font_source_serif'),
    Custom: t('font_custom'),
  }

  const toggleRows: Array<{ field: PdfToggleField; label: string; help: string; defaultOn: boolean }> = [
    { field: 'ore_rounding', label: t('ore_rounding_label'), help: t('ore_rounding_help'), defaultOn: true },
    { field: 'invoice_show_ocr', label: t('show_ocr_label'), help: t('show_ocr_help'), defaultOn: true },
    { field: 'invoice_ocr_length_digit', label: t('ocr_length_digit_label'), help: t('ocr_length_digit_help'), defaultOn: false },
    { field: 'invoice_show_bankgiro', label: t('show_bankgiro_label'), help: t('show_bankgiro_help'), defaultOn: true },
    { field: 'invoice_show_plusgiro', label: t('show_plusgiro_label'), help: t('show_plusgiro_help'), defaultOn: true },
    { field: 'invoice_show_swish', label: t('show_swish_label'), help: t('show_swish_help'), defaultOn: false },
    { field: 'invoice_show_logo', label: t('show_logo_label'), help: t('show_logo_help'), defaultOn: true },
    {
      field: 'invoice_show_article_number',
      label: t('show_article_number_label'),
      help: t('show_article_number_help'),
      defaultOn: false,
    },
    // An invoice carries a project only with dimensions on; a switch already
    // on stays reachable so it can be turned off.
    ...(settings.dimensions_enabled === true || settings.invoice_show_project === true
      ? [{ field: 'invoice_show_project' as const, label: t('show_project_label'), help: t('show_project_help'), defaultOn: false }]
      : []),
    // Only a company that may leave the number off gets the switch
    // (lib/invoices/seller-org-number.ts).
    ...(mayHideSellerOrgNumber(settings)
      ? [{ field: 'invoice_show_org_number' as const, label: t('show_org_number_label'), help: t('show_org_number_help'), defaultOn: true }]
      : []),
    // No company-name switch or placement: the fixed layout always prints the
    // legal name in Från and the footer (and in the logo slot without a
    // logo). The columns stay for API compatibility (DECISIONS 2026-10-02).
  ]

  const qrModeOptions = INVOICE_QR_MODES.map((mode) => ({
    value: mode,
    label: t(`qr_mode_${mode}`),
    hint: t(`qr_mode_${mode}_hint`),
  }))

  // The PDF's layout (lib/invoices/pdf/styles.ts, INVOICE_LAYOUT_SPECS): the
  // page's Förhandsgranska shows the saved choice.
  const layoutOptions = INVOICE_LAYOUTS.map((layout) => ({
    value: layout,
    label: t(`layout_${layout}`),
    hint: t(`layout_${layout}_hint`),
  }))

  return (
    <SettingsGroup label={t('heading')}>
      <SettingsRow label={t('layout_label')} help={t('layout_help')} align="baseline">
        <QrModeRadioGroup<InvoiceLayout>
          value={settings.invoice_layout ?? 'standard'}
          onChange={(layout) => void saveLayout(layout)}
          options={layoutOptions}
          label={t('layout_label')}
        />
        <RowFailure className="basis-full">{failureFor('invoice_layout')}</RowFailure>
      </SettingsRow>

      <SettingsRow
        label={t('font_label')}
        htmlFor="invoice_font_family"
        help={
          <div className="space-y-2">
            <p>{t('font_help')}</p>
            <p>{t('font_file_help', { max: fontMaxMb })}</p>
          </div>
        }
      >
        <SettingsSelect
          id="invoice_font_family"
          value={settings.invoice_font_family ?? 'Helvetica'}
          onChange={(event) => {
            if (event.target.value) void saveFont(event.target.value as InvoiceFontFamily)
          }}
          disabled={isSavingFont || isUploadingFont || isDeletingFont}
        >
          {INVOICE_FONT_FAMILIES
            .filter((family) => family !== 'Custom' || settings.invoice_custom_font_path)
            .map((family) => (
              <option key={family} value={family}>
                {fontLabels[family]}
              </option>
            ))}
        </SettingsSelect>
        {settings.invoice_custom_font_name && (
          <SettingsRowNote>
            {t('font_uploaded_name', { name: settings.invoice_custom_font_name })}
          </SettingsRowNote>
        )}
        <SettingsRowEnd>
          <button
            type="button"
            onClick={() => fontInputRef.current?.click()}
            disabled={isUploadingFont || isDeletingFont}
            className="inline-flex items-center gap-2 text-xs text-muted-foreground transition-colors duration-150 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
          >
            {isUploadingFont ? (
              <SpinnerIcon className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <ArrowUpTrayIcon className="h-3.5 w-3.5" />
            )}
            {settings.invoice_custom_font_path ? t('font_replace') : t('font_upload')}
          </button>
          {settings.invoice_custom_font_path && (
            <button
              type="button"
              onClick={() => void deleteFont()}
              disabled={isUploadingFont || isDeletingFont}
              className="inline-flex items-center gap-2 text-xs text-muted-foreground transition-colors duration-150 hover:text-destructive disabled:cursor-not-allowed disabled:opacity-60"
            >
              {isDeletingFont ? (
                <SpinnerIcon className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <TrashIcon className="h-3.5 w-3.5" />
              )}
              {t('font_remove')}
            </button>
          )}
        </SettingsRowEnd>
        <input
          ref={fontInputRef}
          type="file"
          accept=".ttf,.woff,font/ttf,font/woff"
          className="hidden"
          onChange={handleFontChange}
        />
        <RowFailure className="basis-full">{failureFor(FONT_ROW)}</RowFailure>
      </SettingsRow>

      <InvoiceColorRow
        id="invoice_primary_color"
        label={t('primary_color_label')}
        help={t('primary_color_help')}
        value={settings.invoice_primary_color ?? DEFAULT_INVOICE_PRIMARY_COLOR}
        defaultColor={DEFAULT_INVOICE_PRIMARY_COLOR}
        onSave={(color) => saveColor('invoice_primary_color', color)}
        failure={failureFor('invoice_primary_color')}
      />
      <InvoiceColorRow
        id="invoice_accent_color"
        label={t('accent_color_label')}
        help={t('accent_color_help')}
        value={settings.invoice_accent_color ?? DEFAULT_INVOICE_ACCENT_COLOR}
        defaultColor={DEFAULT_INVOICE_ACCENT_COLOR}
        onSave={(color) => saveColor('invoice_accent_color', color)}
        failure={failureFor('invoice_accent_color')}
      />

      <SettingsRow label={t('header_text_label')} htmlFor="invoice_header_text" help={t('header_text_help')}>
        <SettingsInput
          id="invoice_header_text"
          maxLength={INVOICE_HEADER_TEXT_MAX_LENGTH}
          placeholder={t('header_text_placeholder')}
          value={headerText}
          onChange={(e) => setHeaderText(e.target.value)}
          onBlur={() => saveBrandingText('invoice_header_text', headerText)}
        />
        <RowFailure className="basis-full">{failureFor('invoice_header_text')}</RowFailure>
      </SettingsRow>
      <SettingsRow label={t('footer_text_label')} htmlFor="invoice_footer_text" help={t('footer_text_help')}>
        <SettingsInput
          id="invoice_footer_text"
          maxLength={INVOICE_FOOTER_TEXT_MAX_LENGTH}
          placeholder={t('footer_text_placeholder')}
          value={footerText}
          onChange={(e) => setFooterText(e.target.value)}
          onBlur={() => saveBrandingText('invoice_footer_text', footerText)}
        />
        <RowFailure className="basis-full">{failureFor('invoice_footer_text')}</RowFailure>
      </SettingsRow>

      {/* Show/hide switches: compact two-column grid of small switch rows. */}
      <div className="grid gap-x-8 md:grid-cols-2">
        {toggleRows.map(({ field, label, help, defaultOn }) => (
          <PdfToggleRow
            key={field}
            id={`pdf-toggle-${field}`}
            label={label}
            help={help}
            checked={settings[field] ?? defaultOn}
            onCheckedChange={(v) => void saveToggle(field, v)}
            failure={failureFor(field)}
          />
        ))}
      </div>

      {/* Only while a logo prints: without one the size does nothing. */}
      {settings.logo_url && (settings.invoice_show_logo ?? true) ? (
        <SettingsRow label={t('logo_size_label')} htmlFor="invoice_logo_size" help={t('logo_size_help')}>
          <SettingsSelect
            id="invoice_logo_size"
            value={settings.invoice_logo_size ?? 'standard'}
            onChange={(event) => void saveLogoSize(event.target.value as InvoiceLogoSize)}
          >
            {INVOICE_LOGO_SIZES.map((size) => (
              <option key={size} value={size}>
                {t(`logo_size_${size}`)}
              </option>
            ))}
          </SettingsSelect>
          <RowFailure className="basis-full">{failureFor('invoice_logo_size')}</RowFailure>
        </SettingsRow>
      ) : null}

      <SettingsRow label={t('qr_mode_label')} help={t('qr_mode_help')} align="baseline">
        <QrModeRadioGroup
          value={settings.invoice_qr_mode ?? 'auto'}
          onChange={(mode) => void saveQrMode(mode)}
          options={qrModeOptions}
          label={t('qr_mode_label')}
        />
        <RowFailure className="basis-full">{failureFor('invoice_qr_mode')}</RowFailure>
      </SettingsRow>

      <SettingsRow label={t('late_fee_label')} htmlFor="invoice_late_fee_text" align="baseline">
        <SettingsTextarea
          id="invoice_late_fee_text"
          rows={2}
          placeholder={t('late_fee_placeholder')}
          value={lateFeeText}
          onChange={(e) => setLateFeeText(e.target.value)}
          onBlur={() => saveText('invoice_late_fee_text', lateFeeText)}
        />
        <RowFailure className="basis-full">{failureFor('invoice_late_fee_text')}</RowFailure>
      </SettingsRow>
      <SettingsRow
        label={t('late_fee_en_label')}
        htmlFor="invoice_late_fee_text_en"
        help={t('fine_print_en_help')}
        align="baseline"
      >
        <SettingsTextarea
          id="invoice_late_fee_text_en"
          rows={2}
          placeholder={t('fine_print_en_placeholder')}
          value={lateFeeTextEn}
          onChange={(e) => setLateFeeTextEn(e.target.value)}
          onBlur={() => saveEnglishText('invoice_late_fee_text_en', lateFeeTextEn)}
        />
        <RowFailure className="basis-full">{failureFor('invoice_late_fee_text_en')}</RowFailure>
      </SettingsRow>
      <SettingsRow
        label={t('credit_terms_label')}
        htmlFor="invoice_credit_terms_text"
        align="baseline"
      >
        <SettingsTextarea
          id="invoice_credit_terms_text"
          rows={2}
          placeholder={t('credit_terms_placeholder')}
          value={creditTermsText}
          onChange={(e) => setCreditTermsText(e.target.value)}
          onBlur={() => saveText('invoice_credit_terms_text', creditTermsText)}
        />
        <RowFailure className="basis-full">{failureFor('invoice_credit_terms_text')}</RowFailure>
      </SettingsRow>
      <SettingsRow
        label={t('credit_terms_en_label')}
        htmlFor="invoice_credit_terms_text_en"
        help={t('fine_print_en_help')}
        align="baseline"
      >
        <SettingsTextarea
          id="invoice_credit_terms_text_en"
          rows={2}
          placeholder={t('fine_print_en_placeholder')}
          value={creditTermsTextEn}
          onChange={(e) => setCreditTermsTextEn(e.target.value)}
          onBlur={() => saveEnglishText('invoice_credit_terms_text_en', creditTermsTextEn)}
        />
        <RowFailure className="basis-full">{failureFor('invoice_credit_terms_text_en')}</RowFailure>
      </SettingsRow>
    </SettingsGroup>
  )
}
