'use client'

import { useTranslations, useLocale } from 'next-intl'
import { useState, useMemo } from 'react'
import type { BookingTemplateAmountMode, EntityType } from '@/types'
import { Button } from '@/components/ui/button'
import { RowFailure } from '@/components/ui/row-failure'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Switch } from '@/components/ui/switch'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useToast } from '@/components/ui/use-toast'
import { PlusIcon, TrashIcon } from '@/components/icons'
import {
  convertLibraryToBookingTemplate,
  applyTemplate,
  DEFAULT_TEMPLATE_VAT_RATE,
  getTemplateScope,
  linesWithoutDimensions,
  templateLinesToSave,
  templateLineVatRate,
  templateShareLines,
  withTemplateLineAccount,
} from '@/lib/bookkeeping/template-library'
import { deriveLibraryCategory } from '@/lib/bookkeeping/template-groups'
import { InfoTooltip } from '@/components/ui/info-tooltip'
import { VoucherLinesTable } from '@/components/bookkeeping/VoucherLinesTable'
import LineDimensionFields from '@/components/dimensions/LineDimensionFields'
import { voucherLineViews } from '@/lib/bookkeeping/voucher-line-view'
import type { BookingTemplateLibrary, BookingTemplateLibraryLine } from '@/types'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { useAccounts, useCompanySettings } from '@/lib/reference-data/hooks'

export type TemplateFormMode = 'create' | 'edit' | 'duplicate'

/**
 * Shared editor for booking templates. Seeds its state once from
 * `initialTemplate` (used by the settings panel to edit/customize a template,
 * and by "Spara som mall" in the booking dialog to pre-fill a derived draft).
 *
 * Submit behaviour is driven by `mode`: 'edit' PUTs the existing template,
 * 'create' and 'duplicate' both POST a new company-scoped template, or with
 * `teamId` a new template of that team (the byrå's Mallar för klienterna).
 */
