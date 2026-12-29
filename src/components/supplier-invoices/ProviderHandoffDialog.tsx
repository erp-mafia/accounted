'use client'

import { useCallback, useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogFailure, useDialogFailure, DialogConsequence } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { LoadError } from '@/components/ui/empty-state'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { cn, formatCurrency, formatDate } from '@/lib/utils'
import { VTD_CLASS, VTH_CLASS } from '@/components/ui/dry-table'

/**
 * "Skicka till {betaltjänst}": hands supplier invoices over to a connected
 * payment provider, where a person pays them. Nothing is paid or booked here.
 * The preview shows where each invoice would be paid, since the provider pays
 * to what this ledger sends.
 */

const API = '/api/webshop-orders/payment-feeds/supplier-invoices'

/** The reasons that have a sentence; another one reads as the provider not taking the invoice. */
const REASONS = [
  'not_payable',
  'nothing_remaining',
  'credit_note',
  'payee_missing',
  'payee_invalid',
  'payee_abroad_incomplete',
  'payee_unconfirmed',
  'payee_rejected',
  'reference_missing',
  'attest_required',
  'payment_already_booked',
  'auto_debit',
  'not_found',
  'in_bank_payment',
  'in_payment_file',
  'at_payment_provider',
  'same_payment_not_found_at_bank',
  'connection_not_active',
  'bank_entered',
  'amount_changed',
  'store_failed',
  'supplier_refused',
  'payee_refused',
  'payee_differs',
  'invoice_refused',
] as const
type Reason = (typeof REASONS)[number]
const reasonKey = (reason: string): `reason_${Reason}` => `reason_${(REASONS as readonly string[]).includes(reason) ? (reason as Reason) : 'invoice_refused'}`

interface PreviewLine {
  id: string
  supplier_name: string
  invoice_number: string | null
  amount: number
  currency: string
  due_date: string
  payee_label: string
  reference: string
  warnings: Array<'unattested' | 'ocr_invalid'>
}

interface Preview {
  eligible: PreviewLine[]
  excluded: Array<{ id: string; reason: string }>
}

interface SendResult {
  handed_over: string[]
  waiting: string[]
  refused: Array<{ id: string; reason: string }>
}

interface ProviderHandoffDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  provider: { connection_id: string; name: string }
  invoiceIds: string[]
  /** Supplier and invoice number per invoice id, for the invoices that are not sent. */
  invoiceLabelById?: ReadonlyMap<string, string>
  /** Called once any invoice was handed over. */
  onSent: () => void
}

