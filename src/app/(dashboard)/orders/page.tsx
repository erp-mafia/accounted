'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import dynamic from 'next/dynamic'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { EllipsisHorizontalIcon, ShoppingCartIcon } from '@/components/icons'
import { PageHeader } from '@/components/ui/page-header'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { BulkSelectionBar } from '@/components/ui/bulk-selection-bar'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { BrandLogos } from '@/components/ui/brand-logos'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { TableSkeleton } from '@/components/ui/table-skeleton'
import { useToast } from '@/components/ui/use-toast'
import { ToastAction } from '@/components/ui/toast'
import { ContextPicker } from '@/components/common/ContextPicker'
import { TH_CLASS, TD_CLASS, RowSelectCheckbox, HOVER_REVEAL_CLASS } from '@/components/ui/dry-table'
import { useBulkSelection } from '@/lib/hooks/use-bulk-selection'
import { cn, formatDate, formatRowAmount } from '@/lib/utils'
import { BUTTON_LABEL_CLASS } from '@/components/transactions/list-widths'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { getCountryName } from '@/lib/vat/country-codes'
import {
  isCancelledWithoutRefund,
  isHideable,
  isMarkable,
  isVoidable,
  isVoidOutdated,
  webshopOrderBookingStatus,
} from '@/lib/webshop-orders/booking-status'
import { ENABLED_EXTENSION_IDS } from '@/lib/extensions/_generated/enabled-extensions'
import type { WebshopOrder, WebshopStoreSettings } from '@/types'

/** What "Anslut webbutik" connects, by its logos: the shop platforms whose extension is on. */
const SHOP_LOGOS = [
  { extension: 'shopify', src: '/logos/shopify-logo.svg', height: 24 },
  { extension: 'woocommerce', src: '/logos/woocommerce-logo.svg', height: 24 },
].filter((logo) => ENABLED_EXTENSION_IDS.has(logo.extension))

const OrderBookingDialog = dynamic(() => import('@/components/orders/OrderBookingDialog'), {
  ssr: false,
})
const CreateInvoiceFromOrderDialog = dynamic(
  () => import('@/components/orders/CreateInvoiceFromOrderDialog'),
  { ssr: false },
)
const MarkOrderBookedDialog = dynamic(
  () => import('@/components/orders/MarkOrderBookedDialog'),
  { ssr: false },
)
const BulkOrderBookingDialog = dynamic(
  () => import('@/components/orders/BulkOrderBookingDialog'),
  { ssr: false },
)

/** A row of GET /api/webshop-orders: the order and whether a storno released it. */
type OrderListRow = WebshopOrder & { booking_released?: boolean }

/**
 * Where a row's verifikat leaves it. A storno releases the order from the
 * verifikat it names (booking_released, isWebshopBookingReleased): it is not
 * booked and books again with Granska och bokför, while Skapa faktura, Skapa
 * kontantfaktura, the mark and the void (isVoidable) stay closed as long as it
 * names one, since deleting the storno posts that verifikat again.
 */
function bookingOf(order: OrderListRow): { booked: boolean; namesVerifikat: boolean } {
  return {
    booked: webshopOrderBookingStatus(order, { released: order.booking_released === true }) === 'booked',
    namesVerifikat: order.journal_entry_id !== null,
  }
}

/**
 * A row can join the booking sweep exactly when its own Granska och bokför
 * button would render: unbooked, uninvoiced, not marked as booked outside the
 * integration, and either a refund or a paid order. Legacy-overlap rows stay
 * selectable on purpose: the server guard decides and the per-order failure
 * report explains (no dead-end soft guard). An order the store cancelled
 * without a refund is left out: the sweep refuses it, and its row offers
 * Markera som makulerad instead (booking it sits in its menu). A hidden row
 * (Dölj) books nothing until it is shown again.
 */
function isBulkBookable(order: OrderListRow, canWrite: boolean): boolean {
  return (
    canWrite &&
    !bookingOf(order).booked &&
    order.invoice_id === null &&
    order.manually_booked_at === null &&
    order.hidden_at === null &&
    (order.row_type === 'refund' || order.is_paid) &&
    !isCancelledWithoutRefund(order)
  )
}

/**
 * Markera som bokförd, on a row and on the selection. It also takes rows that
 * do not book from here: an unpaid order, one the store cancelled.
 */
function canMark(order: OrderListRow, canWrite: boolean): boolean {
  return canWrite && isMarkable(order)
}

interface StoreFacet {
  platform: string
  store_scope: string
  store_label: string | null
}

type StatusTab = 'all' | 'unpaid' | 'paid' | 'refunds' | 'booked' | 'hidden'