export function TemplateForm({
  mode,
  initialTemplate,
  entityLabels,
  duplicateNamePool = [],
  teamId,
  onSaved,
}: {
  mode: TemplateFormMode
  initialTemplate?: BookingTemplateLibrary
  entityLabels: Record<string, string>
  duplicateNamePool?: string[]
  /** Create a template of this team instead of the company's (mode 'create' only). */
  teamId?: string
  onSaved: () => void
}) {
  const t = useTranslations('settings_booking_templates')
  const tCommon = useTranslations('common')
  const errorLocale = useLocale() as ErrorLocale
  const { toast } = useToast()
  // Kostnadsställe/projekt on the cost/revenue lines. The pickers render only
  // when company_settings.dimensions_enabled, the same gate as the verifikat
  // form; a bag the company's own template already carries is kept and saved
  // either way. A team template gets no pickers and is edited without tags:
  // a tag is one company's own code, and every company of the team books the
  // template. The server stores a team template without them as well.
  const { settings: companySettings } = useCompanySettings()
  const newTeamTemplate = mode === 'create' && !!teamId
  const isTeamTemplate =
    newTeamTemplate || (mode === 'edit' && !!initialTemplate && getTemplateScope(initialTemplate) === 'team')
  const showDimensions = companySettings?.dimensions_enabled === true && !isTeamTemplate
  const [isSubmitting, setIsSubmitting] = useState(false)
  // A save that cannot go through says so under the button (RowFailure), never in a toast.
  const [failure, setFailure] = useState<string | null>(null)
  // When customizing a system template (mode 'duplicate') we suggest a distinct
  // "(anpassad)" name so the company copy doesn't read as the standard one.
  const [name, setName] = useState(() =>
    initialTemplate
      ? mode === 'duplicate'
        ? t('copy_name_suffix', { name: initialTemplate.name })
        : initialTemplate.name
      : '',
  )
  const [description, setDescription] = useState(initialTemplate?.description ?? '')
  const [entityType, setEntityType] = useState<'all' | EntityType>(
    initialTemplate?.entity_type ?? 'all',
  )
  const [lines, setLines] = useState<BookingTemplateLibraryLine[]>(() =>
    initialTemplate
      ? isTeamTemplate
        ? linesWithoutDimensions(initialTemplate.lines)
        : initialTemplate.lines.map((l) => ({ ...l }))
      : [
          { account: '', label: '', side: 'debit', type: 'business', ratio: 1 },
          { account: '', label: '', side: 'credit', type: 'settlement', ratio: 1 },
        ],
  )
  // 'per_line': each line gets its own amount when the template is used and
  // there is no total, so the lines need no shares. "Spara som mall" can save
  // a verifikat's accounts and sides this way as well.
  const [amountMode, setAmountMode] = useState<BookingTemplateAmountMode>(initialTemplate?.amount_mode ?? 'ratio')
  const perLine = amountMode === 'per_line'
  // A line left without text books and shows its account's name: the name is
  // its placeholder.
  const { accounts } = useAccounts()
  const accountNames = useMemo(
    () => new Map(accounts.map((a) => [a.account_number, a.account_name])),
    [accounts],
  )

  function updateLine(index: number, field: keyof BookingTemplateLibraryLine, value: string | number) {
    setLines((prev) => {
      const updated = [...prev]
      updated[index] = { ...updated[index], [field]: value }
      return updated
    })
  }

  /** Another account on a line; a moms line's rate follows it unless one was chosen (withTemplateLineAccount). */
  function updateLineAccount(index: number, account: string) {
    setLines((prev) => prev.map((line, i) => (i === index ? withTemplateLineAccount(line, account) : line)))
  }

  /** Sets or clears one dimension (by SIE dimension number) on a cost/revenue line. */
  function updateLineDimension(index: number, sieDimNo: string, code: string | null) {
    setLines((prev) => {
      const updated = [...prev]
      const dimensions = { ...(updated[index].dimensions ?? {}) }
      const trimmed = code?.trim()
      if (trimmed) dimensions[sieDimNo] = trimmed
      else delete dimensions[sieDimNo]
      updated[index] = {
        ...updated[index],
        dimensions: Object.keys(dimensions).length > 0 ? dimensions : undefined,
      }
      return updated
    })
  }

  function updateLineType(index: number, newType: BookingTemplateLibraryLine['type']) {
    setLines((prev) => {
      const updated = [...prev]
      const current = updated[index]
      const next: BookingTemplateLibraryLine = { ...current, type: newType }
      // Only a cost/revenue line carries dimensions.
      if (newType !== 'business') delete next.dimensions
      // A moms line without a chosen rate takes its account's (2621 is 12 %),
      // else 25 %; templateLinesToSave completes the line shape on save.
      updated[index] = next
      return updated
    })
  }

  // Default new lines to a VAT line - the 2-line template starts with one
  // business + one settlement, and the natural extension is a VAT leg.
  // Defaulting to 'business' instead would silently break the converter
  // (which requires exactly one business line) and the template would
  // disappear from the transaction picker.
  function addLine() {
    setLines((prev) => [...prev, { account: '', label: '', side: 'debit', type: 'vat' }])
  }

  function removeLine(index: number) {
    if (lines.length <= 2) return
    setLines((prev) => prev.filter((_, i) => i !== index))
  }

  // Ratio is only load-bearing when a template splits the amount across more
  // than one cost/revenue line. Hide it for the simple case to keep the form
  // approachable for non-accountants: a lone cost/revenue line keeps its
  // share (1 unless saved otherwise), and beside one ordinary moms line on its
  // side a share of 1 or the net's books the total less the moms (applyTemplate).
  // A reverse-charge basis pair (45xx / 4598) is no share of the cost: it
  // mirrors the cost line it belongs to, so its legs get no input and no part
  // in the sum check (templateShareLines).
  const shareLines = templateShareLines(lines)
  const businessLineCount = shareLines.length
  // A per-line template splits no total, so it has no shares.
  const showRatio = !perLine && businessLineCount > 1
  // The ratio only validates against cost/revenue lines (businessRatioSum), so
  // only those get an editable input. The settlement leg is the full counter-
  // amount (ratio 1.0) and is shown in the live preview, not as a control:
  // an editable settlement ratio that doesn't feed the sum check would mislead.
  const firstRatioIndex = showRatio ? lines.indexOf(shareLines[0]) : -1
  // The dimension help is said once, under the first cost/revenue line.
  const firstBusinessIndex = lines.findIndex((l) => l.type === 'business')
  const businessRatioSum = shareLines.reduce((sum, l) => sum + (l.ratio ?? 1), 0)
  const ratioSumOff = showRatio && Math.abs(businessRatioSum - 1) > 0.001

  // The lines as they are saved: a moms line's rate as the select shows it,
  // and no shares on a per-line template.
  const savedLines = useMemo(() => templateLinesToSave(lines, amountMode), [lines, amountMode])

  // Live split preview for a 1 000 kr amount. Computed only once every line has
  // an account so the table doesn't flicker while the form is half-filled. A
  // per-line template has no total to preview.
  const preview = useMemo(() => {
    if (perLine || savedLines.some((l) => !l.account)) return null
    try {
      return applyTemplate(savedLines, 1000, (account) => accountNames.get(account))
    } catch {
      // a preview only: the form saves without it
      return null
    }
  }, [perLine, savedLines, accountNames])

  // Soft, non-blocking hint when the chosen name collides with an existing
  // company template (no DB unique constraint - duplicates are allowed).
  const nameCollision =
    mode !== 'edit' &&
    name.trim().length > 0 &&
    duplicateNamePool.some((n) => n.trim().toLowerCase() === name.trim().toLowerCase())

  // Real-time check: can this draft be picked from the transaction sheet?
  // If not, we show a hint - save remains allowed (templates may still be
  // useful from the journal-entry form).
  const isConvertible = (() => {
    const draft: BookingTemplateLibrary = {
      id: initialTemplate?.id ?? '',
      company_id: null,
      team_id: null,
      created_by: null,
      name,
      description,
      category: deriveLibraryCategory(lines),
      entity_type: entityType,
      lines: savedLines,
      amount_mode: amountMode,
      is_system: false,
      is_active: true,
      created_at: '',
      updated_at: '',
    }
    return convertLibraryToBookingTemplate(draft) !== null
  })()

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    // A line's text is optional: without one it books its account's name.
    setFailure(null)
    if (!name || lines.some((l) => !l.account)) {
      setFailure(t('toast_fill_all_fields'))
      return
    }

    setIsSubmitting(true)
    try {
      // Edit updates the existing template in place (PUT); create and duplicate
      // both write a new company-scoped template (POST).
      const isEdit = mode === 'edit'
      const url = isEdit
        ? `/api/settings/booking-templates/${initialTemplate!.id}`
        : '/api/settings/booking-templates'
      const res = await fetch(url, {
        method: isEdit ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name,
          description,
          category: deriveLibraryCategory(savedLines),
          entity_type: entityType,
          lines: savedLines,
          amount_mode: amountMode,
          ...(newTeamTemplate ? { team_id: teamId } : {}),
        }),
      })
      if (!res.ok) {
        const json = await res.json().catch(() => ({}))
        setFailure(getErrorMessage(json, { locale: errorLocale, fallback: t('toast_create_failed') }))
        return
      }
      toast({ title: isEdit ? t('toast_updated') : t('toast_created') })
      onSaved()
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <div>
        <Label>{t('name_label')}</Label>
        <Input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={t('name_placeholder')}
          autoFocus={mode === 'duplicate'}
          onFocus={mode === 'duplicate' ? (e) => e.target.select() : undefined}
        />
      </div>
      <div>
        <Label>{t('description_label')} <span className="text-muted-foreground font-normal">{t('optional_suffix')}</span></Label>
        <Textarea value={description} onChange={(e) => setDescription(e.target.value)} placeholder={t('description_placeholder')} rows={2} className="resize-none" />
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <Label>{t('entity_type_label')}</Label>
          <Select value={entityType} onValueChange={(v) => setEntityType(v as typeof entityType)}>
            <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
            <SelectContent>
              {Object.entries(entityLabels).map(([k, v]) => (
                <SelectItem key={k} value={k}>{v}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-1">
          <Label htmlFor="template-amount-per-line">{t('per_line_label')}</Label>
          <InfoTooltip content={t('per_line_help')} />
        </div>
        <Switch
          id="template-amount-per-line"
          checked={perLine}
          onCheckedChange={(checked) => setAmountMode(checked ? 'per_line' : 'ratio')}
        />
      </div>

      <div>
        <div className="flex items-center gap-1">
          <Label>{t('lines_label')}</Label>
          <InfoTooltip content={t('line_types_help')} />
        </div>
        <div className="space-y-2 mt-1">
          {lines.map((line, i) => {
            const showRatioInput = showRatio && shareLines.includes(line)
            return (
            <div key={i} className="rounded-lg p-2 space-y-1.5 bg-control shadow-raised">
              <div className="flex items-center gap-2">
                <Input
                  value={line.account}
                  onChange={(e) => updateLineAccount(i, e.target.value.replace(/\D/g, '').slice(0, 4))}
                  placeholder={t('account_placeholder')}
                  className="w-20 font-mono"
                  maxLength={4}
                />
                <Input
                  value={line.label}
                  onChange={(e) => updateLine(i, 'label', e.target.value)}
                  placeholder={accountNames.get(line.account) || t('description_short_placeholder')}
                  aria-label={t('th_description')}
                  className="flex-1 min-w-0"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  onClick={() => removeLine(i)}
                  disabled={lines.length <= 2}
                  aria-label={tCommon('delete')}
                  className="shrink-0"
                >
                  <TrashIcon className="h-4 w-4" />
                </Button>
              </div>
              <div className="flex items-center gap-2">
                <Select value={line.side} onValueChange={(v) => updateLine(i, 'side', v)}>
                  <SelectTrigger className="w-24"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="debit">{t('debit_label')}</SelectItem>
                    <SelectItem value="credit">{t('credit_label')}</SelectItem>
                  </SelectContent>
                </Select>
                <Select value={line.type} onValueChange={(v) => updateLineType(i, v as BookingTemplateLibraryLine['type'])}>
                  <SelectTrigger className="flex-1"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="business">{t('type_cost_revenue')}</SelectItem>
                    <SelectItem value="vat">{t('type_vat')}</SelectItem>
                    <SelectItem value="settlement">{t('type_settlement')}</SelectItem>
                  </SelectContent>
                </Select>
                {line.type === 'vat' && (
                  <Select
                    value={String(templateLineVatRate(line) ?? DEFAULT_TEMPLATE_VAT_RATE)}
                    onValueChange={(v) => updateLine(i, 'vat_rate', Number(v))}
                  >
                    <SelectTrigger className="w-24" aria-label={t('vat_rate_label')}><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="0.25">{t('vat_rate_25')}</SelectItem>
                      <SelectItem value="0.12">{t('vat_rate_12')}</SelectItem>
                      <SelectItem value="0.06">{t('vat_rate_6')}</SelectItem>
                      <SelectItem value="0">{t('vat_rate_0')}</SelectItem>
                    </SelectContent>
                  </Select>
                )}
                {showRatioInput && (
                  <div className="flex items-center gap-1 shrink-0">
                    {/* step="any": a share is any decimal (särskild löneskatt
                        0.2426, a third 0.3333). A stepped input made the
                        browser refuse to submit the form (crm#1657); every
                        amount is rounded to öre in applyTemplate anyway. */}
                    <Input
                      type="number"
                      inputMode="decimal"
                      step="any"
                      min={0}
                      max={10}
                      value={String(line.ratio ?? 1)}
                      onChange={(e) => {
                        const n = Number(e.target.value)
                        if (!Number.isNaN(n)) updateLine(i, 'ratio', n)
                      }}
                      aria-label={t('ratio_label')}
                      className="w-20 font-mono tabular-nums text-right"
                    />
                    {i === firstRatioIndex && <InfoTooltip content={t('ratio_help')} />}
                  </div>
                )}
              </div>
              {showDimensions && line.type === 'business' && (
                <div className="space-y-1">
                  {/* One picker per row: a picker's list is at least 320px
                      wide and opens from the picker's left edge, so with two
                      pickers side by side the right-hand list reached past
                      the dialog and the dialog scrolled sideways. */}
                  <LineDimensionFields
                    stacked
                    dimensions={line.dimensions}
                    onChange={(sieDimNo, code) => updateLineDimension(i, sieDimNo, code)}
                    disabled={isSubmitting}
                    inputClassName="h-8"
                  />
                  {i === firstBusinessIndex && (
                    <p className="text-[12px] leading-4 text-muted-foreground">{t('line_dimensions_help')}</p>
                  )}
                </div>
              )}
            </div>
          )})}
          <Button type="button" variant="outline" onClick={addLine}>
            <PlusIcon className="h-4 w-4" />
            {t('add_line')}
          </Button>
        </div>
      </div>

      {ratioSumOff && (
        <div className="rounded-lg px-3 py-2 bg-control shadow-raised">
          <p className="text-xs text-attn leading-snug">
            {t('ratio_sum_warning')}
          </p>
        </div>
      )}

      {preview && (
        <div>
          <Label>{t('preview_label')}</Label>
          <VoucherLinesTable lines={voucherLineViews(preview)} withCurrency className="mt-1" />
        </div>
      )}

      {nameCollision && (
        <div className="rounded-lg px-3 py-2 bg-control shadow-raised">
          <p className="text-xs text-attn leading-snug">
            {t('duplicate_name_warning')}
          </p>
        </div>
      )}

      {!isConvertible && !perLine && (
        <div className="rounded-lg px-3 py-2 bg-control shadow-raised">
          <p className="text-xs text-attn leading-snug">
            {t('unconvertible_hint')}
          </p>
        </div>
      )}

      <Button type="submit" loading={isSubmitting} className="w-full">
        {mode === 'create' ? t('create_button') : t('save_button')}
      </Button>
      <RowFailure className="text-center">{failure}</RowFailure>
    </form>
  )
}
