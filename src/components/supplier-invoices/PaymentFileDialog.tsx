'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFailure,
  DialogFooter,
  useDialogFailure,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { Checkbox } from '@/components/ui/checkbox'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { LoadError } from '@/components/ui/empty-state'
import { AttnLine } from '@/components/ui/attn-line'
import { HelpPopover } from '@/components/ui/help-popover'
import { ArrowDownTrayIcon } from '@/components/icons'
import { useToast } from '@/components/ui/use-toast'
import { downloadFile } from '@/lib/browser/download-file'
import { failureDescription } from '@/lib/browser/action-failure'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { cn, formatCurrency } from '@/lib/utils'
import { parseAmountInput } from '@/lib/money'
import type { PayingAccountSummary } from '@/lib/payments/paying-account'
import { payingAccountName } from '@/lib/payments/paying-account-label'
import type { OpenSupplierCredit } from '@/lib/supplier-invoices/open-credits'
import { LooksPaidLines } from '@/components/payments/LooksPaidLines'
import type { PaidSign } from '@/components/payments/payments-client'
import { OpenSupplierCreditNotice } from './OpenSupplierCreditNotice'
import { TOTAL_TD_CLASS, VTD_CLASS, VTH_CLASS } from '@/components/ui/dry-table'

interface PreviewLine {
  id: string
  supplier_name: string
  /** NULL when the invoice has no supplier number; the line then pays by OCR. */
  invoice_number: string | null
  amount: number
  payment_date: string
  payee: { type: string; label: string }
  reference: { type: 'ocr' | 'invoice_number'; value: string }
  warnings: Array<'unattested' | 'already_batched' | 'ocr_invalid' | 'payee_city_missing'>
  active_batch_id: string | null
  /** The bank rows the invoice looks paid by already; empty when none does. Absent from servers before it. */
  looks_paid?: PaidSign[]
}

interface Preview {
  /** The file form the company's bank takes: pain.001, or the LB file (Svea Bank). */
  format: 'pain001' | 'bg_lb'
  eligible: PreviewLine[]
  excluded: Array<{ id: string; reason: string }>
  total: number
  debtor_ok: boolean
  debtor_missing?: 'iban' | 'bic' | 'org_number' | 'swedbank_ids' | 'nordea_signer_id' | 'nordea_agreement_id' | 'bankgiro'
  /** With debtor_missing iban or bic: the paying account (the primary bank account) that lacks it. */
  debtor_account?: PayingAccountSummary
  /** The paid suppliers' credits still open. Absent from servers before it. */
  open_credits?: OpenSupplierCredit[]
}

/** The sentence for each company setting the file cannot be made without. */
const DEBTOR_MISSING_MESSAGE = {
  iban: 'debtor_missing_iban',
  bic: 'debtor_missing_bic',
  org_number: 'debtor_missing_org',
  swedbank_ids: 'debtor_missing_swedbank',
  nordea_signer_id: 'debtor_missing_nordea',
  nordea_agreement_id: 'debtor_missing_nordea_agreement',
  bankgiro: 'debtor_missing_bankgiro',
} as const

/** The bank's own ids for payment files: set under Betalningar via banken, the rest of the debtor under Fakturor. */
const BANK_FILE_ID_MISSING: ReadonlySet<string> = new Set(['swedbank_ids', 'nordea_signer_id', 'nordea_agreement_id'])

interface PaymentFileDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Selected supplier-invoice ids from the list page. */
  invoiceIds: string[]
  /** Called after a batch was created and its file downloaded. */
  onCreated: () => void
  /** Lets the dialog name the excluded invoices, not just their ids. */
  invoiceLabelById?: ReadonlyMap<string, string>
}

