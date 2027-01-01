'use client'

import { useMemo, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Dialog, DialogContent, DialogDescription, DialogFailure, DialogFooter, DialogHeader, DialogTitle, useDialogFailure, DialogConsequence } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { formatCurrency } from '@/lib/utils'
import { approvePaymentOrders, orderInvoiceLabel, payeeLabel, paymentReferenceLabel, PaymentsClientError, type PaymentOrder } from './payments-client'
import { NorthmillTransferReview } from './NorthmillTransferReview'
import { RequestSigningLinkButton } from './RequestSigningLinkDialog'
import { DocumentCheckLine, InvoiceDocumentButton, InvoiceDocumentSheet, PaymentBesideDocument, paymentFromOrder } from './InvoiceDocumentPreview'

interface ApprovePaymentOrdersDialogProps {
  orders: PaymentOrder[]
  onOpenChange: (open: boolean) => void
  onApproved: () => void
  /** Godkänn och be någon annan signera: called with the approved orders when the person chose that. */
  onRequestSignature?: (orders: PaymentOrder[]) => void
}

/** What a confirmation names: the invoice an account was stated on, or the order itself when no invoice is behind it. */
function confirmKey(order: Pick<PaymentOrder, 'id' | 'supplier_invoice_id'>): string {
  return order.supplier_invoice_id ? `invoice:${order.supplier_invoice_id}` : `order:${order.id}`
}

/**
 * Godkänn: attest drafts before anyone signs them (convention 10, confirm up
 * front). An order to an account that is new for the supplier or differs from
 * the supplier card is confirmed one by one; the server refuses the approval
 * without those confirmations. Drafts are often prepared by someone else (an
 * agent, the byrå), so the approver sees each payment's account and reference,
 * and each invoice's document beside the payment: beside it for one order,
 * behind a document icon per row for several.
 */
