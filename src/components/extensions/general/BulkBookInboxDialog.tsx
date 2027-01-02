'use client'

import { useMemo, useState, useEffect } from 'react'
import { useTranslations, useLocale } from 'next-intl'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  DialogFailure,
  useDialogFailure,
  DialogConsequence,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { InfoTooltip } from '@/components/ui/info-tooltip'
import { useToast } from '@/components/ui/use-toast'
import { outcomeToast, type AnswerWarning } from '@/components/common/outcome-toast'
import { formatCurrency } from '@/lib/utils'
import LineDimensionFields from '@/components/dimensions/LineDimensionFields'
import { useCompanySettings } from '@/lib/reference-data/hooks'
import type { InvoiceExtractionResult, VatTreatment } from '@/types'
import { getErrorMessage as getUserErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { isOpenInboxItem } from '@/lib/documents/inbox-item-state'
import { oncePerText } from '@/lib/pending-operations/unfinished-warnings'
import { summarizeUnderlagTotals } from './bulk-book-inbox-totals'
import type { VoucherWarning } from '@/lib/bookkeeping/voucher-plausibility'
import VoucherWarningsDialog from '@/components/bookkeeping/VoucherWarningsDialog'

// The server's reason for an underlag held back because its booking changes
// the underlag for a momsdeklaration already filed
// (lib/transactions/categorize-core.ts, bulkBookMatchedInboxItems).
const FILED_VAT_REASON = 'filed_vat_period'

interface BulkBookSkipped {
  item_id: string
  reason?: string
  detail?: string
  warning?: VoucherWarning
  /** A verifikat posted for this underlag that stands, tied to nothing: detail names it. */
  standing_journal_entry_id?: string
}

/** What one send of the batch answered. */
interface BulkBookSend {
  bookedCount: number
  skipped: BulkBookSkipped[]
  /** What the bookings that went through left to look at. */
  warnings: AnswerWarning[]
}

// Minimal shape the dialog needs from the workspace's inbox items.
interface BulkBookInboxItem {
  id: string
  matched_transaction_id: string | null
  created_journal_entry_id: string | null
  created_supplier_invoice_id: string | null
  // Server-derived: the verifikat anchoring an already-booked matched
  // transaction (see InvoiceInboxWorkspace's InboxItem).
  matched_transaction_journal_entry_id?: string | null
  extracted_data: InvoiceExtractionResult | null
}

interface Props {
  open: boolean
  onOpenChange: (v: boolean) => void
  // The user's full checkbox selection. Non-bookable items are filtered out
  // and surfaced as a "skipped" count so the user understands the outcome.
  items: BulkBookInboxItem[]
  onSuccess: () => void | Promise<void>
}

// The categories in the order the dialog offers them, expenses first since
// underlag are overwhelmingly costs; named from tx_categories, as the bank
// rows' bulk categorizer names them. Values match TransactionCategorySchema
// in lib/api/schemas.ts.
const CATEGORY_OPTIONS = [
  'expense_software',
  'expense_office',
  'expense_consumables',
  'expense_equipment',
  'expense_telecom',
  'expense_travel',
  'expense_marketing',
  'expense_professional_services',
  'expense_education',
  'expense_representation',
  'expense_vehicle',
  'expense_bank_fees',
  'expense_card_fees',
  'expense_currency_exchange',
  'expense_other',
  'income_services',
  'income_products',
  'income_other',
  'private',
] as const

// VAT treatment options. `value` is typed as `VatTreatment` (types/index.ts)
// so this list can never drift from what the backend accepts: the bulk-book
// route feeds the value straight into buildMappingResultFromCategory, which
// only recognises these six. The 12% and 6% reduced rates are ALREADY covered
// here by `reduced_12` / `reduced_6`: there is deliberately no `standard_12` /
// `standard_6` (no such treatment exists; the backend would reject it). Keep
// this list in sync with the union, not with rate labels.
const VAT_OPTIONS: { value: VatTreatment | 'auto'; labelKey: string }[] = [
  // 'auto' sends no explicit treatment: the bulk-book route derives the
  // default from the picked category (exempt for bank/card fees, 12%
  // representation, else 25%). Reverse charge is never derived; see below.
  { value: 'auto', labelKey: 'vat_auto' },
  { value: 'standard_25', labelKey: 'vat_standard_25' },
  { value: 'reduced_12', labelKey: 'vat_reduced_12' },
  { value: 'reduced_6', labelKey: 'vat_reduced_6' },
  { value: 'reverse_charge', labelKey: 'vat_reverse_charge' },
  { value: 'export', labelKey: 'vat_export' },
  { value: 'exempt', labelKey: 'vat_exempt' },
]

/** The held underlag's warnings, one per distinct text: a selection usually shares one filed period. */
function distinctWarnings(held: BulkBookSkipped[]): VoucherWarning[] {
  const byText = new Map<string, VoucherWarning>()
  for (const { warning } of held) {
    if (warning && !byText.has(warning.message_sv)) byText.set(warning.message_sv, warning)
  }
  return [...byText.values()]
}

function isBookable(it: BulkBookInboxItem): boolean {
  return (
    Boolean(it.matched_transaction_id) &&
    !it.created_journal_entry_id &&
    !it.created_supplier_invoice_id &&
    // A matched transaction that is already booked has nothing left to book:
    // the server would only skip it as already_booked_or_duplicate.
    !it.matched_transaction_journal_entry_id
  )
}

export default function BulkBookInboxDialog({ open, onOpenChange, items, onSuccess }: Props) {
  const { toast } = useToast()
  const t = useTranslations('inbox_bulk_book')
  const tCat = useTranslations('tx_categories')
  const errorLocale = useLocale() as ErrorLocale
  const [category, setCategory] = useState<string>('')
  const [vatTreatment, setVatTreatment] = useState<VatTreatment | 'auto'>('auto')
  const [isSubmitting, setIsSubmitting] = useState(false)
  // A refused booking says so in the footer (DialogFailure), never in a toast.
  const [dialogFailure, setDialogFailure] = useDialogFailure(open)
  // The first send's outcome while the person is asked about the underlag it
  // held back (reason filed_vat_period); null when nothing is being asked.
  const [filedVatAsk, setFiledVatAsk] = useState<BulkBookSend | null>(null)
  const heldFiledVat = useMemo(
    () => (filedVatAsk?.skipped ?? []).filter((s) => s.reason === FILED_VAT_REASON),
    [filedVatAsk],
  )

  const bookable = useMemo(() => items.filter(isBookable), [items])
  const notMatched = useMemo(
    () => items.filter(isOpenInboxItem).length,
    [items],
  )
  const alreadyBooked = useMemo(
    () =>
      items.filter(
        (it) =>
          it.created_journal_entry_id ||
          it.created_supplier_invoice_id ||
          it.matched_transaction_journal_entry_id,
      ).length,
    [items],
  )

  // Shared kostnadsställe/projekt bag: the route puts it on the business
  // (cost/revenue) lines of every verifikat, like single categorize. Renders
  // only when company_settings.dimensions_enabled; starts empty on each open
  // so a tag never carries over to an unrelated batch.
  const { settings: companySettings } = useCompanySettings()
  const dimensionsEnabled = companySettings?.dimensions_enabled === true
  const [dimensions, setDimensions] = useState<Record<string, string>>({})
  useEffect(() => {
    if (open) setDimensions({})
  }, [open])

  function setDimension(dimNo: string, code: string | null) {
    setDimensions((prev) => {
      const next = { ...prev }
      const trimmed = code?.trim()
      if (trimmed) next[dimNo] = trimmed
      else delete next[dimNo]
      return next
    })
  }

  // Reset to the category-derived default each time the dialog opens.
  // Currency is deliberately NOT used to preselect omvänd skattskyldighet: a
  // foreign currency does not imply a foreign seller: a Swedish supplier can
  // invoice in EUR and still debit 25% moms. Reverse charge is a property of
  // the seller (utländsk, utan svenskt momsnr), never of the currency, and the
  // server-side derivation never produces it either, so it is only ever an
  // explicit user choice. The advisory rendered under the Moms picker spells
  // this out to the user.
  useEffect(() => {
    if (open) setVatTreatment('auto')
  }, [open])

  // Underlag subtotals, split per currency. This used to be a single scalar
  // named `totalSek` that summed `totals.total` across the selection and was
  // rendered with formatCurrency()'s SEK default, so a mixed batch added 100
  // EUR to 100 SEK and stamped "kr" on the result: a figure the user approved
  // against that matched no belopp at all (BFL 5 kap 7 §). The split is honest
  // in both directions: a homogeneous EUR batch now reads in EUR too.
  //
  // Deliberately NOT a submit gate, unlike the mixed-currency dead end in
  // components/transactions/BulkBookDialog.tsx. That dialog builds ONE
  // samlingsverifikation, which must sit in a single redovisningsvaluta (BFL 4
  // kap 6 §). This route books one verifikat PER underlag off its matched bank
  // transaction's own settled amount (see lib/transactions/categorize-core.ts),
  // so a EUR invoice paid by a SEK bank line is booked correctly and a mixed
  // selection yields a set of individually correct verifikat. Blocking it would
  // refuse a legal everyday batch. See bulk-book-inbox-totals.ts.
  const underlagTotals = useMemo(() => summarizeUnderlagTotals(bookable), [bookable])
  const isMixedCurrency = underlagTotals.length > 1

  // One send of the batch: the given underlag with the dialog's category,
  // moms and dimensions. `confirmFiledVat` is the person's answer for the
  // underlag the first send held back.
  const send = async (itemIds: string[], confirmFiledVat: boolean): Promise<BulkBookSend> => {
    const res = await fetch('/api/extensions/ext/invoice-inbox/items/bulk-book', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        item_ids: itemIds,
        category,
        ...(vatTreatment !== 'auto' ? { vat_treatment: vatTreatment } : {}),
        ...(dimensionsEnabled && Object.keys(dimensions).length > 0 ? { dimensions } : {}),
        ...(confirmFiledVat ? { confirm_filed_vat_period: true } : {}),
      }),
    })
    const json = await res.json().catch(() => ({}))
    if (!res.ok) {
      throw new Error(getUserErrorMessage(json, { locale: errorLocale, statusCode: res.status }))
    }
    return {
      bookedCount: json.data?.booked_count ?? 0,
      skipped: Array.isArray(json.data?.skipped) ? (json.data.skipped as BulkBookSkipped[]) : [],
      warnings: Array.isArray(json.warnings) ? (json.warnings as AnswerWarning[]) : [],
    }
  }

  // The one toast for the whole batch, then the list is read again.
  const finish = async ({ bookedCount, skipped, warnings }: BulkBookSend) => {
    const skippedFor = (reason: string) => skipped.filter((s) => s.reason === reason).length
    const noBoxCount = skippedFor('reverse_charge_box_unknown')
    const sellerVatCount = skippedFor('reverse_charge_seller_vat')
    const filedVatCount = skippedFor(FILED_VAT_REASON)
    // The same invoice or receipt is booked already: named by its verifikat,
    // so it can be compared before it is booked for itself.
    // One registered as a supplier invoice is on none yet, and counted apart.
    const bookedAlready = skipped.filter((s) => s.reason === 'invoice_already_booked')
    const bookedOn = bookedAlready.flatMap((s) => s.warning?.details?.voucher ?? [])
    const registered = bookedAlready.length - bookedOn.length
    // Held back on the person's own word, not skipped: told apart below.
    const standing = skipped.filter((s) => s.standing_journal_entry_id)
    const skippedCount = skipped.length - filedVatCount - bookedAlready.length - standing.length
    const parts: string[] = []
    if (bookedCount > 0) parts.push(t('result_booked', { count: bookedCount }))
    if (skippedCount > 0) parts.push(t('result_skipped', { count: skippedCount }))
    if (noBoxCount > 0) parts.push(t('reverse_charge_skipped', { count: noBoxCount }))
    if (sellerVatCount > 0) parts.push(t('reverse_charge_seller_vat_skipped', { count: sellerVatCount }))
    if (filedVatCount > 0) parts.push(t('filed_vat_held_back', { count: filedVatCount }))
    if (bookedOn.length > 0) parts.push(t('invoice_booked_held_back', { count: bookedOn.length, vouchers: [...new Set(bookedOn)].join(', ') }))
    if (registered > 0) parts.push(t('invoice_booked_held_back', { count: registered, vouchers: 'none' }))
    // Booked, not skipped: the person must know before booking it again.
    for (const item of standing) if (item.detail) parts.push(item.detail)
    toast(outcomeToast({
      title: t('result_title'),
      description: parts.join(' · ') || t('result_none'),
      variant: bookedCount === 0 || standing.length > 0 ? 'destructive' : undefined,
    }, warnings, errorLocale))
    onOpenChange(false)
    await onSuccess()
  }

  const submit = async () => {
    if (!category || bookable.length === 0) return
    setDialogFailure(null)
    setIsSubmitting(true)
    try {
      const first = await send(bookable.map((it) => it.id), false)
      // Underlag whose booking changes the underlag for a momsdeklaration
      // already filed were held back: the rest are booked, and the person is
      // asked once about these.
      if (first.skipped.some((s) => s.reason === FILED_VAT_REASON)) {
        setFiledVatAsk(first)
        return
      }
      await finish(first)
    } catch (err) {
      setDialogFailure(`${t('failed_title')}: ${err instanceof Error ? getUserErrorMessage(err) : t('unknown_error')}`)
    } finally {
      setIsSubmitting(false)
    }
  }

  // The answer to the one question: "Bokför ändå" sends the held underlag
  // again with the confirmation, "Avbryt" leaves them unbooked. Either way
  // the first send's bookings stand and the toast tells the whole batch.
  const answerFiledVat = async (confirmed: boolean) => {
    const first = filedVatAsk
    if (!first) return
    if (!confirmed) {
      setFiledVatAsk(null)
      await finish(first)
      return
    }
    const held = first.skipped.filter((s) => s.reason === FILED_VAT_REASON)
    setDialogFailure(null)
    setIsSubmitting(true)
    try {
      const second = await send(held.map((s) => s.item_id), true)
      setFiledVatAsk(null)
      await finish({
        bookedCount: first.bookedCount + second.bookedCount,
        skipped: [...first.skipped.filter((s) => s.reason !== FILED_VAT_REASON), ...second.skipped],
        warnings: oncePerText([...first.warnings, ...second.warnings]),
      })
    } catch (err) {
      // One toast (a second would replace it): the failure, and what the
      // first send booked. The list is read again, so whatever the failed
      // send did reach shows as it is.
      const reason = err instanceof Error ? getUserErrorMessage(err) : t('unknown_error')
      toast(outcomeToast({
        title: t('failed_title'),
        description: [reason, first.bookedCount > 0 ? t('filed_vat_already_booked', { count: first.bookedCount }) : null]
          .filter(Boolean)
          .join(' '),
        variant: 'destructive',
      }, first.warnings, errorLocale))
      setFiledVatAsk(null)
      onOpenChange(false)
      await onSuccess()
    } finally {
      setIsSubmitting(false)
    }
  }

  const skippedNote: string | null = useMemo(() => {
    const bits: string[] = []
    if (notMatched > 0) bits.push(t('skip_not_matched', { count: notMatched }))
    if (alreadyBooked > 0) bits.push(t('skip_already_booked', { count: alreadyBooked }))
    return bits.length > 0 ? bits.join(' · ') : null
  }, [notMatched, alreadyBooked, t])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="confirm">
        <DialogHeader>
          <DialogTitle>{t('title', { count: bookable.length })}</DialogTitle>
          <DialogDescription>
            {t('description')}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="bulk-category">{t('category_label')}</Label>
            <Select value={category} onValueChange={setCategory}>
              <SelectTrigger id="bulk-category">
                <SelectValue placeholder={t('category_placeholder')} />
              </SelectTrigger>
              <SelectContent>
                {CATEGORY_OPTIONS.map((value) => (
                  <SelectItem key={value} value={value}>
                    {tCat(value)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-2">
            <div className="flex items-center gap-1">
              <Label htmlFor="bulk-vat">{t('vat_label')}</Label>
              <InfoTooltip
                content={
                  <>{t.rich('vat_tooltip', { strong: (chunks) => <strong>{chunks}</strong> })}</>
                }
              />
            </div>
            <Select value={vatTreatment} onValueChange={(v) => setVatTreatment(v as VatTreatment | 'auto')}>
              <SelectTrigger id="bulk-vat">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {VAT_OPTIONS.map((opt) => (
                  <SelectItem key={opt.value} value={opt.value}>
                    {tCat(opt.labelKey)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            {/* The box (ruta 20, 21 or 22) is each underlag's own: the server
                reads it off the seller and the category, and leaves out an
                underlag whose box cannot be told (lib/vat/reverse-charge-box.ts). */}
            {vatTreatment === 'reverse_charge' && (
              <div className="rounded-lg bg-secondary/40 p-3 text-xs text-muted-foreground bg-control shadow-raised">
                <strong className="font-medium text-foreground">{t('reverse_charge_check_title')}</strong>{' '}
                {t('reverse_charge_check_body')}
              </div>
            )}
          </div>

          {dimensionsEnabled && (
            <div className="space-y-1">
              <LineDimensionFields dimensions={dimensions} onChange={setDimension} />
              <p className="text-xs text-muted-foreground">{t('dimensions_hint')}</p>
            </div>
          )}

          {!isMixedCurrency && underlagTotals.length === 1 && (
            <p className="text-xs text-muted-foreground tabular-nums">
              {t('total_label', {
                amount: formatCurrency(underlagTotals[0]!.total, underlagTotals[0]!.currency),
              })}
            </p>
          )}

          {isMixedCurrency && (
            <div className="rounded-lg bg-secondary/40 p-3 text-xs text-muted-foreground bg-control shadow-raised">
              <p className="font-medium text-foreground">{t('mixed_currency_totals_label')}</p>
              <ul className="mt-2 space-y-1">
                {underlagTotals.map(({ currency, total }) => (
                  <li key={currency} className="flex items-center justify-between tabular-nums">
                    <span className="font-mono">{currency}</span>
                    <span className="text-foreground">{formatCurrency(total, currency)}</span>
                  </li>
                ))}
              </ul>
              <p className="mt-2">{t('mixed_currency_note')}</p>
            </div>
          )}

          {skippedNote && (
            <p className="text-xs text-muted-foreground">
              {t('skip_note', { note: skippedNote })}
            </p>
          )}
        </div>

        <DialogFooter>
          {dialogFailure ? (
            <DialogFailure>{dialogFailure}</DialogFailure>
          ) : (
            <DialogConsequence>{t('consequence')}</DialogConsequence>
          )}
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={isSubmitting}>
            {t('cancel')}
          </Button>
          <Button onClick={submit} disabled={!category || bookable.length === 0} loading={isSubmitting}>
            {t('title', { count: bookable.length })}
          </Button>
        </DialogFooter>
      </DialogContent>

      {/* Asked once for every underlag the server held back: the typed
          verifikat's confirm dialog, each distinct warning shown once. */}
      {filedVatAsk && (
        <VoucherWarningsDialog
          warnings={distinctWarnings(heldFiledVat)}
          processing={isSubmitting}
          // The first send has booked the rest already: said first, so
          // leaving the held ones is not read as undoing the batch.
          intro={[
            filedVatAsk.bookedCount > 0 ? t('filed_vat_already_booked', { count: filedVatAsk.bookedCount }) : null,
            t('filed_vat_intro', { count: heldFiledVat.length }),
          ]
            .filter(Boolean)
            .join(' ')}
          cancelLabel={t('filed_vat_leave')}
          // Escape or a click outside while the held ones are being booked
          // is no answer.
          onCancel={() => {
            if (!isSubmitting) void answerFiledVat(false)
          }}
          onConfirm={() => void answerFiledVat(true)}
        />
      )}
    </Dialog>
  )
}
