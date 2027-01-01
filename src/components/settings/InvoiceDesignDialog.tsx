'use client'

import { useEffect, useId, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { ArrowUpTrayIcon } from '@/components/icons'
import { QrModeRadioGroup } from '@/components/settings/PdfPrintSettings'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFailure,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  holdEscapeWhileUnsaved,
  useDialogFailure,
  useEditedSinceOpen,
} from '@/components/ui/dialog'
import { FileDropzone } from '@/components/ui/file-dropzone'
import { HelpPopover } from '@/components/ui/help-popover'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { useToast } from '@/components/ui/use-toast'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import {
  brandingUploadMaxMb,
  DEFAULT_INVOICE_ACCENT_COLOR,
  DEFAULT_INVOICE_PRIMARY_COLOR,
  INVOICE_DESIGN_NAME_MAX_LENGTH,
  INVOICE_FONT_FAMILIES,
  INVOICE_FOOTER_TEXT_MAX_LENGTH,
  INVOICE_HEADER_TEXT_MAX_LENGTH,
  LOGO_UPLOAD_MAX_MB,
  normalizeInvoiceColor,
} from '@/lib/invoices/branding-constants'
import {
  INVOICE_LAYOUTS,
  INVOICE_LOGO_SIZES,
  type CompanySettings,
  type InvoiceDesign,
  type InvoiceFontFamily,
  type InvoiceLayout,
  type InvoiceLogoSize,
} from '@/types'

const LOGO_TYPES = ['image/png', 'image/jpeg', 'image/webp']

const FONT_LABEL_KEYS = {
  Helvetica: 'font_helvetica',
  'Times-Roman': 'font_times',
  Courier: 'font_courier',
  'Source Sans 3': 'font_source_sans',
  'Source Serif 4': 'font_source_serif',
  Custom: 'font_custom',
} as const satisfies Record<InvoiceFontFamily, string>

/**
 * The logo just picked, drawn from the file itself as the receipt screen draws
 * its picture. One the browser cannot draw shows nothing: the server reads the
 * file at the save and says what is wrong with it.
 */
function PickedLogo({ file }: { file: File }) {
  const tLogo = useTranslations('settings_company')
  const canvas = useRef<HTMLCanvasElement>(null)
  const [drawn, setDrawn] = useState(false)
  useEffect(() => {
    let stale = false
    void createImageBitmap(file)
      .then((bitmap) => {
        const target = canvas.current
        const context = target?.getContext('2d')
        if (!stale && target && context) {
          // Twice the 128 x 40 px it is shown in, so it is sharp on a phone.
          const scale = Math.min(1, 256 / bitmap.width, 80 / bitmap.height)
          target.width = Math.max(1, Math.round(bitmap.width * scale))
          target.height = Math.max(1, Math.round(bitmap.height * scale))
          context.drawImage(bitmap, 0, 0, target.width, target.height)
          setDrawn(true)
        }
        bitmap.close()
      })
      .catch(() => {
        if (!stale) setDrawn(false)
      })
    return () => {
      stale = true
    }
  }, [file])
  return <canvas ref={canvas} role="img" aria-label={tLogo('logo_alt')} className={drawn ? 'max-h-10 max-w-32 object-contain' : 'hidden'} />
}

/**
 * One of the company's further invoice looks. A new one starts as a copy of
 * the standard look, so only what differs has to be changed. The logo is sent
 * after the rest: a new design has no id to store it under before that. Mount
 * it per opening.
 */