const PAGE_SIZE = 50

/** Server-side query params per status tab (pagination stays correct). */
function tabQuery(tab: StatusTab): string {
  switch (tab) {
    case 'unpaid':
      return '&paid=unpaid'
    case 'paid':
      return '&paid=paid&booked=unbooked'
    case 'refunds':
      return '&row_type=refund'
    case 'booked':
      return '&booked=booked'
    // Hidden rows (Dölj, or the store's Bokförs inte här for the payment
    // method) show only here; every other tab leaves them out.
    case 'hidden':
      return '&hidden=only'
    default:
      return ''
  }
}

export default function OrdersPage() {
  const t = useTranslations('webshop_orders')
  const tCommon = useTranslations('common')
  const tNav = useTranslations('nav')
  const errorLocale = useLocale() as ErrorLocale
  const { canWrite } = useCanWrite()
  const { toast } = useToast()
  const [rows, setRows] = useState<OrderListRow[]>([])
  const [stores, setStores] = useState<StoreFacet[]>([])
  const [settings, setSettings] = useState<WebshopStoreSettings[]>([])
  const [count, setCount] = useState(0)
  const [loading, setLoading] = useState(true)
  // A transient fetch failure must not render as "no orders" with a connect
  // CTA (review finding): failure gets its own retry state.
  const [loadFailed, setLoadFailed] = useState(false)
  const [tab, setTab] = useState<StatusTab>('all')
  const [storeScope, setStoreScope] = useState<string | null>(null)
  const [page, setPage] = useState(0)
  const [bookingOrder, setBookingOrder] = useState<WebshopOrder | null>(null)
  const [invoicingOrder, setInvoicingOrder] = useState<WebshopOrder | null>(null)
  // Skapa kontantfaktura (crm#2322) opens the same dialog for a cash invoice.
  const [invoicingPaid, setInvoicingPaid] = useState(false)
  // Markera som bokförd: one row from its menu, or the selection. A snapshot
  // like bulkOrders below, since the dialog may stay open on its report.
  const [markingOrders, setMarkingOrders] = useState<WebshopOrder[] | null>(null)
  // Snapshot of the selection the bulk dialog opened with: the list refresh
  // after a partial failure clears the live selection, but the dialog must
  // keep showing its per-order report.
  const [bulkOrders, setBulkOrders] = useState<WebshopOrder[] | null>(null)

  // A response is applied only while its request is the latest: one that
  // arrives after a filter change must not fill or turn the new view's page.
  const requestSeq = useRef(0)
  const load = useCallback(async () => {
    const seq = ++requestSeq.current
    setLoading(true)
    try {
      const storeParam = storeScope ? `&store_scope=${encodeURIComponent(storeScope)}` : ''
      const res = await fetch(
        `/api/webshop-orders?limit=${PAGE_SIZE}&offset=${page * PAGE_SIZE}${tabQuery(tab)}${storeParam}`,
      )
      if (!res.ok) throw new Error(`list failed: ${res.status}`)
      const json = (await res.json()) as {
        data: OrderListRow[]
        count: number | null
        stores: StoreFacet[]
      }
      if (seq !== requestSeq.current) return
      // A bulk action emptied the last page: show the last one that still
      // holds orders, not "no orders in this view".
      if (json.data.length === 0 && page > 0) {
        setPage(Math.max(0, Math.min(page, Math.ceil((json.count ?? 0) / PAGE_SIZE)) - 1))
        return
      }
      setRows(json.data)
      setCount(json.count ?? json.data.length)
      setStores(json.stores)
      setLoadFailed(false)
    } catch {
      if (seq !== requestSeq.current) return
      setRows([])
      setCount(0)
      setLoadFailed(true)
    } finally {
      if (seq === requestSeq.current) setLoading(false)
    }
  }, [tab, storeScope, page])

  useEffect(() => {
    void load()
  }, [load])
  // The list the page shows now: an action that finishes after a filter
  // change refreshes the new filter, not the one it started under.
  // An order action that failed says so in a row under the order (RowFailure), never in a toast.
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()
  const loadRef = useRef(load)
  useEffect(() => {
    loadRef.current = load
  }, [load])

  useEffect(() => {
    fetch('/api/webshop-orders/settings')
      .then((r) => (r.ok ? r.json() : { data: [] }))
      .then((json: { data: WebshopStoreSettings[] }) => setSettings(json.data ?? []))
      .catch(() => setSettings([]))
  }, [])

  const visibleRows = rows

  const multiStore = stores.length > 1
  const activeStore = stores.find((s) => s.store_scope === storeScope) ?? null
  const storeItems = [
    { id: 'all', label: t('all_stores') },
    ...stores.map((s) => ({ id: s.store_scope, label: s.store_label || s.store_scope })),
  ]

  const settingsFor = useCallback(
    (order: WebshopOrder) =>
      settings.find(
        (s) => s.platform === order.platform && s.store_scope === order.store_scope,
      ) ?? null,
    [settings],
  )

  // Undo a manual "booked outside the integration" mark: no accounting
  // objects were created, so this simply returns the row to the to-book list.
  const unmarkOrder = useCallback(
    async (order: WebshopOrder) => {
      clearRowFailure()
      try {
        const res = await fetch(`/api/webshop-orders/${order.id}/mark-booked`, {
          method: 'DELETE',
        })
        const json = await res.json()
        if (!res.ok || json.error) {
          failRow(order.id, `${t('unmark_failed')}: ${getErrorMessage(json, { context: 'transaction', statusCode: res.status, locale: errorLocale })}`)
          return
        }
        void loadRef.current()
      } catch {
        failRow(order.id, t('unmark_failed'))
      }
    },
    [t, errorLocale, failRow, clearRowFailure],
  )

  // Markera som makulerad: an order the store cancelled leaves Att bokföra
  // without a verifikat. Undone like the booked mark (unmarkOrder).
  const voidOrder = useCallback(
    async (order: WebshopOrder) => {
      clearRowFailure()
      try {
        const res = await fetch(`/api/webshop-orders/${order.id}/mark-booked`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ voided: true }),
        })
        const json = await res.json().catch(() => null)
        if (!res.ok || json?.error) {
          failRow(order.id, `${t('void_failed')}: ${getErrorMessage(json, { context: 'transaction', statusCode: res.status, locale: errorLocale })}`)
          return
        }
        toast({ title: t('void_done', { number: order.order_number }) })
        void loadRef.current()
      } catch {
        failRow(order.id, t('void_failed'))
      }
    },
    [t, toast, errorLocale, failRow, clearRowFailure],
  )

  // Dölj and Visa igen: one write, answered false after its failure toast.
  const writeHidden = useCallback(
    async (order: WebshopOrder, hidden: boolean): Promise<boolean> => {
      const failedTitle = hidden ? t('hide_failed') : t('unhide_failed')
      clearRowFailure()
      try {
        const res = await fetch(`/api/webshop-orders/${order.id}/hidden`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ hidden }),
        })
        const json = await res.json().catch(() => null)
        if (!res.ok || json?.error) {
          failRow(order.id, `${failedTitle}: ${getErrorMessage(json, { context: 'transaction', statusCode: res.status, locale: errorLocale })}`)
          return false
        }
        return true
      } catch {
        failRow(order.id, failedTitle)
        return false
      }
    },
    [t, errorLocale, failRow, clearRowFailure],
  )

  // Dölj: an order that is never booked (a test order, one the customer
  // cancelled) leaves Att bokföra without a verifikat or a mark, and moves to
  // the Dolda tab, where Visa igen brings it back. The row is not deleted:
  // the store sync would fetch it again. Ångra on the toast turns it back.
  const setOrderHidden = useCallback(
    async (order: WebshopOrder, hidden: boolean) => {
      if (!(await writeHidden(order, hidden))) return
      toast({
        title: hidden
          ? t('hide_done', { number: order.order_number })
          : t('unhide_done', { number: order.order_number }),
        action: (
          <ToastAction
            altText={tCommon('undo')}
            onClick={() => {
              void writeHidden(order, !hidden).then((undone) => {
                if (undone) void loadRef.current()
              })
            }}
          >
            {tCommon('undo')}
          </ToastAction>
        ),
      })
      void loadRef.current()
    },
    [writeHidden, t, tCommon, toast],
  )

  // A booked order whose verifikat lacks its orderunderlag (archiving never
  // fails a booking) gets it here. Idempotent: a verifikat that already has
  // one answers already_attached and nothing is filed twice.
  const createUnderlag = useCallback(
    async (order: WebshopOrder) => {
      clearRowFailure()
      try {
        const res = await fetch(`/api/webshop-orders/${order.id}/underlag`, { method: 'POST' })
        const json = (await res.json().catch(() => null)) as {
          data?: { already_attached: boolean }
        } | null
        if (!res.ok || !json?.data) {
          failRow(order.id, `${t('underlag_create_failed')}: ${getErrorMessage(json, { context: 'transaction', statusCode: res.status, locale: errorLocale })}`)
          return
        }
        toast({
          title: json.data.already_attached ? t('underlag_already_attached') : t('underlag_attached'),
        })
      } catch {
        failRow(order.id, t('underlag_create_failed'))
      }
    },
    [t, toast, errorLocale, failRow, clearRowFailure],
  )

  // Every row a bulk action takes can be selected, and each action acts on
  // the selected rows it takes, which its button counts.
  const isSelectable = (o: OrderListRow) => isBulkBookable(o, canWrite) || canMark(o, canWrite)
  const selectableIds = visibleRows.filter(isSelectable).map((o) => o.id)

  // A tab, page or store switch, or a sweep that books or marks rows, changes
  // which rows can be selected: the selection follows (useBulkSelection prunes).
  const selection = useBulkSelection(selectableIds)
  const { selectedIds, toggle: toggleSelect } = selection
  const selectedRows = visibleRows.filter((o) => selectedIds.has(o.id))
  const selectedBookable = selectedRows.filter((o) => isBulkBookable(o, canWrite))
  const selectedMarkable = selectedRows.filter((o) => canMark(o, canWrite))

  const tabs: Array<{ key: StatusTab; label: string }> = [
    { key: 'all', label: t('tab_all') },
    { key: 'unpaid', label: t('tab_unpaid') },
    { key: 'paid', label: t('tab_to_book') },
    { key: 'refunds', label: t('tab_refunds') },
    { key: 'booked', label: t('tab_booked') },
    { key: 'hidden', label: t('tab_hidden') },
  ]

  return (
    <div className="space-y-8">
      <PageHeader title={tNav('webshop_orders')} />

      {/* Toolbar: the status views live behind one filter chip, like the
          invoice lists; the store scope sits far right and only when there
          is more than one store to choose between. */}
      <div className="flex flex-wrap items-center gap-2">
        <ContextPicker
          items={tabs.map(({ key, label }) => ({ id: key, label }))}
          value={tab}
          onChange={(id) => {
            setTab(id as StatusTab)
            setPage(0)
          }}
          triggerLabel={tabs.find(({ key }) => key === tab)?.label ?? t('tab_all')}
          ariaLabel={t('col_status')}
        />
        {(multiStore || storeScope) && (
          <div className="ml-auto">
            <ContextPicker
              items={storeItems}
              value={storeScope ?? 'all'}
              onChange={(id) => {
                setStoreScope(id === 'all' ? null : id)
                setPage(0)
              }}
              triggerLabel={
                activeStore ? activeStore.store_label || activeStore.store_scope : t('all_stores')
              }
              ariaLabel={t('store_picker_aria')}
            />
          </div>
        )}
      </div>

      {loading ? (
        <TableSkeleton
          rows={6}
          columns={[
            { bar: 'w-20' },
            { bar: 'w-16' },
            { bar: 'w-40', cell: 'w-full' },
            { bar: 'w-16', cell: 'hidden md:table-cell' },
            { bar: 'w-20', right: true },
            { bar: 'w-16', right: true },
          ]}
        />
      ) : loadFailed ? (
        <LoadError title={t('load_failed_title')} onRetry={() => void load()} />
      ) : visibleRows.length === 0 && (tab !== 'all' || storeScope || stores.length > 0) ? (
        // Filtered to nothing: the orders exist (every one can be hidden), so
        // no connect-your-shop CTA.
        // A live region so a filter change that empties the list is announced.
        <p role="status" aria-live="polite" className="py-3 text-[13px] text-muted-foreground">
          {t('empty_filtered_title')}
        </p>
      ) : visibleRows.length === 0 ? (
        <EmptyState
          icon={ShoppingCartIcon}
          visual={SHOP_LOGOS.length > 0 ? <BrandLogos logos={SHOP_LOGOS} className="mb-4" /> : undefined}
          title={t('empty_title')}
          description={t('empty_description')}
          actionLabel={t('empty_action')}
          // The import hub's e-handel section lists every connectable
          // platform; deep-linking one platform's connect panel here would
          // send Shopify users into the WooCommerce flow.
          actionHref="/import"
        />
      ) : (
        <div className="stagger-enter">
          {/* Bulkbar (transactions-page pattern): hidden until at least one
              order is selected via the hover checkboxes. */}
          <BulkSelectionBar
            selection={selection}
            selectableCount={selectableIds.length}
            countLabel={t('bulk_selected', { count: selectedIds.size })}
            selectAllLabel={t('bulk_select_all', { count: selectableIds.length })}
            clearLabel={t('bulk_clear')}
          >
            {selectedBookable.length > 0 && (
              <Button onClick={() => setBulkOrders(selectedBookable)}>
                {t('bulk_confirm', { count: selectedBookable.length })}
              </Button>
            )}
            {selectedMarkable.length > 0 && (
              <Button
                variant={selectedBookable.length > 0 ? 'outline' : 'default'}
                onClick={() => setMarkingOrders(selectedMarkable)}
              >
                {t('bulk_mark_action', { count: selectedMarkable.length })}
              </Button>
            )}
          </BulkSelectionBar>
          {/* Negative margin: the list bleeds 8px past the gutter, and the
              scroller reaches exactly the panel padding. The scroller clips
              whatever hangs outside the table, so the selection checkbox
              has a column of its own (transactions-page pattern). */}
          <div className="@container -mx-4 overflow-x-auto px-2 md:-mx-6 md:px-4">
          <table className="w-full border-collapse text-[13px]">
            <thead>
              <tr>
                <th className={cn(TH_CLASS, 'w-7 !pl-0 !pr-2')} aria-hidden="true"></th>
                <th className={cn(TH_CLASS, '!pl-0')}>{t('col_date')}</th>
                <th className={TH_CLASS}>{t('col_order')}</th>
                {multiStore && <th className={TH_CLASS}>{t('col_store')}</th>}
                <th className={TH_CLASS}>{t('col_customer')}</th>
                <th className={TH_CLASS}>{t('col_country')}</th>
                <th className={TH_CLASS}>{t('col_payment_method')}</th>
                <th className={cn(TH_CLASS, 'text-right')}>{t('col_total')}</th>
                <th className={TH_CLASS}>{t('col_status')}</th>
                <th className={cn(TH_CLASS, 'w-0')} />
              </tr>
            </thead>
            <tbody>
              {visibleRows.map((order) => (
                <OrderRow
                  key={order.id}
                  order={order}
                  multiStore={multiStore}
                  canWrite={canWrite}
                  selectable={isSelectable(order)}
                  isSelected={selectedIds.has(order.id)}
                  onToggleSelect={toggleSelect}
                  onBook={() => setBookingOrder(order)}
                  onInvoice={() => {
                    setInvoicingPaid(false)
                    setInvoicingOrder(order)
                  }}
                  onCashInvoice={() => {
                    setInvoicingPaid(true)
                    setInvoicingOrder(order)
                  }}
                  onMarkBooked={() => setMarkingOrders([order])}
                  onVoid={() => void voidOrder(order)}
                  onHide={() => void setOrderHidden(order, true)}
                  onShow={() => void setOrderHidden(order, false)}
                  onUnmark={() => void unmarkOrder(order)}
                  onCreateUnderlag={() => void createUnderlag(order)}
                  failure={failureFor(order.id)}
                  t={t}
                />
              ))}
            </tbody>
          </table>
          </div>
          {count > PAGE_SIZE && (
            <div className="mt-4 flex items-center justify-between text-xs text-muted-foreground">
              <span>
                {t('pagination', {
                  from: page * PAGE_SIZE + 1,
                  to: Math.min((page + 1) * PAGE_SIZE, count),
                  total: count,
                })}
              </span>
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  disabled={page === 0}
                  onClick={() => setPage((p) => p - 1)}
                >
                  {t('prev')}
                </Button>
                <Button
                  variant="outline"
                  disabled={(page + 1) * PAGE_SIZE >= count}
                  onClick={() => setPage((p) => p + 1)}
                >
                  {t('next')}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {bookingOrder && (
        <OrderBookingDialog
          open={!!bookingOrder}
          onOpenChange={(open) => {
            if (!open) setBookingOrder(null)
          }}
          order={bookingOrder}
          storeSettings={settingsFor(bookingOrder)}
          onBooked={() => {
            setBookingOrder(null)
            void loadRef.current()
          }}
          onSettingsSaved={(updated) => {
            setSettings((prev) => {
              const rest = prev.filter(
                (s) => !(s.platform === updated.platform && s.store_scope === updated.store_scope),
              )
              return [...rest, updated]
            })
          }}
        />
      )}
      {bulkOrders && (
        <BulkOrderBookingDialog
          open={!!bulkOrders}
          onOpenChange={(open) => {
            if (!open) setBulkOrders(null)
          }}
          orders={bulkOrders}
          settingsFor={settingsFor}
          onBooked={() => {
            selection.clear()
            void loadRef.current()
          }}
        />
      )}
      {invoicingOrder && (
        <CreateInvoiceFromOrderDialog
          open={!!invoicingOrder}
          onOpenChange={(open) => {
            if (!open) setInvoicingOrder(null)
          }}
          order={invoicingOrder}
          storeSettings={settingsFor(invoicingOrder)}
          paidAtIssue={invoicingPaid}
          onBook={() => {
            setBookingOrder(invoicingOrder)
            setInvoicingOrder(null)
          }}
          onCreated={() => {
            setInvoicingOrder(null)
            void loadRef.current()
          }}
        />
      )}
      {markingOrders && (
        <MarkOrderBookedDialog
          open={!!markingOrders}
          onOpenChange={(open) => {
            if (!open) setMarkingOrders(null)
          }}
          orders={markingOrders}
          onMarked={() => void loadRef.current()}
        />
      )}
    </div>
  )
}

function OrderRow({
  order,
  multiStore,
  canWrite,
  selectable,
  isSelected,
  onToggleSelect,
  onBook,
  onInvoice,
  onCashInvoice,
  onMarkBooked,
  onVoid,
  onHide,
  onShow,
  onUnmark,
  onCreateUnderlag,
  failure,
  t,
}: {
  order: OrderListRow
  multiStore: boolean
  canWrite: boolean
  selectable: boolean
  isSelected: boolean
  onToggleSelect: (id: string, extend?: boolean) => void
  onBook: () => void
  onInvoice: () => void
  onCashInvoice: () => void
  onMarkBooked: () => void
  onVoid: () => void
  onHide: () => void
  onShow: () => void
  onUnmark: () => void
  onCreateUnderlag: () => void
  /** Why this order's last action failed, said in a row under it (RowFailure). */
  failure: string | null
  t: ReturnType<typeof useTranslations<'webshop_orders'>>
}) {
  const locale = useLocale() === 'en' ? 'en' : 'sv'
  // Radix' onCheckedChange carries no mouse event: the preceding click records
  // whether shift was held, for range selection.
  const shiftHeld = useRef(false)
  const isRefund = order.row_type === 'refund'
  const { booked, namesVerifikat } = bookingOf(order)
  const invoiced = order.invoice_id !== null
  const manuallyMarked = order.manually_booked_at !== null
  // A hidden row (Dölj) offers only Visa igen: it books, invoices and marks
  // nothing until it is shown again.
  const hidden = order.hidden_at !== null
  // Cross-marked rows (legacy_transaction_id) keep their action buttons: the
  // server guard decides (it allows booking once the feed row is booked-
  // elsewhere-no, ignored-yes) and its 409 message explains what to do.
  // Hiding the button would be a dead-end soft guard.
  const bookable =
    canWrite && !hidden && !booked && !invoiced && !manuallyMarked && (isRefund || order.is_paid)
  const invoiceable =
    canWrite && !hidden && !isRefund && !namesVerifikat && !invoiced && !manuallyMarked
  // Secondary actions live in the overflow menu so the cell keeps one text
  // button (the two-button layout used to overflow the panel width).
  const markable = canMark(order, canWrite)
  const unmarkable = canWrite && manuallyMarked
  // Dölj: an open row that will never be booked leaves Att bokföra without
  // being marked as booked.
  const hideable = canWrite && isHideable(order)
  // The store cancelled the order and refunded nothing: Markera som
  // makulerad holds the button, and booking it and Skapa faktura move to the
  // menu (the status says Avbruten, so booking it is the exception).
  const voidable = canWrite && !hidden && isVoidable(order)
  const primary =
    hidden && canWrite
      ? 'show'
      : voidable
        ? 'void'
        : bookable
          ? 'book'
          : invoiceable
            ? 'invoice'
            : null
  // Whatever does not hold the button is offered in the menu: Skapa faktura
  // on a paid order (booking holds it), both on a voidable one.
  const bookViaMenu = bookable && primary !== 'book'
  const invoiceViaMenu = invoiceable && primary !== 'invoice'
  // Skapa kontantfaktura (crm#2322): only for an order the customer has paid
  // (the route refuses an unpaid one), wherever the button sits.
  const cashInvoiceable = invoiceable && order.is_paid

  return (
    <>
    <tr
      className={cn(
        'group transition-colors duration-150 hover:bg-secondary/35',
        isSelected && 'bg-secondary/40',
      )}
    >
      {/* Hover-revealed selection checkbox in a real first column
          (transactions-page pattern): hung in the page margin, the list's
          scroller clipped half of it. Selected rows keep it visible. */}
      <td className={cn(TD_CLASS, 'w-7 !pl-0 !pr-2 select-none')}>
        {selectable && (
          <RowSelectCheckbox
            checked={isSelected}
            onClick={(e) => {
              shiftHeld.current = e.shiftKey
            }}
            onCheckedChange={() => onToggleSelect(order.id, shiftHeld.current)}
            aria-label={t('select_order_aria', { number: order.order_number })}
            className="block"
          />
        )}
      </td>
      <td className={cn(TD_CLASS, '!pl-0 whitespace-nowrap date-figures text-muted-foreground')}>
        {formatDate(order.order_date)}
      </td>
      <td className={cn(TD_CLASS, 'whitespace-nowrap')}>
        {isRefund ? (
          <span className="text-muted-foreground">
            {t('refund_prefix')} {order.order_number}
          </span>
        ) : (
          <span>{order.order_number}</span>
        )}
      </td>
      {multiStore && (
        <td className={cn(TD_CLASS, 'max-w-[160px] truncate text-muted-foreground')}>
          {order.store_label || order.store_scope}
        </td>
      )}
      {/* One-line rows (design convention 4): the full beställningsuppgifter
          (kontaktperson, orgnr, momsnummer, e-post) live in the native tooltip. */}
      <td
        className={cn(TD_CLASS, 'max-w-[220px] truncate')}
        title={
          [
            order.customer_company ? order.customer_name : null,
            order.customer_orgnr,
            order.customer_vat_number,
            order.customer_email,
          ]
            .filter(Boolean)
            .join(' · ') || undefined
        }
      >
        {order.customer_company || order.customer_name || (
          <span className="text-muted-foreground">{'-'}</span>
        )}
      </td>
      {/* ISO code in the cell, the country name in the native tooltip. For
          Shopify and WooCommerce this is where the goods go, which decides
          the VAT treatment (crm#1032). */}
      <td
        className={cn(TD_CLASS, 'whitespace-nowrap text-muted-foreground')}
        title={order.customer_country ? getCountryName(order.customer_country, locale) : undefined}
      >
        {order.customer_country ?? ''}
      </td>
      <td className={cn(TD_CLASS, 'whitespace-nowrap text-muted-foreground')}>
        {order.payment_method_title || order.payment_method || ''}
      </td>
      <td className={cn(TD_CLASS, 'whitespace-nowrap text-right tabular-nums')}>
        {formatRowAmount(order.total, order.currency)}
      </td>
      <td className={cn(TD_CLASS, 'whitespace-nowrap')}>
        <OrderStatus order={order} t={t} />
      </td>
      {/* One action per row: Granska och bokför when the money event is bookable,
          else Skapa faktura for unpaid invoice-flow orders. Two buttons side by
          side pushed the table past the panel width and the overflow clip
          swallowed single-button cells. A paid order can still go the
          invoice route (a kontantfaktura for the customer, a kundfaktura
          settled by the same money), so when booking takes the button slot,
          Skapa faktura moves into the overflow menu instead of vanishing. */}
      <td className={cn(TD_CLASS, 'whitespace-nowrap text-right')}>
        <div className="flex items-center justify-end gap-1">
          {/* Hover-revealed (touch keeps it visible): the status chip
              already says which rows wait, so a button on every row only
              repeats it. */}
          {primary === 'show' ? (
            <Button variant="outline" className={HOVER_REVEAL_CLASS} onClick={onShow}>
              {t('action_unhide')}
            </Button>
          ) : primary === 'void' ? (
            <Button variant="outline" className={HOVER_REVEAL_CLASS} onClick={onVoid}>
              {t('action_void')}
            </Button>
          ) : primary === 'book' ? (
            <Button variant="outline" className={HOVER_REVEAL_CLASS} onClick={onBook}>
              {/* It opens the verifikat to look through, so never a bare Bokför. */}
              <span className={BUTTON_LABEL_CLASS.normal.short}>{t('action_review')}</span>
              <span className={BUTTON_LABEL_CLASS.normal.whole}>{t('action_review_and_book')}</span>
            </Button>
          ) : primary === 'invoice' ? (
            <Button variant="outline" className={HOVER_REVEAL_CLASS} onClick={onInvoice}>
              {t('action_create_invoice')}
            </Button>
          ) : null}
          {(bookViaMenu || invoiceViaMenu || markable || unmarkable || hideable || namesVerifikat) && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className={cn('shrink-0', HOVER_REVEAL_CLASS, 'data-[state=open]:opacity-100')}
                  aria-label={t('row_menu_aria', { number: order.order_number })}
                >
                  <EllipsisHorizontalIcon className="h-4 w-4 text-muted-foreground" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {bookViaMenu && (
                  <DropdownMenuItem onSelect={onBook}>
                    {t('action_review_and_book')}
                  </DropdownMenuItem>
                )}
                {invoiceViaMenu && (
                  <DropdownMenuItem onSelect={onInvoice}>
                    {t('action_create_invoice')}
                  </DropdownMenuItem>
                )}
                {/* A paid order's receipt as a faktura (crm#2322): issued
                    paid, dated the day the order was paid. */}
                {cashInvoiceable && (
                  <DropdownMenuItem onSelect={onCashInvoice}>
                    {t('action_create_cash_invoice')}
                  </DropdownMenuItem>
                )}
                {markable && (
                  <DropdownMenuItem onSelect={onMarkBooked}>
                    {t('action_mark_booked')}
                  </DropdownMenuItem>
                )}
                {unmarkable && (
                  <DropdownMenuItem onSelect={onUnmark}>
                    {order.manually_voided ? t('action_unvoid') : t('action_unmark_booked')}
                  </DropdownMenuItem>
                )}
                {hideable && (
                  <DropdownMenuItem onSelect={onHide}>
                    {t('action_hide')}
                  </DropdownMenuItem>
                )}
                {/* The verifikat the order names (also one a storno
                    reversed) holds the orderunderlag; the second item files
                    it when it is missing. */}
                {namesVerifikat && (
                  <DropdownMenuItem asChild>
                    <Link href={`/bookkeeping/${order.journal_entry_id}`}>
                      {t('action_open_entry')}
                    </Link>
                  </DropdownMenuItem>
                )}
                {namesVerifikat && canWrite && (
                  <DropdownMenuItem onSelect={onCreateUnderlag}>
                    {t('action_create_underlag')}
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </td>
    </tr>
    {failure && (
      <tr>
        <td colSpan={multiStore ? 10 : 9} className="px-4 pb-2">
          <RowFailure>{failure}</RowFailure>
        </td>
      </tr>
    )}
    </>
  )
}

/**
 * Chips mark exceptions only (design convention 5): booked rows render as
 * muted text; deviations (unbooked-but-paid, unpaid, cancelled in the store,
 * legacy overlap, remote drift) get a Badge. Which one comes from
 * webshopOrderBookingStatus, the same status the v1 and MCP order list
 * reports.
 */
function OrderStatus({
  order,
  t,
}: {
  order: OrderListRow
  t: ReturnType<typeof useTranslations<'webshop_orders'>>
}) {
  if (order.remote_changed_after_freeze) {
    return <Badge variant="warning">{t('status_remote_changed')}</Badge>
  }
  switch (webshopOrderBookingStatus(order, { released: order.booking_released === true })) {
    case 'booked':
      return <span className="text-xs text-muted-foreground">{t('status_booked')}</span>
    // Marked as handled outside the integration: a normal done state, so
    // muted text, not a chip (convention 5). Links to the referenced
    // verifikat when the user picked one.
    case 'marked_booked':
      return order.manually_booked_journal_entry_id ? (
        <Link
          href={`/bookkeeping/${order.manually_booked_journal_entry_id}`}
          className="text-xs text-muted-foreground underline decoration-foreground/25 underline-offset-[3px] hover:text-foreground"
        >
          {t('status_marked_booked')}
        </Link>
      ) : (
        <span className="text-xs text-muted-foreground">{t('status_marked_booked')}</span>
      )
    // Voided after the store cancelled it: done, nothing booked. When the
    // store has since reopened the order or refunded money on it, the void
    // no longer holds: a warning chip, and the menu's undo is the way back.
    case 'voided':
      return isVoidOutdated(order) ? (
        <Badge variant="warning">{t('status_voided_store_changed')}</Badge>
      ) : (
        <span className="text-xs text-muted-foreground">{t('status_voided')}</span>
      )
    // Hidden by a person (Dölj), or by the store's setting for the payment
    // method (Bokförs inte här): a chosen state, so muted text.
    case 'hidden':
      return (
        <span className="text-xs text-muted-foreground">
          {t(order.hidden_by_payment_method ? 'status_not_booked_here' : 'status_hidden')}
        </span>
      )
    case 'invoiced':
      return (
        <Link
          href={`/invoices/${order.invoice_id}`}
          className="text-xs text-muted-foreground underline decoration-foreground/25 underline-offset-[3px] hover:text-foreground"
        >
          {t('status_invoiced')}
        </Link>
      )
    case 'in_transactions':
      return (
        <Link href="/transactions">
          <Badge variant="outline">{t('status_in_transactions')}</Badge>
        </Link>
      )
    case 'cancelled':
      return <Badge variant="secondary">{t('status_cancelled')}</Badge>
    case 'unpaid':
      return <Badge variant="secondary">{t('status_unpaid')}</Badge>
    case 'to_book':
      return <Badge variant="warning">{t('status_to_book')}</Badge>
  }
}