export default function ProviderHandoffDialog({ open, onOpenChange, provider, invoiceIds, invoiceLabelById, onSent }: ProviderHandoffDialogProps) {
  const t = useTranslations('provider_handoff')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const [preview, setPreview] = useState<Preview | null>(null)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  // A failed action says so in the footer (DialogFailure), never in a toast.
  const [dialogFailure, setDialogFailure] = useDialogFailure(open)
  /** Set when some invoices were refused: the dialog then stays open and says which. */
  const [refused, setRefused] = useState<SendResult['refused'] | null>(null)

  const idKey = invoiceIds.join(',')
  const post = useCallback(
    (path: string, ids: string[]) =>
      fetch(`${API}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ connection_id: provider.connection_id, supplier_invoice_ids: ids }),
      }),
    [provider.connection_id],
  )

  const loadPreview = useCallback(async () => {
    setPreview(null)
    setPreviewError(null)
    try {
      const res = await post('/preview', idKey.split(','))
      const body = await res.json()
      if (res.ok) setPreview(body.data as Preview)
      else setPreviewError(getErrorMessage(body, { locale }))
    } catch {
      setPreviewError(getErrorMessage(null, { locale }))
    }
  }, [idKey, locale, post])

  useEffect(() => {
    if (open) void loadPreview()
  }, [open, loadPreview])

  async function send() {
    setDialogFailure(null)
    if (!preview || sending) return
    setSending(true)
    try {
      const res = await post('', preview.eligible.map((line) => line.id))
      const body = await res.json()
      if (!res.ok) {
        setDialogFailure(`${t('send_failed_title')}: ${getErrorMessage(body, { locale })}`)
        // Some may have been stored before the refusal: the list says which.
        onSent()
        return
      }
      const result = body.data as SendResult
      if (result.handed_over.length > 0) toast({ title: t('sent_toast', { count: result.handed_over.length, provider: provider.name }) })
      if (result.waiting.length > 0) toast({ title: t('waiting_toast', { provider: provider.name }) })
      if (result.handed_over.length + result.waiting.length > 0) onSent()
      if (result.refused.length > 0) setRefused(result.refused)
      else onOpenChange(false)
    } catch {
      // The invoices may have been stored before the connection broke: the list says which.
      setDialogFailure(`${t('send_failed_title')}: ${getErrorMessage(null, { locale })}`)
      onSent()
    } finally {
      setSending(false)
    }
  }

  const leftOut = (title: string, rows: ReadonlyArray<{ id: string; reason: string }>) => (
    <div className="text-[13px]">
      <p className="text-muted-foreground">{title}</p>
      <ul className="mt-1 space-y-1">
        {rows.map((row) => (
          <li key={row.id}>
            <span data-ph-mask="">{invoiceLabelById?.get(row.id) ?? row.id}</span>
            <span className="text-muted-foreground">: {t(reasonKey(row.reason), { provider: provider.name })}</span>
          </li>
        ))}
      </ul>
    </div>
  )

  return (
    <Dialog open={open} onOpenChange={(next) => !sending && onOpenChange(next)}>
      <DialogContent size="wide">
        <DialogHeader>
          <DialogTitle>{t('title', { provider: provider.name })}</DialogTitle>
        </DialogHeader>
        {refused ? (
          leftOut(t('refused_title'), refused)
        ) : previewError !== null ? (
          <LoadError title={t('preview_failed_title')} description={previewError} onRetry={() => void loadPreview()} />
        ) : !preview ? (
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
            {preview.eligible.length === 0 ? (
              <p className="py-2 text-sm text-muted-foreground">{t('none_eligible')}</p>
            ) : (
              <>
                <p className="text-[13px] text-muted-foreground">{t('intro', { provider: provider.name })}</p>
                {/* Every part wraps: the account and the amount are what a person checks here, so neither is ever cut off. */}
                <table className="w-full border-collapse text-[13px]">
                  <thead>
                    <tr>
                      <th className={VTH_CLASS}>{t('th_supplier')}</th>
                      <th className={VTH_CLASS}>{t('th_payee')}</th>
                      <th className={cn(VTH_CLASS, 'pr-0 text-right')}>{t('th_amount')}</th>
                    </tr>
                  </thead>
                  <tbody data-ph-mask="">
                    {preview.eligible.map((line) => (
                      <tr key={line.id} className="align-top">
                        <td className={VTD_CLASS}>
                          <span className="block">{line.supplier_name}</span>
                          <span className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
                            {line.invoice_number && <span className="tabular-nums">{line.invoice_number}</span>}
                            {line.warnings.map((warning) => (
                              <Badge key={warning} variant="outline" className="px-1.5 py-0 text-xs font-normal">
                                {t(`warning_${warning}`)}
                              </Badge>
                            ))}
                          </span>
                        </td>
                        <td className={cn(VTD_CLASS, 'tabular-nums')}>
                          <span className="block">{line.payee_label}</span>
                          <span className="block break-words text-xs text-muted-foreground">{t('reference_line', { reference: line.reference })}</span>
                        </td>
                        <td className={cn(VTD_CLASS, 'pr-0 text-right tabular-nums')}>
                          <span className="block">{formatCurrency(line.amount, line.currency)}</span>
                          <span className="block text-xs text-muted-foreground">{t('due_line', { date: formatDate(line.due_date) })}</span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            )}
            {preview.excluded.length > 0 && leftOut(t('excluded_title'), preview.excluded)}
          </div>
        )}
        <DialogFooter>
          {dialogFailure ? (
            <DialogFailure>{dialogFailure}</DialogFailure>
          ) : !refused && preview && preview.eligible.length > 0 ? (
            <DialogConsequence>{t('send_consequence', { provider: provider.name })}</DialogConsequence>
          ) : null}
          {/* A new button once some were refused: the pressed one is gone, and the focus goes to the one that is left. */}
          <Button key={refused ? 'close' : 'cancel'} autoFocus={refused !== null} variant="ghost" disabled={sending} onClick={() => onOpenChange(false)}>
            {refused ? t('close') : t('cancel')}
          </Button>
          {!refused && preview && preview.eligible.length > 0 && (
            <Button loading={sending} disabled={sending} onClick={() => void send()}>
              {t('send', { count: preview.eligible.length })}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
