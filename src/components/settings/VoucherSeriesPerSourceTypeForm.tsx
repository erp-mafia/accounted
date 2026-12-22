'use client'

import { useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { RowFailure } from '@/components/ui/row-failure'
import { useToast } from '@/components/ui/use-toast'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { useSaveSettings } from '@/components/settings/use-save-settings'
import { ChevronDownIcon } from '@/components/icons'
import {
  SettingsGroup,
  SettingsReveal,
  SettingsRow,
  SettingsSelect,
} from '@/components/settings/SettingsRows'
import { cn } from '@/lib/utils'
import { HelpPopover } from '@/components/ui/help-popover'
import {
  buildVoucherSeriesOptions,
  isStandardVoucherSeriesMap,
  resolveDefaultSeriesForSource,
  STANDARD_VOUCHER_SERIES_MAP,
  type VoucherSeriesMap,
} from '@/lib/bookkeeping/voucher-series-resolver'
import type { CompanySettings, JournalEntrySourceType } from '@/types'

// Subset of source_types presented to the user. The DB column accepts every
// JournalEntrySourceType, but several values (storno, correction, etc.) are
// derived from the original entry's series and would surprise the user if
// surfaced as configurable. We expose only the user-relevant subset; the
// engine still falls back to 'A' for the keys we hide.
const VISIBLE_SOURCE_TYPES: Array<{ key: JournalEntrySourceType; labelKey: string }> = [
  { key: 'manual', labelKey: 'manual' },
  { key: 'invoice_created', labelKey: 'invoice_created' },
  { key: 'invoice_paid', labelKey: 'invoice_paid' },
  { key: 'invoice_cash_payment', labelKey: 'invoice_cash_payment' },
  { key: 'supplier_invoice_registered', labelKey: 'supplier_invoice_registered' },
  { key: 'supplier_invoice_paid', labelKey: 'supplier_invoice_paid' },
  { key: 'supplier_invoice_cash_payment', labelKey: 'supplier_invoice_cash_payment' },
  { key: 'supplier_invoice_privately_paid', labelKey: 'supplier_invoice_privately_paid' },
  { key: 'salary_payment', labelKey: 'salary_payment' },
  { key: 'bank_transaction', labelKey: 'bank_transaction' },
  { key: 'reminder_fee', labelKey: 'reminder_fee' },
  { key: 'webshop_order', labelKey: 'webshop_order' },
  { key: 'pos_daily_sales', labelKey: 'pos_daily_sales' },
  { key: 'spend_item', labelKey: 'spend_item' },
  { key: 'vat_settlement', labelKey: 'vat_settlement' },
  { key: 'tax_account', labelKey: 'tax_account' },
  { key: 'opening_balance', labelKey: 'opening_balance' },
  { key: 'year_end', labelKey: 'year_end' },
]

// The everyday types stay visible; the long tail folds behind "Visa alla".
// Keeps the map's iteration order intact: we only split it, never reorder.
const ALWAYS_VISIBLE_COUNT = 3

// The payment types that belong to one bokföringsmetod. Under the other
// method their rows are dimmed, never hidden (#2184): the choice stays visible
// and editable, so a company that switches method finds it already made and
// nothing in the map goes stale out of sight. Only the payment rows are
// bound to a method; registering an invoice happens under both.
const METHOD_BOUND: Partial<Record<JournalEntrySourceType, 'accrual' | 'cash'>> = {
  invoice_paid: 'accrual',
  supplier_invoice_paid: 'accrual',
  invoice_cash_payment: 'cash',
  supplier_invoice_cash_payment: 'cash',
}

// Swedish labels. Kept inline so this component is self-contained: these
// labels are bookkeeping-domain terms that intentionally stay Swedish across
// locales (see CLAUDE.md i18n table).
const SV_LABELS: Record<string, string> = {
  manual: 'Manuella verifikat',
  invoice_created: 'Kundfakturor (skapande)',
  invoice_paid: 'Kundfakturor (betalning, fakturametod)',
  invoice_cash_payment: 'Kundfakturor (betalning, kontantmetod)',
  supplier_invoice_registered: 'Leverantörsfakturor (registrering)',
  supplier_invoice_paid: 'Leverantörsfakturor (betalning, fakturametod)',
  supplier_invoice_cash_payment: 'Leverantörsfakturor (betalning, kontantmetod)',
  supplier_invoice_privately_paid: 'Leverantörsfakturor (privat utlägg)',
  salary_payment: 'Lön',
  bank_transaction: 'Banktransaktioner',
  reminder_fee: 'Påminnelseavgifter',
  webshop_order: 'Webshopordrar',
  pos_daily_sales: 'Dagskassor (kassasystem)',
  spend_item: 'Kortköp och utlägg (utgiftsplattform)',
  vat_settlement: 'Momsredovisning',
  tax_account: 'Skattekonto',
  opening_balance: 'Ingående balanser',
  year_end: 'Bokslut',
}

interface Props {
  settings: CompanySettings
  onSettingsUpdated: (settings: Partial<CompanySettings>) => void
}

export function VoucherSeriesPerSourceTypeForm({ settings, onSettingsUpdated }: Props) {
  // Generic fold labels ("Visa alla (n)" / "Visa färre") shared with the
  // dashboard widgets; the domain labels themselves stay hardcoded Swedish.
  const tCommon = useTranslations('dashboard')
  const t = useTranslations('settings_bookkeeping')
  const { toast } = useToast()
  const { canWrite, lockedTitle } = useViewerLock()
  const saveSettings = useSaveSettings()
  const initialMap = settings.default_voucher_series_per_source_type || {}
  const [draft, setDraft] = useState<Partial<Record<JournalEntrySourceType, string>>>(
    initialMap as Partial<Record<JournalEntrySourceType, string>>,
  )
  // The receipts series (lib/bookkeeping/receipt-voucher-series.ts): not a
  // source type, so a value of its own beside the map. '' is blank: every
  // voucher follows its type, as before the row existed.
  const initialReceiptSeries = settings.receipt_voucher_series ?? ''
  const [receiptSeries, setReceiptSeries] = useState(initialReceiptSeries)
  const [isSaving, setIsSaving] = useState(false)
  // A failed save says so under Spara serier (RowFailure), never in a toast.
  const [failure, setFailure] = useState<string | null>(null)
  const [showAll, setShowAll] = useState(false)
  const method: 'accrual' | 'cash' = settings.accounting_method === 'cash' ? 'cash' : 'accrual'

  // Same list as the manual verifikat form and the per-bankkonto picker: the
  // Swedish presets, then every other letter A-Z. Names come from the
  // company's own voucher_series_labels, presets as fallback.
  const seriesOptions = useMemo(
    () => buildVoucherSeriesOptions(settings.voucher_series_labels),
    [settings.voucher_series_labels],
  )

  const handleChange = (sourceType: JournalEntrySourceType, value: string) => {
    setDraft((prev) => ({ ...prev, [sourceType]: value }))
  }

  const receiptChanged = receiptSeries !== initialReceiptSeries
  const hasChanges =
    JSON.stringify(draft) !== JSON.stringify(initialMap) || receiptChanged

  // Fill the form with the set a new company starts with. Fills, never
  // saves: a series switch mid-year is a deliberate act, so the fold opens to
  // show every row it changes and the user commits with Spara serier.
  // The standard set has no receipts series: a new company starts blank.
  const onStandardSet = isStandardVoucherSeriesMap(draft) && receiptSeries === ''
  const handleUseStandardSet = () => {
    setDraft({ ...STANDARD_VOUCHER_SERIES_MAP })
    setReceiptSeries('')
    setShowAll(true)
  }

  const handleSave = async () => {
    setFailure(null)
    setIsSaving(true)
    try {
      // The receipts series is sent only when it changed, so a save of the
      // map alone writes exactly what it wrote before the row existed.
      const saved = await saveSettings(
        {
          default_voucher_series_per_source_type: draft as Record<JournalEntrySourceType, string>,
          ...(receiptChanged ? { receipt_voucher_series: receiptSeries || null } : {}),
        },
        { failedTitle: t('series_save_failed'), onFailure: setFailure },
      )
      if (!saved) return
      onSettingsUpdated({
        default_voucher_series_per_source_type: draft as Record<JournalEntrySourceType, string>,
        ...(receiptChanged ? { receipt_voucher_series: receiptSeries || null } : {}),
      })
      toast({
        title: t('series_saved_title'),
        description: t('series_saved_description'),
      })
    } finally {
      setIsSaving(false)
    }
  }

  const renderRow = (
    { key, labelKey }: (typeof VISIBLE_SOURCE_TYPES)[number],
    borderless = false,
  ) => {
    const boundTo = METHOD_BOUND[key]
    const dimmed = boundTo !== undefined && boundTo !== method
    return (
      <SettingsRow
        key={key}
        label={SV_LABELS[labelKey] ?? key}
        htmlFor={`series-${key}`}
        help={
          dimmed ? t(boundTo === 'cash' ? 'series_row_cash_only' : 'series_row_accrual_only') : undefined
        }
        borderless={borderless}
        className={dimmed ? 'opacity-60' : undefined}
      >
        <SettingsSelect
          id={`series-${key}`}
          // The letter the engine books with: a type without its own key
          // shows the series it falls back to (Skattekonto follows System).
          value={resolveDefaultSeriesForSource(draft as VoucherSeriesMap, key)}
          onChange={(e) => handleChange(key, e.target.value)}
          className="font-mono"
        >
          {seriesOptions.map((option) => (
            <option key={option.letter} value={option.letter}>
              {option.label ? `${option.letter}  ${option.label}` : option.letter}
            </option>
          ))}
        </SettingsSelect>
      </SettingsRow>
    )
  }

  // Kvitton sits right under Manuella verifikat: a receipt that has its own
  // series leaves the manual ones on theirs.
  const receiptRow = (
    <SettingsRow
      key="receipts"
      label={t('series_receipts_label')}
      htmlFor="series-receipts"
      help={t('series_receipts_help')}
    >
      <SettingsSelect
        id="series-receipts"
        value={receiptSeries}
        onChange={(e) => setReceiptSeries(e.target.value)}
        className="font-mono"
      >
        <option value="">{t('series_receipts_follow_type')}</option>
        {seriesOptions.map((option) => (
          <option key={option.letter} value={option.letter}>
            {option.label ? `${option.letter}  ${option.label}` : option.letter}
          </option>
        ))}
      </SettingsSelect>
    </SettingsRow>
  )

  const alwaysVisible = VISIBLE_SOURCE_TYPES.slice(0, ALWAYS_VISIBLE_COUNT)
  const folded = VISIBLE_SOURCE_TYPES.slice(ALWAYS_VISIBLE_COUNT)

  return (
    <SettingsGroup
      label="Verifikationsserier per typ"
      help="Tilldela en standardserie per typ av verifikat. Namnen i listan följer Fortnox-konventionen: kundfakturor på serie B, leverantörsfakturor på serie D, löner på serie K, övrigt på serie A. Andra program använder andra bokstäver; bokstaven är ett fritt val. Kan alltid ändras per verifikat när du bokför."
    >
      {alwaysVisible.flatMap((entry, i) => {
        // The last always-visible row sits right above the fold toggle:
        // drop its hairline so the fold reads as part of the same list.
        const row = renderRow(entry, i === alwaysVisible.length - 1)
        return entry.key === 'manual' ? [row, receiptRow] : [row]
      })}

      <button
        type="button"
        onClick={() => setShowAll((v) => !v)}
        aria-expanded={showAll}
        className="flex items-center gap-1.5 px-1 py-2 text-xs text-muted-foreground transition-colors duration-150 hover:text-foreground"
      >
        <ChevronDownIcon
          aria-hidden="true"
          className={cn('h-3.5 w-3.5 transition-transform duration-150', showAll && 'rotate-180')}
        />
        {showAll ? tCommon('show_less') : tCommon('show_all', { count: folded.length })}
      </button>

      <SettingsReveal open={showAll} indent={false}>
        {folded.map((entry, i) => renderRow(entry, i === folded.length - 1))}
      </SettingsReveal>

      <div className="flex flex-wrap items-center justify-between gap-3 px-1 pt-4">
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            variant="ghost"
            onClick={handleUseStandardSet}
            disabled={!canWrite || onStandardSet || isSaving}
            title={lockedTitle}
          >
            {t('series_standard_set_button')}
          </Button>
          <HelpPopover className="shrink-0">{t('series_standard_set_help')}</HelpPopover>
        </div>
        <Button
          type="button"
          onClick={handleSave}
          disabled={!canWrite || !hasChanges}
          title={lockedTitle}
          loading={isSaving}
        >
          {t('series_save_button')}
        </Button>
        <RowFailure className="basis-full text-right">{failure}</RowFailure>
      </div>
    </SettingsGroup>
  )
}