export default function PaymentFileDialog({
  open,
  onOpenChange,
  invoiceIds,
  onCreated,
  invoiceLabelById,
}: PaymentFileDialogProps) {
  const t = useTranslations('supplier_payment_files')
  const tInvoices = useTranslations('supplier_invoices')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()

  const [preview, setPreview] = useState<Preview | null>(null)
  const [loading, setLoading] = useState(false)
  // Why the preview could not be read: said in the dialog, with "Försök igen".
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [failure, setFailure] = useDialogFailure(open)
  const [confirmAlreadyBatched, setConfirmAlreadyBatched] = useState(false)
  // Per-line editable overrides, keyed by invoice id. Values stay as input
  // strings so partially-typed numbers do not fight the user.
  const [amounts, setAmounts] = useState<Record<string, string>>({})
  const [dates, setDates] = useState<Record<string, string>>({})
  // The page hands a new array each time it is drawn, and a toast is enough
  // for that: only other invoices are read again, or what was typed would go.
  const invoiceKey = invoiceIds.join(',')
  const requestSeq = useRef(0)

  const loadPreview = useCallback(async () => {
    const seq = ++requestSeq.current
    setLoading(true)
    setPreview(null)
    setPreviewError(null)
    setConfirmAlreadyBatched(false)
    try {
      const res = await fetch('/api/supplier-invoices/payment-batches/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: invoiceKey.split(',') }),
      })
      const body = await res.json()
      // The lines were read once more since, perhaps for other invoices: those stand.
      if (seq !== requestSeq.current) return
      if (!res.ok) {
        setPreviewError(getErrorMessage(body, { locale }))
        return
      }
      const read = body.data as Preview
      setPreview(read)
      // What was typed stays when the lines are read again, unless less than that is left to pay now.
      const tooMuch = ([id, typed]: [string, string]) =>
        read.eligible.some((line) => line.id === id && (parseAmountInput(typed) ?? 0) > line.amount)
      setAmounts((typed) => Object.fromEntries(Object.entries(typed).filter((entry) => !tooMuch(entry))))
    } catch {
      if (seq === requestSeq.current) setPreviewError(getErrorMessage(null, { locale }))
    } finally {
      if (seq === requestSeq.current) setLoading(false)
    }
  }, [invoiceKey, locale])

  useEffect(() => {
    if (!open) return
    // Not in loadPreview: a refusal reads the lines again, and what was typed stays in them.
    setAmounts({})
    setDates({})
    loadPreview()
  }, [open, loadPreview])

  const lineAmount = useCallback(
    (line: PreviewLine): number => {
      const raw = amounts[line.id]
      if (raw === undefined) return line.amount
      return parseAmountInput(raw) ?? 0
    },
    [amounts],
  )

  const total = useMemo(
    () => (preview ? preview.eligible.reduce((sum, line) => sum + lineAmount(line), 0) : 0),
    [preview, lineAmount],
  )

  const hasAlreadyBatched =
    preview?.eligible.some((line) => line.warnings.includes('already_batched')) ?? false
  const hasInvalidAmount =
    preview?.eligible.some((line) => lineAmount(line) <= 0 || lineAmount(line) > line.amount) ??
    false

  const canCreate =
    !!preview &&
    preview.eligible.length > 0 &&
    preview.debtor_ok &&
    // A bank that takes no payment file (Northmill) gets none, its details complete or not.
    !preview.debtor_account?.no_payment_files &&
    !hasInvalidAmount &&
    (!hasAlreadyBatched || confirmAlreadyBatched) &&
    !creating

  async function handleCreate() {
    setFailure(null)
    if (!preview || creating) return
    setCreating(true)
    try {
      const res = await fetch('/api/supplier-invoices/payment-batches', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: preview.eligible.map((line) => ({
            supplier_invoice_id: line.id,
            amount: lineAmount(line),
            payment_date: dates[line.id] ?? line.payment_date,
          })),
          ...(confirmAlreadyBatched ? { confirm_already_batched: true } : {}),
        }),
      })
      const body = await res.json()
      if (!res.ok) {
        setFailure(`${t('create_failed_title')}: ${getErrorMessage(body, { locale })}`)
        // The server re-evaluated and something changed since the preview:
        // reload so the dialog shows the state the refusal was based on.
        loadPreview()
        return
      }

      const batch = body.data as { id: string; created_at: string; format: 'pain001' | 'bg_lb' }
      const datePart = batch.created_at.slice(0, 10).replace(/-/g, '')
      const shortId = batch.id.replace(/-/g, '').slice(0, 8)
      const result = await downloadFile({
        url: `/api/supplier-invoices/payment-batches/${batch.id}/file`,
        filename: `betalfil_${datePart}_${shortId}.${batch.format === 'bg_lb' ? 'txt' : 'xml'}`,
        preferServerFilename: true,
        locale,
      })
      if (!result.ok) {
        // The batch exists even though the download failed; the history page
        // can re-serve the identical file, so point there instead of implying
        // the whole operation failed.
        toast({
          title: t('download_failed_title'),
          description: failureDescription(result, {
            timeout: t('download_timeout'),
            network: t('download_network'),
          }),
          variant: 'destructive',
        })
      } else {
        toast({ title: t('created_toast') })
      }
      onCreated()
      onOpenChange(false)
    } catch {
      setFailure(t('create_no_answer'))
    } finally {
      setCreating(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !creating && onOpenChange(next)}>
      <DialogContent size="wide">
        <DialogHeader>
          <DialogTitle>{t('dialog_title')}</DialogTitle>
        </DialogHeader>

        {previewError !== null && !loading ? (
          <LoadError title={t('preview_failed_title')} description={previewError} onRetry={() => void loadPreview()} />
        ) : loading || !preview ? (
          <LateReveal>
            {[1, 2, 3].map((i) => (
              <div key={i} className="flex h-9 items-center gap-4 border-b-hairline">
                <Skeleton className="h-3.5 w-40" />
                <Skeleton className="h-3.5 w-24 flex-1" />
                <Skeleton className="h-3.5 w-20" />
              </div>
            ))}
          </LateReveal>
        ) : (
          <div className="space-y-4">
            {/* A bank that takes no payment file (Northmill): nothing to fill in, so no settings link. */}
            {preview.debtor_account?.no_payment_files && (
              <AttnLine>{t('debtor_account_no_payment_files', { account: payingAccountName(preview.debtor_account) })}</AttnLine>
            )}
            {!preview.debtor_ok && !preview.debtor_account?.no_payment_files && (
              <AttnLine
                action={
                  preview.debtor_missing === 'org_number'
                    ? { label: t('debtor_missing_org_link'), href: '/settings/company' }
                    : preview.debtor_missing && BANK_FILE_ID_MISSING.has(preview.debtor_missing)
                      ? { label: t('debtor_missing_ids_link'), href: '/settings/bank-payments' }
                      : { label: t('debtor_missing_link'), href: '/settings/invoicing' }
                }
              >
                {preview.debtor_account && (preview.debtor_missing === 'iban' || preview.debtor_missing === 'bic')
                  ? t(preview.debtor_missing === 'iban' ? 'debtor_account_missing_iban' : 'debtor_account_missing_bic', {
                      account: payingAccountName(preview.debtor_account),
                    })
                  : t(DEBTOR_MISSING_MESSAGE[preview.debtor_missing ?? 'iban'])}
              </AttnLine>
            )}

            {preview.eligible.length > 0 && (
              <OpenSupplierCreditNotice credits={preview.open_credits} onLeave={() => onOpenChange(false)} disabled={creating} />
            )}
            <LooksPaidLines payments={preview.eligible.map((line) => ({ id: line.id, payee_name: line.supplier_name, amount: line.amount, looks_paid: line.looks_paid }))} />

            {preview.eligible.length > 0 && (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-[13px]">
                  <thead>
                    <tr>
                      <th className={VTH_CLASS}>{t('th_supplier')}</th>
                      <th className={VTH_CLASS}>{t('th_payee')}</th>
                      <th className={VTH_CLASS}>{t('th_reference')}</th>
                      <th className={VTH_CLASS}>{t('th_payment_date')}</th>
                      <th className={cn(VTH_CLASS, 'pr-0 text-right')}>{t('th_amount')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {preview.eligible.map((line) => (
                      <tr key={line.id} className="align-middle">
                        <td className={cn(VTD_CLASS, 'max-w-0 w-1/3')}>
                          <span className="block truncate">{line.supplier_name}</span>
                          <span className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
                            <span className="tabular-nums">{line.invoice_number ?? tInvoices('number_missing')}</span>
                            {line.warnings.map((warning) => (
                              <Badge
                                key={warning}
                                variant={warning === 'already_batched' ? 'warning' : 'outline'}
                                className="px-1.5 py-0 text-xs font-normal"
                              >
                                {t(`warning_${warning}`)}
                              </Badge>
                            ))}
                          </span>
                        </td>
                        <td className={cn(VTD_CLASS, 'whitespace-nowrap tabular-nums')}>
                          {line.payee.label}
                        </td>
                        <td className={cn(VTD_CLASS, 'max-w-[120px] truncate whitespace-nowrap tabular-nums text-muted-foreground')}>
                          {line.reference.value}
                        </td>
                        <td className={cn(VTD_CLASS, 'whitespace-nowrap')}>
                          <Input
                            type="date"
                            value={dates[line.id] ?? line.payment_date}
                            onChange={(e) =>
                              setDates((prev) => ({ ...prev, [line.id]: e.target.value }))
                            }
                            disabled={creating}
                            className="h-8 w-[140px] text-xs tabular-nums"
                          />
                        </td>
                        <td className={cn(VTD_CLASS, 'whitespace-nowrap pr-0 text-right')}>
                          <Input
                            inputMode="decimal"
                            value={amounts[line.id] ?? String(line.amount)}
                            onChange={(e) =>
                              setAmounts((prev) => ({ ...prev, [line.id]: e.target.value }))
                            }
                            disabled={creating}
                            aria-invalid={lineAmount(line) <= 0 || lineAmount(line) > line.amount}
                            className="h-8 w-[110px] text-right text-xs tabular-nums"
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr>
                      <td colSpan={4} className={cn(TOTAL_TD_CLASS, 'text-right text-muted-foreground')}>
                        {t('total_label')}
                      </td>
                      <td className={cn(TOTAL_TD_CLASS, 'whitespace-nowrap pr-0 text-right tabular-nums')}>
                        {formatCurrency(total)}
                      </td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}

            {preview.eligible.length === 0 && (
              <p className="py-2 text-sm text-muted-foreground">{t('none_eligible')}</p>
            )}

            {preview.excluded.length > 0 && (
              <div className="space-y-1 text-xs text-muted-foreground">
                <p className="font-medium text-foreground">{t('excluded_title')}</p>
                {preview.excluded.map((row) => (
                  <p key={row.id}>
                    {invoiceLabelById?.get(row.id) ?? row.id}:{' '}
                    {t(`excluded_reason_${row.reason}`)}
                  </p>
                ))}
                {/* What to do instead, said once for every giro payee a
                    Swedbank ISO 2.0 file cannot carry (crm#1156). */}
                {preview.excluded.some((row) => row.reason === 'swedbank_iso2_giro_payee') && (
                  <p className="pt-1">{t('swedbank_iso2_giro_note')}</p>
                )}
                {preview.excluded.some((row) => row.reason === 'lb_bank_account_payee') && (
                  <p className="pt-1">{t('lb_bank_account_note')}</p>
                )}
              </div>
            )}

            {hasAlreadyBatched && (
              <label className="flex items-start gap-2 text-xs">
                <Checkbox
                  checked={confirmAlreadyBatched}
                  onCheckedChange={(checked) => setConfirmAlreadyBatched(checked === true)}
                  className="mt-0.5"
                />
                <span className="text-muted-foreground">{t('confirm_already_batched')}</span>
              </label>
            )}

            <DialogFooter>
              {failure && <DialogFailure>{failure}</DialogFailure>}
              <Button
                variant="ghost"
                onClick={() => onOpenChange(false)}
                disabled={creating}
              >
                {t('cancel')}
              </Button>
              <Button onClick={handleCreate} disabled={!canCreate} loading={creating}>
                {!creating && <ArrowDownTrayIcon className="h-4 w-4" />}
                {t('create_and_download')}
              </Button>
              {/* The file downloads fine and only fails at the bank if the
                  upload agreement is missing: the precondition, one click
                  away, the same on every file. */}
              <HelpPopover>{t(preview.format === 'bg_lb' ? 'lb_file_note' : 'pain001_agreement_warning')}</HelpPopover>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
