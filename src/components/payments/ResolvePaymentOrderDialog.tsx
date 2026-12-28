'use client'

import { useEffect, useState, type ReactNode } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Dialog, DialogContent, DialogDescription, DialogFailure, DialogFooter, DialogHeader, DialogTitle, useDialogFailure } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { cn, formatCurrency, formatDate } from '@/lib/utils'
import { FIELD_CLASS, FIELD_LINE_CLASS } from '@/components/ui/field-classes'
import {
  fetchSupplierInvoicePayments,
  orderInvoiceLabel,
  PaymentsClientError,
  resolvePaymentOrder,
  type PaymentOrder,
  type SupplierInvoicePaymentRow,
} from './payments-client'

interface ResolvePaymentOrderDialogProps {
  order: PaymentOrder
  onOpenChange: (open: boolean) => void
  /** Reads the payments again: after an answer, and after one that was refused, for it may have moved meanwhile. */
  onResolved: () => void
}

type Choice = 'at_bank' | 'not_at_bank' | 'paid'

/** One answer to choose, with what it does. */
function ResolutionChoice({ checked, onChoose, label, hint, children }: { checked: boolean; onChoose: () => void; label: string; hint: string; children?: ReactNode }) {
  return (
    <label className="flex items-start gap-3 rounded-lg p-4 bg-control shadow-raised">
      <input type="radio" name="resolution" className="mt-1 h-4 w-4 shrink-0 accent-foreground" checked={checked} onChange={onChoose} />
      <span className="min-w-0 flex-1">
        <span className="block">{label}</span>
        <span className="block text-xs text-muted-foreground">{hint}</span>
        {children}
      </span>
    </label>
  )
}

/**
 * A person settles a payment the bank cannot settle: the bank's answer was
 * lost when the payment was created (outcome unknown), or the bank does not
 * find the payment it was given (not_found_at_bank), which has probably left
 * all the same. Explicit answers, each confirmed: the payment is not at the
 * bank (checked in the online bank), the online bank shows it (only of one the
 * bank was given), or the bank paid it and the debit is already booked on the
 * invoice (pick that payment row). Session only, never an agent:
 * lib/payments/orders/lifecycle.ts resolvePaymentOrder.
 */
export function ResolvePaymentOrderDialog({ order, onOpenChange, onResolved }: ResolvePaymentOrderDialogProps) {
  const t = useTranslations('bank_payments')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const [choice, setChoice] = useState<Choice | null>(null)
  const [payments, setPayments] = useState<SupplierInvoicePaymentRow[] | null>(null)
  const [paymentId, setPaymentId] = useState<string>('')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useDialogFailure()

  const lost = order.not_found_at_bank === true
  const invoiceId = order.supplier_invoice_id
  useEffect(() => {
    if (!invoiceId) {
      setPayments([])
      return
    }
    let cancelled = false
    fetchSupplierInvoicePayments(invoiceId)
      .then((rows) => {
        if (cancelled) return
        setPayments(rows)
        if (rows.length === 1) setPaymentId(rows[0]!.id)
      })
      .catch(() => {
        if (!cancelled) setPayments([])
      })
    return () => {
      cancelled = true
    }
  }, [invoiceId])

  async function resolve() {
    setFailure(null)
    if (!choice) return
    setBusy(true)
    try {
      await resolvePaymentOrder(
        order.id,
        choice === 'paid'
          ? { resolution: 'paid', supplier_invoice_payment_id: paymentId }
          : choice === 'at_bank'
            ? { resolution: 'at_bank' }
            : lost
              ? { resolution: 'not_at_bank', checked_online_bank: true }
              : { resolution: 'not_at_bank' },
      )
      toast({ title: t('resolved_toast') })
      onResolved()
      onOpenChange(false)
    } catch (error) {
      const body = error instanceof PaymentsClientError ? error.body : null
      setFailure(`${t('resolve_failed_title')}: ${getErrorMessage(body, { locale })}`)
      onResolved()
    } finally {
      setBusy(false)
    }
  }

  const canResolve = choice === 'paid' ? Boolean(paymentId) : choice !== null
  const payment = { label: orderInvoiceLabel(order), amount: formatCurrency(Number(order.amount), order.currency) }

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t(lost ? 'resolve_lost_title' : 'resolve_title')}</DialogTitle>
          <DialogDescription>
            {lost ? t('resolve_lost_description', { ...payment, date: formatDate(order.requested_execution_date) }) : t('resolve_description', payment)}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 text-[13px]">
          {lost && (
            <ResolutionChoice
              checked={choice === 'at_bank'}
              onChoose={() => setChoice('at_bank')}
              label={t('resolve_at_bank')}
              // One that waits for the second signature is unsigned there as it should be, unless nobody may give it.
              hint={t(order.status === 'awaiting_second_signer' && !order.second_signature_let_go ? 'resolve_at_bank_hint_second_signature' : 'resolve_at_bank_hint')}
            />
          )}
          <ResolutionChoice
            checked={choice === 'not_at_bank'}
            onChoose={() => setChoice('not_at_bank')}
            label={t(lost ? 'resolve_looked_not_at_bank' : 'resolve_not_at_bank')}
            hint={t(lost ? 'resolve_looked_not_at_bank_hint' : 'resolve_not_at_bank_hint')}
          />
          {/* Paid is told by the invoice's booked payment: of one the bank does not find, only an invoice's. */}
          {(!lost || invoiceId) && (
            <ResolutionChoice checked={choice === 'paid'} onChoose={() => setChoice('paid')} label={t('resolve_paid')} hint={t('resolve_paid_hint')}>
              {choice === 'paid' &&
                (payments === null ? (
                  <Skeleton className="mt-3 h-9 w-full" />
                ) : payments.length === 0 ? (
                  <span className="mt-3 block text-xs text-attn">{t('resolve_no_payment_rows')}</span>
                ) : (
                  <select
                    className={cn(FIELD_CLASS, FIELD_LINE_CLASS, 'mt-3')}
                    value={paymentId}
                    onChange={(e) => setPaymentId(e.target.value)}
                  >
                    <option value="">{t('resolve_pick_payment')}</option>
                    {payments.map((p) => (
                      <option key={p.id} value={p.id}>
                        {`${formatDate(p.payment_date)} ${formatCurrency(Number(p.amount), p.currency)}`}
                      </option>
                    ))}
                  </select>
                ))}
            </ResolutionChoice>
          )}
        </div>
        <DialogFooter>
          {failure && <DialogFailure>{failure}</DialogFailure>}
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
            {t('cancel')}
          </Button>
          <Button onClick={resolve} loading={busy} disabled={!canResolve}>
            {t('resolve_confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
