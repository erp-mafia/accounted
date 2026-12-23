'use client'

import { use, useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import {
  CheckIcon,
  ClipboardDocumentListIcon,
  DocumentTextIcon,
  EnvelopeIcon,
  LockClosedIcon,
  PencilIcon,
  TruckIcon,
} from '@/components/icons'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { DetailSection, DefRow, DefEmpty } from '@/components/ui/detail-section'
import { QUIET_LINK_CLASS, TH_CLASS, TD_CLASS } from '@/components/ui/dry-table'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { DestructiveConfirmDialog, useDestructiveConfirm } from '@/components/ui/destructive-confirm-dialog'
import { DetailPageSkeleton } from '@/components/common/DetailPageSkeleton'
import { AttnLine } from '@/components/ui/attn-line'
import { LoadError, NotFoundState } from '@/components/ui/empty-state'
import { PageHeader } from '@/components/ui/page-header'
import { RecordHeader } from '@/components/ui/record-header'
import { useToast } from '@/components/ui/use-toast'
import { RowFailure } from '@/components/ui/row-failure'
import { useCompany } from '@/contexts/CompanyContext'
import { isInvoicerRole } from '@/lib/auth/invoicer-role'
import { downloadFile, RENDERED_DOWNLOAD_TIMEOUT_MS } from '@/lib/browser/download-file'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { cn, formatCurrency, formatDate, formatRowAmount } from '@/lib/utils'
import RegisterDeliveryDialog from '@/components/sales-orders/RegisterDeliveryDialog'
import CreateInvoiceDialog from '@/components/sales-orders/CreateInvoiceDialog'
import SendOrderConfirmationDialog from '@/components/sales-orders/SendOrderConfirmationDialog'
import {
  DELIVERY_LABEL_KEY,
  INVOICING_LABEL_KEY,
  STATUS_BADGE_VARIANT,
  STATUS_LABEL_KEY,
  formatQty,
} from '@/components/sales-orders/labels'
import type { Invoice, SalesOrder, SalesOrderItem } from '@/types'
import type { SalesOrderSourceDocument } from '@/lib/sales-orders/load'
import { invoiceRowStatus } from '@/lib/invoices/status-display'
import { getDisplayTotal } from '@/lib/bookkeeping/invoice-rounding'
import { useCompanySettings } from '@/lib/reference-data/hooks'
import { salesOrderVat } from '@/lib/sales-orders/vat-statement'
import { getCountryName } from '@/lib/vat/country-codes'

type Transition = 'confirm' | 'cancel' | 'reopen'

const TRANSITION_COPY: Record<
  Transition,
  { title: string; description: string; label: string; toast: string; destructive: boolean }
> = {
  confirm: {
    title: 'confirm_dialog_title',
    description: 'confirm_dialog_description',
    label: 'confirm_dialog_label',
    toast: 'confirmed_toast',
    destructive: false,
  },
  cancel: {
    title: 'cancel_dialog_title',
    description: 'cancel_dialog_description',
    label: 'cancel_dialog_label',
    toast: 'cancelled_toast',
    destructive: true,
  },
  reopen: {
    title: 'reopen_dialog_title',
    description: 'reopen_dialog_description',
    label: 'reopen_dialog_label',
    toast: 'reopened_toast',
    destructive: false,
  },
}

function isTextLine(item: SalesOrderItem): boolean {
  return item.line_type === 'text'
}

export default function SalesOrderDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params)
  const t = useTranslations('sales_order_detail')
  const tList = useTranslations('sales_orders')
  const tInvoices = useTranslations('invoices')
  const tCommon = useTranslations('common')
  const errorLocale = useLocale() as ErrorLocale
  const router = useRouter()
  const { toast } = useToast()
  const { canWrite } = useCanWrite()
  const { role } = useCompany()
  const { dialogProps: deleteDialogProps, confirm: confirmDelete } = useDestructiveConfirm()

  const [order, setOrder] = useState<SalesOrder | null>(null)
  const [isLoading, setIsLoading] = useState(true)
  const [pendingTransition, setPendingTransition] = useState<Transition | null>(null)
  // A failed confirmation PDF is said under its row, where it was asked for.
  const [confirmationPdfFailure, setConfirmationPdfFailure] = useState<string | null>(null)
  const [isDeliveryOpen, setIsDeliveryOpen] = useState(false)
  const [isInvoiceOpen, setIsInvoiceOpen] = useState(false)
  const [isConfirmationOpen, setIsConfirmationOpen] = useState(false)
  const [isDownloadingConfirmation, setIsDownloadingConfirmation] = useState(false)
  // Sent in this visit, but the time could not be saved on the order.
  const [confirmationSentUnrecorded, setConfirmationSentUnrecorded] = useState(false)
  // Invoices created from this order (GET /api/invoices?sales_order_id=).
  const [invoices, setInvoices] = useState<Invoice[]>([])
  // Failed reads say so where their content would be: the order in place of
  // the page, the invoices in their section (description = why).
  const [orderLoadFailed, setOrderLoadFailed] = useState(false)
  // No order under this id: not a failure to retry.
  const [orderNotFound, setOrderNotFound] = useState(false)
  const [invoicesLoadError, setInvoicesLoadError] = useState<string | null>(null)
  // The company's öresavrundning, for an invoice without a choice of its own.
  const { settings: companySettings } = useCompanySettings()

  // The source document (proforma or offert) the order was created from:
  // only its type and number, for the "Skapad från" row. The order's GET
  // carries it (source_document).
  const [sourceDoc, setSourceDoc] = useState<SalesOrderSourceDocument | null>(null)

  const fetchOrder = useCallback(async () => {
    try {
      const res = await fetch(`/api/sales-orders/${id}`)
      if (res.status === 404) {
        setOrderNotFound(true)
        return
      }
      if (!res.ok) throw new Error('load failed')
      const { data } = await res.json()
      setOrder(data as SalesOrder)
      setOrderLoadFailed(false)
      setSourceDoc((data as { source_document?: SalesOrderSourceDocument | null }).source_document ?? null)
    } catch {
      setOrderLoadFailed(true)
    } finally {
      setIsLoading(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id])

  const fetchInvoices = useCallback(async () => {
    try {
      const res = await fetch(`/api/invoices?sales_order_id=${encodeURIComponent(id)}&limit=200`)
      const json = await res.json().catch(() => null)
      if (!res.ok) throw Object.assign(new Error('load failed'), { body: json, status: res.status })
      setInvoices((json?.data ?? []) as Invoice[])
      setInvoicesLoadError(null)
    } catch (err) {
      const e = err as { body?: unknown; status?: number }
      setInvoicesLoadError(getErrorMessage(e.body ?? err, { locale: errorLocale, statusCode: e.status }))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id])

  useEffect(() => {
    void fetchOrder()
    void fetchInvoices()
  }, [fetchOrder, fetchInvoices])

  // Answers why the transition failed, said in its confirm's footer, or null.
  async function runTransition(action: Transition): Promise<string | null> {
    if (!order) return null
    const res = await fetch(`/api/sales-orders/${order.id}/transition`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action }),
    })
    const json = await res.json().catch(() => null)
    if (!res.ok) {
      return `${t('transition_failed_title')}: ${getErrorMessage(json, { locale: errorLocale, statusCode: res.status })}`
    }
    setOrder(json.data as SalesOrder)
    // A reopened order is confirmed, and sent, anew (transitions.ts clears its
    // confirmation_sent_at): an earlier send's unsaved date is not this round's.
    if (action === 'reopen') setConfirmationSentUnrecorded(false)
    toast({ title: t(TRANSITION_COPY[action].toast) })
    setPendingTransition(null)
    return null
  }

  async function downloadConfirmation() {
    if (!order) return
    setIsDownloadingConfirmation(true)
    setConfirmationPdfFailure(null)
    const result = await downloadFile({
      url: `/api/sales-orders/${order.id}/confirmation/pdf`,
      filename: `${order.order_number ?? 'order'}.pdf`,
      preferServerFilename: true,
      locale: errorLocale,
      timeoutMs: RENDERED_DOWNLOAD_TIMEOUT_MS,
    })
    setIsDownloadingConfirmation(false)
    if (!result.ok) {
      setConfirmationPdfFailure(
        `${t('confirmation_pdf_failed_title')}: ${result.reason === 'timeout' ? t('confirmation_pdf_timeout') : result.message}`,
      )
    }
  }

  async function handleDelete() {
    if (!order) return
    const number = order.order_number ?? ''
    await confirmDelete(
      {
        title: t('delete_confirm_title', { number }),
        description: t('delete_confirm_description'),
        confirmLabel: t('delete_confirm_label'),
        variant: 'destructive',
      },
      async () => {
        const res = await fetch(`/api/sales-orders/${order.id}`, { method: 'DELETE' })
        const json = await res.json().catch(() => null)
        if (!res.ok) {
          return `${t('delete_failed_title')}: ${getErrorMessage(json, { locale: errorLocale, statusCode: res.status })}`
        }
        toast({ title: t('deleted_toast') })
        router.push('/sales-orders')
      },
    )
  }

  if (isLoading) return <DetailPageSkeleton />
  if (!order) {
    if (!orderLoadFailed && !orderNotFound) return null
    return (
      <div className="space-y-8">
        <PageHeader title={tList('title')} />
        {orderNotFound ? (
          <NotFoundState title={t('not_found')} backHref="/sales-orders" backLabel={tCommon('back_to_list')} />
        ) : (
        <LoadError
          title={t('load_failed_title')}
          onRetry={() => {
            setIsLoading(true)
            void fetchOrder()
          }}
        />
        )}
      </div>
    )
  }

  const status = order.status
  const number = order.order_number ?? ''
  const badgeVariant = STATUS_BADGE_VARIANT[status]
  const orderVat = order.customer_id ? salesOrderVat(order, order.customer_id) : null
  const canEdit = status === 'draft' || status === 'confirmed'
  const canConfirm = status === 'draft'
  const canDeliver = status === 'confirmed' || status === 'completed'
  const canInvoice = status === 'confirmed'
  // The routes answer for a confirmed order; the Fakturering role does not reach them.
  const canSendConfirmation = status === 'confirmed' && !isInvoicerRole(role)
  const canCancel = status === 'draft' || status === 'confirmed'
  const canReopen = status === 'cancelled'
  const canDelete = status === 'draft' || status === 'cancelled'
  const items = [...(order.items ?? [])].sort((a, b) => a.sort_order - b.sort_order)
  const lockTitle = !canWrite ? t('viewer_disabled_tooltip') : undefined
  const pending = pendingTransition ? TRANSITION_COPY[pendingTransition] : null

  const statusChip = badgeVariant ? (
    <Badge variant={badgeVariant}>{tList(STATUS_LABEL_KEY[status])}</Badge>
  ) : (
    <span className="text-sm text-muted-foreground">{tList(STATUS_LABEL_KEY[status])}</span>
  )

  return (
    <div className="space-y-8 stagger-enter">
      {/* Header: the page-header hooks make it the panel's top bar
          (convention 2), like the invoice and customer detail pages: the
          sidebar says where we are, so there is no back link. */}
      <RecordHeader
        parent={{ label: tList('title'), href: '/sales-orders' }}
        title={number ? t('title', { number }) : t('title_unnumbered')}
        mask
        status={statusChip}
        actions={<>
          {canEdit && (
            <Button size="toolbar" variant="outline" asChild={canWrite} disabled={!canWrite} title={lockTitle}>
              {canWrite ? (
                <Link href={`/sales-orders/${order.id}/edit`}>
                  <PencilIcon className="mr-2 h-4 w-4" />
                  {t('action_edit')}
                </Link>
              ) : (
                <span>
                  <LockClosedIcon className="mr-2 h-4 w-4" />
                  {t('action_edit')}
                </span>
              )}
            </Button>
          )}
          {canSendConfirmation && (
            <Button
              size="toolbar"
              variant="outline"
              onClick={() => setIsConfirmationOpen(true)}
              disabled={!canWrite}
              title={lockTitle}
            >
              {canWrite ? <EnvelopeIcon className="h-4 w-4" /> : <LockClosedIcon className="h-4 w-4" />}
              {t('action_send_confirmation')}
            </Button>
          )}
          {canDeliver && (
            <Button size="toolbar"
              variant={canInvoice ? 'outline' : 'default'}
              onClick={() => setIsDeliveryOpen(true)}
              disabled={!canWrite}
              title={lockTitle}
            >
              {canWrite ? <TruckIcon className="h-4 w-4" /> : <LockClosedIcon className="h-4 w-4" />}
              {t('action_register_delivery')}
            </Button>
          )}
          {canInvoice && (
            <Button size="toolbar" onClick={() => setIsInvoiceOpen(true)} disabled={!canWrite} title={lockTitle}>
              {canWrite ? <DocumentTextIcon className="h-4 w-4" /> : <LockClosedIcon className="h-4 w-4" />}
              {t('action_create_invoice')}
            </Button>
          )}
          {canConfirm && (
            <Button size="toolbar" onClick={() => setPendingTransition('confirm')} disabled={!canWrite} title={lockTitle}>
              {canWrite ? <CheckIcon className="h-4 w-4" /> : <LockClosedIcon className="h-4 w-4" />}
              {t('action_confirm')}
            </Button>
          )}
          {canReopen && (
            <Button size="toolbar" onClick={() => setPendingTransition('reopen')} disabled={!canWrite} title={lockTitle}>
              {canWrite ? <ClipboardDocumentListIcon className="h-4 w-4" /> : <LockClosedIcon className="h-4 w-4" />}
              {t('action_reopen')}
            </Button>
          )}
        </>}
      />

      <DetailSection kicker={t('section_details')}>
        <DefRow label={t('def_customer')}>
          {order.customer ? (
            <Link href={`/customers/${order.customer.id}`} className="hover:underline">
              {order.customer.name}
            </Link>
          ) : (
            <DefEmpty />
          )}
        </DefRow>
        <DefRow label={t('def_order_date')}>
          <span className="tabular-nums">{formatDate(order.order_date)}</span>
        </DefRow>
        <DefRow label={t('def_requested_delivery_date')}>
          {order.requested_delivery_date ? (
            <span className="tabular-nums">{formatDate(order.requested_delivery_date)}</span>
          ) : (
            <DefEmpty />
          )}
        </DefRow>
        {order.last_delivery_date && (
          <DefRow label={t('def_last_delivery_date')}>
            <span className="tabular-nums">{formatDate(order.last_delivery_date)}</span>
          </DefRow>
        )}
        <DefRow label={t('def_delivery')}>
          <span className="text-muted-foreground">
            {tList(DELIVERY_LABEL_KEY[order.delivery_progress ?? 'none'])}
          </span>
        </DefRow>
        <DefRow label={t('def_invoicing')}>
          <span className="text-muted-foreground">
            {tList(INVOICING_LABEL_KEY[order.invoicing_progress ?? 'none'])}
          </span>
        </DefRow>
        {(canSendConfirmation || order.confirmation_sent_at) && (
          <DefRow label={t('def_confirmation')}>
            <span className="text-muted-foreground">
              {confirmationSentUnrecorded
                ? t('confirmation_sent_unrecorded')
                : order.confirmation_sent_at
                  ? t('confirmation_sent_on', { date: formatDate(order.confirmation_sent_at) })
                  : t('confirmation_not_sent')}
            </span>
            {canSendConfirmation && (
              <>
                {' · '}
                <button
                  type="button"
                  className={QUIET_LINK_CLASS}
                  onClick={() => void downloadConfirmation()}
                  disabled={isDownloadingConfirmation}
                >
                  {t('confirmation_download_pdf')}
                </button>
              </>
            )}
            <RowFailure className="mt-1">{confirmationPdfFailure}</RowFailure>
          </DefRow>
        )}
        <DefRow label={t('def_currency')}>{order.currency}</DefRow>
        {order.your_reference && <DefRow label={t('def_your_reference')}>{order.your_reference}</DefRow>}
        {order.our_reference && <DefRow label={t('def_our_reference')}>{order.our_reference}</DefRow>}
        {order.invoice_marking?.trim() && (
          <DefRow label={t('def_invoice_marking')}>{order.invoice_marking.trim()}</DefRow>
        )}
        {orderVat?.kind === 'stated' && orderVat.pair.delivery_country && (
          <DefRow label={t('def_goods_destination')}>
            {getCountryName(orderVat.pair.delivery_country, errorLocale === 'en' ? 'en' : 'sv')}
          </DefRow>
        )}
        {order.source_invoice_id && (
          <DefRow label={t('def_source_invoice')}>
            <Link href={`/invoices/${order.source_invoice_id}`} className="hover:underline">
              {sourceDoc?.document_type === 'quote'
                ? t('source_quote', { number: sourceDoc.invoice_number ?? '' })
                : t('source_proforma')}
            </Link>
          </DefRow>
        )}
        {order.notes && (
          <DefRow label={t('def_notes')}>
            <span className="whitespace-pre-wrap">{order.notes}</span>
          </DefRow>
        )}
      </DetailSection>

      <DetailSection kicker={t('section_lines')}>
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-[13px]">
            <thead>
              <tr>
                <th className={cn(TH_CLASS, 'pl-0')}>{t('th_description')}</th>
                <th className={cn(TH_CLASS, 'text-right')}>{t('th_quantity')}</th>
                <th className={cn(TH_CLASS, 'text-right')}>{t('th_delivered')}</th>
                <th className={cn(TH_CLASS, 'text-right')}>{t('th_invoiced')}</th>
                <th className={cn(TH_CLASS, 'text-right')}>{t('th_remaining')}</th>
                <th className={cn(TH_CLASS, 'hidden text-right md:table-cell')}>{t('th_unit_price')}</th>
                <th className={cn(TH_CLASS, 'hidden text-right md:table-cell')}>{t('th_discount')}</th>
                <th className={cn(TH_CLASS, 'hidden text-right md:table-cell')}>{t('th_vat')}</th>
                <th className={cn(TH_CLASS, 'pr-0 text-right')}>{t('th_amount')}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) =>
                isTextLine(item) ? (
                  <tr key={item.id}>
                    <td colSpan={9} className={cn(TD_CLASS, 'pl-0 pr-0 text-muted-foreground')}>
                      {item.description || ' '}
                    </td>
                  </tr>
                ) : (
                  <tr key={item.id}>
                    <td className={cn(TD_CLASS, 'pl-0')}>{item.description}</td>
                    <td className={cn(TD_CLASS, 'whitespace-nowrap text-right tabular-nums')}>
                      {formatQty(item.quantity)} {item.unit}
                    </td>
                    <td className={cn(TD_CLASS, 'whitespace-nowrap text-right tabular-nums text-muted-foreground')}>
                      {formatQty(item.delivered_qty)}
                    </td>
                    <td className={cn(TD_CLASS, 'whitespace-nowrap text-right tabular-nums text-muted-foreground')}>
                      {formatQty(item.invoiced_qty ?? 0)}
                    </td>
                    <td className={cn(TD_CLASS, 'whitespace-nowrap text-right tabular-nums')}>
                      {formatQty(item.remaining_qty ?? Math.max(0, item.quantity - (item.invoiced_qty ?? 0)))}
                    </td>
                    <td className={cn(TD_CLASS, 'hidden whitespace-nowrap text-right tabular-nums md:table-cell')}>
                      {formatRowAmount(item.unit_price, order.currency)}
                    </td>
                    <td className={cn(TD_CLASS, 'hidden whitespace-nowrap text-right tabular-nums text-muted-foreground md:table-cell')}>
                      {item.discount_percent > 0 ? `${formatQty(item.discount_percent)} %` : ''}
                    </td>
                    <td className={cn(TD_CLASS, 'hidden whitespace-nowrap text-right tabular-nums text-muted-foreground md:table-cell')}>
                      {formatQty(item.vat_rate)} %
                    </td>
                    <td className={cn(TD_CLASS, 'whitespace-nowrap pr-0 text-right tabular-nums')}>
                      {formatRowAmount(item.line_total, order.currency)}
                    </td>
                  </tr>
                ),
              )}
            </tbody>
          </table>
        </div>

        <div className="mt-6 ml-auto w-full max-w-xs space-y-1 text-sm">
          <div className="flex justify-between">
            <span className="text-muted-foreground">{t('subtotal')}</span>
            <span className="tabular-nums">{formatCurrency(order.subtotal, order.currency)}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-muted-foreground">{t('vat')}</span>
            <span className="tabular-nums">{formatCurrency(order.vat_amount, order.currency)}</span>
          </div>
          <div className="flex justify-between border-t-hairline pt-2">
            <span>{t('total')}</span>
            <span className="font-display text-xl tabular-nums">{formatCurrency(order.total, order.currency)}</span>
          </div>
        </div>
      </DetailSection>

      {invoicesLoadError && invoices.length === 0 && (
        <DetailSection kicker={t('section_invoices')}>
          <LoadError
            title={t('invoices_load_failed_title')}
            description={invoicesLoadError}
            onRetry={() => void fetchInvoices()}
          />
        </DetailSection>
      )}

      {invoices.length > 0 && (
        <DetailSection kicker={t('section_invoices')}>
          {invoicesLoadError && (
            <AttnLine className="mb-2" action={{ label: tCommon('retry'), onClick: () => void fetchInvoices() }}>
              {tCommon('refresh_failed')}
            </AttnLine>
          )}
          <table className="w-full border-collapse text-[13px]">
            <thead>
              <tr>
                <th className={cn(TH_CLASS, 'pl-0')}>{t('th_invoice_number')}</th>
                <th className={TH_CLASS}>{t('th_invoice_status')}</th>
                <th className={cn(TH_CLASS, 'pr-0 text-right')}>{t('th_invoice_total')}</th>
              </tr>
            </thead>
            <tbody>
              {invoices.map((invoice) => {
                // The same status line as the invoice list (lib/invoices/status-display.ts):
                // overdue follows the due date, a credit note and an unsent number say so.
                const statusDisplay = invoiceRowStatus(invoice)
                const statusValues =
                  statusDisplay.values && 'date' in statusDisplay.values
                    ? { date: formatDate(statusDisplay.values.date) }
                    : statusDisplay.values
                const variant = statusDisplay.chip ?? undefined
                const label = statusDisplay.labelKey ? tInvoices(statusDisplay.labelKey, statusValues) : invoice.status
                // The amount the invoice list prints (lib/bookkeeping/invoice-rounding.ts): öresavrundning applied.
                const displayedTotal = getDisplayTotal(
                  { total: Number(invoice.total), currency: invoice.currency, ore_rounding: invoice.ore_rounding },
                  companySettings,
                ).displayed
                return (
                  <tr key={invoice.id} className="transition-colors duration-150 hover:bg-secondary/35">
                    <td className={cn(TD_CLASS, 'pl-0 tabular-nums')}>
                      <Link href={`/invoices/${invoice.id}`} className="hover:underline">
                        {invoice.invoice_number ?? t('invoice_draft_label')}
                      </Link>
                    </td>
                    <td className={cn(TD_CLASS, 'whitespace-nowrap')}>
                      {variant ? (
                        <Badge variant={variant} className="font-normal">{label}</Badge>
                      ) : (
                        <span className="text-muted-foreground">{label}</span>
                      )}
                    </td>
                    <td className={cn(TD_CLASS, 'whitespace-nowrap pr-0 text-right tabular-nums')}>
                      {formatRowAmount(displayedTotal, invoice.currency)}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </DetailSection>
      )}

      {(canCancel || canDelete) && canWrite && (
        <div className="flex flex-wrap items-center justify-end gap-1">
          {canCancel && (
            <Button
              variant="ghost"
              onClick={() => setPendingTransition('cancel')}
              className="text-muted-foreground hover:text-destructive"
            >
              {t('action_cancel')}
            </Button>
          )}
          {canDelete && (
            <Button
              variant="ghost"
              onClick={handleDelete}
              className="text-muted-foreground hover:text-destructive"
            >
              {t('action_delete')}
            </Button>
          )}
        </div>
      )}

      {pending && pendingTransition && (
        <ConfirmDialog
          open
          onOpenChange={(open) => !open && setPendingTransition(null)}
          title={t(pending.title, { number })}
          description={t(pending.description)}
          confirmLabel={t(pending.label)}
          cancelLabel={tCommon('cancel')}
          destructive={pending.destructive}
          onConfirm={() => runTransition(pendingTransition)}
        />
      )}

      <RegisterDeliveryDialog
        open={isDeliveryOpen}
        onOpenChange={setIsDeliveryOpen}
        order={order}
        onRegistered={setOrder}
      />
      <CreateInvoiceDialog
        open={isInvoiceOpen}
        onOpenChange={setIsInvoiceOpen}
        order={order}
        onCreated={(next) => {
          setOrder(next)
          void fetchInvoices()
        }}
      />
      <SendOrderConfirmationDialog
        open={isConfirmationOpen}
        onOpenChange={setIsConfirmationOpen}
        order={order}
        onSent={(sentAt) => {
          setConfirmationSentUnrecorded(!sentAt)
          if (sentAt) setOrder((current) => current && { ...current, confirmation_sent_at: sentAt })
        }}
      />
      <DestructiveConfirmDialog {...deleteDialogProps} />
    </div>
  )
}