export function InvoiceDesignDialog({
  design,
  settings,
  onClose,
  onSaved,
}: {
  /** Null adds one. */
  design: InvoiceDesign | null
  settings: CompanySettings
  onClose: () => void
  onSaved: () => void
}) {
  const t = useTranslations('invoice_designs')
  const tPdf = useTranslations('settings_pdf_print')
  const tLogo = useTranslations('settings_company')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const { canWrite, lockedTitle } = useViewerLock()
  const { edited, editProps } = useEditedSinceOpen()
  const ids = useId()

  /** The design as saved: set by a save whose logo then failed, so trying again changes it instead of adding another. */
  const [saved, setSaved] = useState(design)
  const [name, setName] = useState(design?.name ?? '')
  const [showLogo, setShowLogo] = useState(design?.show_logo ?? settings.invoice_show_logo ?? true)
  const [logoSize, setLogoSize] = useState<InvoiceLogoSize>(design?.logo_size ?? settings.invoice_logo_size ?? 'standard')
  const [layout, setLayout] = useState<InvoiceLayout>(design?.layout ?? settings.invoice_layout ?? 'standard')
  const [font, setFont] = useState<InvoiceFontFamily>(design?.font_family ?? settings.invoice_font_family ?? 'Helvetica')
  const [primary, setPrimary] = useState(design?.primary_color ?? settings.invoice_primary_color ?? DEFAULT_INVOICE_PRIMARY_COLOR)
  const [accent, setAccent] = useState(design?.accent_color ?? settings.invoice_accent_color ?? DEFAULT_INVOICE_ACCENT_COLOR)
  const [header, setHeader] = useState((design ? design.header_text : settings.invoice_header_text) ?? '')
  const [footer, setFooter] = useState((design ? design.footer_text : settings.invoice_footer_text) ?? '')
  /** A picked file, 'company' to go back to the company's logo, or null for no change. */
  const [logo, setLogo] = useState<File | 'company' | null>(null)
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useDialogFailure()
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const picked = logo === 'company' ? null : logo
  const savedLogo = logo === 'company' ? null : (saved?.logo_url ?? null)
  const storedLogo = savedLogo ?? settings.logo_url
  const hasLogo = picked !== null || Boolean(storedLogo)
  const primaryColor = normalizeInvoiceColor(primary)
  const accentColor = normalizeInvoiceColor(accent)

  function pickLogo(file: File) {
    if (!LOGO_TYPES.includes(file.type)) {
      setFailure(`${tLogo('logo_disallowed_type_title')}: ${tLogo('logo_disallowed_type_description')}`)
      return
    }
    const maxMb = brandingUploadMaxMb(LOGO_UPLOAD_MAX_MB)
    if (file.size > maxMb * 1024 * 1024) {
      setFailure(tLogo('logo_too_large', { max: maxMb }))
      return
    }
    setFailure(null)
    setLogo(file)
  }

  /** The design the server answers with; throws what to show when it refuses. */
  async function request(url: string, init: RequestInit): Promise<InvoiceDesign> {
    const res = await fetch(url, init)
    const json = await res.json().catch(() => null)
    if (!res.ok) throw new Error(getErrorMessage(json, { statusCode: res.status, locale, fallback: t('save_failed') }))
    return (json as { data: { design: InvoiceDesign } }).data.design
  }

  async function run(steps: () => Promise<void>, done: string) {
    setFailure(null)
    setSaving(true)
    try {
      await steps()
      toast({ title: done })
      // Closed while it saved: the panel can have another dialog open by now.
      if (mounted.current) onClose()
    } catch (error) {
      setFailure(error instanceof Error && !(error instanceof TypeError) ? error.message : t('save_failed'))
    } finally {
      // Also after a refused logo: the rest is saved by then.
      onSaved()
      setSaving(false)
    }
  }

  const json = (method: 'POST' | 'PATCH', body: Record<string, unknown>): RequestInit => ({
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })

  const save = () =>
    run(async () => {
      const current = await request(
        saved ? `/api/invoice-designs/${saved.id}` : '/api/invoice-designs',
        json(saved ? 'PATCH' : 'POST', {
          name: name.trim(),
          show_logo: showLogo,
          logo_size: logoSize,
          layout,
          font_family: font,
          primary_color: primaryColor,
          accent_color: accentColor,
          header_text: header.trim() || null,
          footer_text: footer.trim() || null,
        }),
      )
      setSaved(current)
      if (logo === null) return
      if (logo === 'company') {
        if (current.logo_url) await request(`/api/invoice-designs/${current.id}/logo`, { method: 'DELETE' })
        return
      }
      const form = new FormData()
      form.append('file', logo)
      await request(`/api/invoice-designs/${current.id}/logo`, { method: 'POST', body: form })
    }, t('saved'))

  const archive = (archived: boolean) =>
    run(async () => {
      if (saved) await request(`/api/invoice-designs/${saved.id}`, json('PATCH', { archived }))
    }, archived ? t('archived_done') : t('restored'))

  const colorField = (id: string, label: string, value: string, onChange: (color: string) => void) => {
    const valid = normalizeInvoiceColor(value)
    return (
      <div className="space-y-2">
        <Label htmlFor={`${ids}-${id}`}>{label}</Label>
        <div className="flex items-center gap-2">
          <input
            type="color"
            aria-label={label}
            value={valid ?? DEFAULT_INVOICE_PRIMARY_COLOR}
            onChange={(event) => onChange(event.target.value)}
            className="h-8 w-10 shrink-0 cursor-pointer rounded-lg border-hairline bg-transparent p-0.5 pointer-coarse:h-10"
          />
          <Input
            id={`${ids}-${id}`}
            value={value}
            maxLength={7}
            spellCheck={false}
            autoComplete="off"
            aria-invalid={valid ? undefined : true}
            onChange={(event) => onChange(event.target.value)}
          />
        </div>
        {!valid && <p className="text-xs text-destructive">{tPdf('color_invalid')}</p>}
      </div>
    )
  }

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent size="wide" onEscapeKeyDown={(event) => holdEscapeWhileUnsaved(event, edited() || logo !== null)}>
        <DialogHeader>
          <DialogTitle>{design ? t('edit_title', { name: design.name }) : t('add_title')}</DialogTitle>
        </DialogHeader>
        <div className="space-y-6" {...editProps}>
          <div className="space-y-2">
            <div className="flex items-center gap-1">
              <Label htmlFor={`${ids}-name`}>{t('name')}</Label>
              <HelpPopover className="shrink-0">{t('name_help')}</HelpPopover>
            </div>
            <Input
              id={`${ids}-name`}
              value={name}
              maxLength={INVOICE_DESIGN_NAME_MAX_LENGTH}
              autoComplete="off"
              placeholder={t('name_placeholder')}
              onChange={(event) => setName(event.target.value)}
            />
          </div>

          <div className="space-y-4">
            <div className="flex items-center justify-between gap-4">
              <Label htmlFor={`${ids}-show-logo`}>{tPdf('show_logo_label')}</Label>
              <Switch id={`${ids}-show-logo`} checked={showLogo} onCheckedChange={setShowLogo} />
            </div>
            {showLogo && (
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <div className="flex items-center gap-1">
                    <span className="text-sm">{t('logo')}</span>
                    <HelpPopover className="shrink-0">{t('logo_help')}</HelpPopover>
                  </div>
                  <FileDropzone
                    onFile={pickLogo}
                    accept={LOGO_TYPES.join(',')}
                    disabled={!canWrite || saving}
                    label={hasLogo ? tLogo('logo_change') : tLogo('logo_pick_or_drop')}
                    className="inline-flex min-h-10 items-center gap-2 border p-2 text-sm text-muted-foreground"
                  >
                    {picked ? (
                      <PickedLogo file={picked} />
                    ) : storedLogo ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={storedLogo} alt={tLogo('logo_alt')} className="max-h-10 max-w-32 object-contain" />
                    ) : (
                      <ArrowUpTrayIcon className="h-4 w-4" />
                    )}
                    <span className="px-1">{hasLogo ? tLogo('logo_change') : tLogo('logo_pick_or_drop')}</span>
                  </FileDropzone>
                  {picked || savedLogo ? (
                    settings.logo_url ? (
                      <Button variant="ghost" size="toolbar" onClick={() => setLogo('company')}>
                        {t('logo_use_company')}
                      </Button>
                    ) : null
                  ) : settings.logo_url ? (
                    <p className="text-xs text-muted-foreground">{t('logo_is_company')}</p>
                  ) : null}
                </div>
                <div className="space-y-2">
                  <Label htmlFor={`${ids}-logo-size`}>{tPdf('logo_size_label')}</Label>
                  <Select value={logoSize} onValueChange={(value) => setLogoSize(value as InvoiceLogoSize)}>
                    <SelectTrigger id={`${ids}-logo-size`}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {INVOICE_LOGO_SIZES.map((size) => (
                        <SelectItem key={size} value={size}>
                          {tPdf(`logo_size_${size}`)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
            )}
          </div>

          <div className="space-y-2">
            <span className="text-sm">{tPdf('layout_label')}</span>
            <QrModeRadioGroup<InvoiceLayout>
              value={layout}
              onChange={setLayout}
              options={INVOICE_LAYOUTS.map((value) => ({
                value,
                label: tPdf(`layout_${value}`),
                hint: tPdf(`layout_${value}_hint`),
              }))}
              label={tPdf('layout_label')}
            />
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            {colorField('primary', tPdf('primary_color_label'), primary, setPrimary)}
            {colorField('accent', tPdf('accent_color_label'), accent, setAccent)}
            <div className="space-y-2">
              <Label htmlFor={`${ids}-font`}>{t('font')}</Label>
              <Select value={font} onValueChange={(value) => setFont(value as InvoiceFontFamily)}>
                <SelectTrigger id={`${ids}-font`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {/* The company's uploaded font, when it has one. */}
                  {INVOICE_FONT_FAMILIES.filter(
                    (family) => family !== 'Custom' || settings.invoice_custom_font_path || font === 'Custom',
                  ).map((family) => (
                    <SelectItem key={family} value={family}>
                      {tPdf(FONT_LABEL_KEYS[family])}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor={`${ids}-header`}>{tPdf('header_text_label')}</Label>
              <Input
                id={`${ids}-header`}
                value={header}
                maxLength={INVOICE_HEADER_TEXT_MAX_LENGTH}
                placeholder={tPdf('header_text_placeholder')}
                onChange={(event) => setHeader(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor={`${ids}-footer`}>{tPdf('footer_text_label')}</Label>
              <Input
                id={`${ids}-footer`}
                value={footer}
                maxLength={INVOICE_FOOTER_TEXT_MAX_LENGTH}
                placeholder={tPdf('footer_text_placeholder')}
                onChange={(event) => setFooter(event.target.value)}
              />
            </div>
          </div>
        </div>
        <DialogFooter>
          {failure && <DialogFailure>{failure}</DialogFailure>}
          {design && (
            <Button
              variant="ghost"
              className={failure ? undefined : 'sm:mr-auto'}
              disabled={saving || !canWrite}
              title={lockedTitle}
              onClick={() => void archive(design.archived_at === null)}
            >
              {design.archived_at === null ? t('archive') : t('restore')}
            </Button>
          )}
          <Button variant="ghost" onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button
            onClick={() => void save()}
            loading={saving}
            disabled={!canWrite || !name.trim() || !primaryColor || !accentColor}
            title={lockedTitle}
          >
            {t('save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
