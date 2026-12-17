'use client'

import type { ReactNode } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { DefRow } from '@/components/ui/detail-section'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { useCashAccounts } from '@/lib/reference-data/hooks'
import { cashAccountKontoLabel } from '@/lib/cash-accounts/labels'
import { formatCurrency, formatDate } from '@/lib/utils'
import { orderInvoiceLabel, payeeLabel, paymentOrderDay, type PaymentOrder } from './payments-client'

/** The account the money goes to; an own transfer names its mapped account. Null when the bank gave none. */
export function payeeAccountLabel(order: PaymentOrder): string | null {
  if (order.payee_type !== 'own_account') return payeeLabel(order) || null
  const to = order.transfer_snapshot?.to
  if (!to) return null
  return [to.name, to.clearing && to.account ? `${to.clearing} ${to.account}` : to.native_ocr].filter(Boolean).join(', ')
}

/** One payment, as the list row cannot show it: where the money goes, from where, and what can be done about it. */
export function PaymentOrderDetailsDialog({ order, status, actions, onClose }: {
  order: PaymentOrder; status: ReactNode; actions?: ReactNode; onClose: () => void
}) {
  const t = useTranslations('northmill_signing'), tTransfer = useTranslations('northmill_transfers')
  const { cashAccounts } = useCashAccounts()
  const from = cashAccounts.find(row => row.id === order.cash_account_id)
  const fromLabel = from ? cashAccountKontoLabel(from) : null
  const fromName = from && fromLabel ? (fromLabel.includes(from.ledger_account) ? fromLabel : `${fromLabel} (${from.ledger_account})`) : order.transfer_snapshot?.from.name
  const day = paymentOrderDay(order), payout = order.transfer_snapshot?.payout_type, account = payeeAccountLabel(order)
  return <Dialog open onOpenChange={open => { if (!open) onClose() }}><DialogContent>
    <DialogHeader><DialogTitle>{orderInvoiceLabel(order)}</DialogTitle>
      <DialogDescription>{formatCurrency(Number(order.amount), order.currency)}</DialogDescription></DialogHeader>
    <div>
      <DefRow label={t('detail_to')}>{order.payee_name}</DefRow>
      <DefRow label={t('detail_to_account')}>{account ? <span className="tabular-nums">{account}</span> : <span className="text-muted-foreground">{t('detail_unknown_account')}</span>}</DefRow>
      {fromName && <DefRow label={t('detail_from')}>{fromName}</DefRow>}
      {day && <DefRow label={t('detail_date')}>{formatDate(day)}</DefRow>}
      <DefRow label={t('detail_status')}>{status}</DefRow>
      <DefRow label={t(order.reference_type === 'ocr' ? 'detail_ocr' : 'detail_message')}><span className="break-words">{order.reference}</span></DefRow>
      {order.transfer_snapshot?.own_note && <DefRow label={tTransfer('own_note')}>{order.transfer_snapshot.own_note}</DefRow>}
      {payout && <DefRow label={t('detail_type')}>{tTransfer(`payout_${payout}`)}</DefRow>}
      {order.supplier_invoice_id && <DefRow label={t('detail_invoice')}>
        <Link href={`/supplier-invoices/${order.supplier_invoice_id}`} className={QUIET_LINK_CLASS}>{orderInvoiceLabel(order)}</Link>
      </DefRow>}
      {order.made_at_bank && <DefRow label={t('detail_origin')}>{t('detail_at_bank')}</DefRow>}
    </div>
    <div className="flex flex-wrap gap-2">
      <Button variant="outline" onClick={onClose}>{t('close')}</Button>
      {actions}
    </div>
  </DialogContent></Dialog>
}