export function ApprovePaymentOrdersDialog({ orders, onOpenChange, onApproved, onRequestSignature }: ApprovePaymentOrdersDialogProps) {
  const t = useTranslations('bank_payments')
  const tTransfer = useTranslations('northmill_transfers')
  const locale = useLocale() as ErrorLocale
  const [confirmed, setConfirmed] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useDialogFailure()
  const [then, setThen] = useState<'close' | 'request'>('close')
  const [documentKey, setDocumentKey] = useState<string | null>(null)
  const payments = useMemo(() => orders.map(paymentFromOrder), [orders])

  const toConfirm = useMemo(() => orders.filter((o) => o.purpose === 'account_transfer' || o.payee_check === 'new' || o.payee_check === 'changed'), [orders])
  const total = useMemo(() => orders.reduce((sum, o) => sum + Number(o.amount), 0), [orders])
  const allConfirmed = toConfirm.every((o) => confirmed.has(confirmKey(o)))

  /** A new or changed account, confirmed where it is shown: the account appears once. */
  function confirmPayee(order: PaymentOrder) {
    const key = confirmKey(order)
    // A manual payment has no supplier: the sentence names the payee it goes to.
    const text = order.purpose === 'account_transfer'
      ? tTransfer('confirm_transfer')
      : order.payee_source === 'manual'
        ? t('confirm_new_manual_payee', { payee: payeeLabel(order), name: order.payee_name })
        : t(order.payee_check === 'changed' ? 'confirm_changed_payee' : 'confirm_new_payee', { payee: payeeLabel(order) })
    return (
      <label className="flex items-start gap-2 text-[13px]">
        <Checkbox
          className="mt-0.5 border-foreground"
          checked={confirmed.has(key)}
          onCheckedChange={(v) =>
            setConfirmed((prev) => {
              const next = new Set(prev)
              if (v === true) next.add(key)
              else next.delete(key)
              return next
            })
          }
        />
        <span>{text}</span>
      </label>
    )
  }

  async function approve(next: 'close' | 'request' = 'close') {
    setFailure(null)
    setThen(next)
    setBusy(true)
    try {
      // An invoice's account is confirmed by its invoice, a payment without one by its own id.
      const confirmedOrders = toConfirm.filter((o) => confirmed.has(confirmKey(o)))
      const { approved } = await approvePaymentOrders({
        orderIds: orders.map((o) => o.id),
        confirmedPayeeInvoiceIds: confirmedOrders.flatMap((o) => (o.supplier_invoice_id ? [o.supplier_invoice_id] : [])),
        confirmedPayeeOrderIds: confirmedOrders.flatMap((o) => (o.supplier_invoice_id || o.purpose === 'account_transfer' ? [] : [o.id])),
        confirmedTransferDigests: Object.fromEntries(confirmedOrders.flatMap((o) => (o.transfer_snapshot ? [[o.id, o.transfer_snapshot.digest]] : []))),
      })
      onApproved()
      onOpenChange(false)
      if (next === 'request') onRequestSignature?.(orders.filter((o) => approved.includes(o.id)).map((o) => ({ ...o, status: 'approved' as const })))
    } catch (error) {
      const body = error instanceof PaymentsClientError ? error.body : null
      setFailure(`${t('approve_failed_title')}: ${getErrorMessage(body, { locale })}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent
        // One payment sits beside its invoice (document); several are a list (form).
        className="outline-none"
        size={payments.length === 1 ? 'document' : 'form'}
        // Focus starts on the dialog itself, not on the first document icon:
        // Tab reaches the rows from the top.
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          const content = event.currentTarget as HTMLElement
          content.focus()
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('approve_title', { count: orders.length })}</DialogTitle>
          <DialogDescription>{t('approve_description', { total: formatCurrency(total, orders[0]?.currency ?? 'SEK') })}</DialogDescription>
        </DialogHeader>
        {payments.length === 1 ? (
          <>
            {orders[0].transfer_snapshot ? <NorthmillTransferReview plan={orders[0].transfer_snapshot} /> : <PaymentBesideDocument payment={payments[0]} />}
            {orders[0]?.counter_account && (
              <p className="text-xs text-muted-foreground">{t('manual_booked_against', { account: orders[0].counter_account })}</p>
            )}
            {toConfirm.length > 0 && confirmPayee(toConfirm[0])}
          </>
        ) : (
          <ul className="max-h-80 overflow-y-auto text-[13px]">
            {orders.map((o, index) => {
              const needsConfirmation = toConfirm.includes(o)
              const reference = paymentReferenceLabel(o.reference_type, o.reference)
              return (
                <li key={o.id} className="space-y-1 border-b-hairline py-2.5">
                  <div className="flex items-center justify-between gap-3">
                    <span className="min-w-0 truncate">{orderInvoiceLabel(o)}</span>
                    <span className="flex shrink-0 items-center gap-2 tabular-nums">
                      <InvoiceDocumentButton payment={payments[index]} onOpen={setDocumentKey} />
                      {formatCurrency(Number(o.amount), o.currency)}
                    </span>
                  </div>
                  {o.transfer_snapshot && <NorthmillTransferReview plan={o.transfer_snapshot} />}
                  {needsConfirmation ? (
                    <>
                      {confirmPayee(o)}
                      <DocumentCheckLine payment={payments[index]} lead={reference} skipMissing className="pl-6" />
                    </>
                  ) : (
                    <DocumentCheckLine payment={payments[index]} lead={[payeeLabel(o), reference].filter(Boolean).join(' · ')} skipMissing />
                  )}
                  {o.counter_account && <p className="text-xs text-muted-foreground">{t('manual_booked_against', { account: o.counter_account })}</p>}
                </li>
              )
            })}
          </ul>
        )}
        <InvoiceDocumentSheet payment={payments.find((p) => p.key === documentKey) ?? null} onClose={() => setDocumentKey(null)} />
        {/* Three buttons can outgrow one line (a longer count, English): let the footer wrap instead of clipping the first button. */}
        <DialogFooter className="sm:flex-wrap sm:gap-y-2">
          {failure ? (
            <DialogFailure>{failure}</DialogFailure>
          ) : (
            <DialogConsequence>{t('approve_consequence', { count: orders.length })}</DialogConsequence>
          )}
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
            {t('cancel')}
          </Button>
          {onRequestSignature && !orders.some(o => o.provider === 'northmill') && (
            <RequestSigningLinkButton label="approve_and_request" onClick={() => approve('request')} loading={busy && then === 'request'} disabled={busy || !allConfirmed} />
          )}
          <Button onClick={() => approve()} loading={busy && then === 'close'} disabled={busy || !allConfirmed}>
            {t('approve', { count: orders.length })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
