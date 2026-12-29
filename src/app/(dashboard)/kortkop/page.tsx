'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import dynamic from 'next/dynamic'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { CreditCardIcon } from '@/components/icons'
import { PageHeader } from '@/components/ui/page-header'
import { HelpPopover } from '@/components/ui/help-popover'
import { AttnLine } from '@/components/ui/attn-line'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Skeleton } from '@/components/ui/skeleton'
import { useToast } from '@/components/ui/use-toast'
import { useHeaderFailure } from '@/components/ui/row-failure'
import { ListPager } from '@/components/common/ListPager'
import { ListStatusFilter } from '@/components/common/ListStatusFilter'
import { TH_CLASS, TD_CLASS, HOVER_REVEAL_CLASS } from '@/components/ui/dry-table'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { cn, formatDate, formatRowAmount } from '@/lib/utils'
import { BUTTON_LABEL_CLASS } from '@/components/transactions/list-widths'
import { useSpendFetchToast, useSpendHealthText, useSpendKindText, type SpendFetchResultJson } from '@/components/spend/reason-text'
import type { SpendConnectionJson, SpendItemJson } from '@/components/spend/types'

const SpendItemDialog = dynamic(() => import('@/components/spend/SpendItemDialog'), { ssr: false })

type StatusFilter = 'all' | 'ready' | 'review' | 'rejected' | 'booked'

const PAGE_SIZE = 60
/** The most expenses one bulk booking takes (lib/spend/book-item.ts). */
const BOOK_BATCH_MAX = 50
/** The most expenses one list read returns (lib/spend/service.ts listSpendItems). */
const LIST_READ_MAX = 200

/** A ready expense as the list showed it: the version "Bokför klara" books. */
type ReadyExpense = { id: string; raw_sha256: string }

/** Every ready expense received in full, across all pages of the list. */
async function fetchReady(): Promise<ReadyExpense[]> {
  const ready: ReadyExpense[] = []
  for (let offset = 0; ; offset += LIST_READ_MAX) {
    const params = new URLSearchParams({ status: 'ready', limit: String(LIST_READ_MAX), offset: String(offset) })
    const res = await fetch(`/api/spend/items?${params.toString()}`)
    if (!res.ok) throw new Error('spend ready list failed')
    const json = (await res.json()) as { data: { items: SpendItemJson[]; total: number } }
    for (const item of json.data.items) {
      if (item.status === 'ready' && !item.journal_entry_id && item.ack_outcome === 'received') {
        ready.push({ id: item.id, raw_sha256: item.raw_sha256 })
      }
    }
    if (json.data.items.length === 0 || offset + LIST_READ_MAX >= json.data.total) return ready
  }
}

/**
 * Kortköp: one row per expense a company card or spend platform delivered
 * through Accounted Connect, coded and with its receipts, and where it
 * stands. An expense books as its own verifikat from the dialog; the ready
 * ones on every page book together with "Bokför klara". The regular run
 * receives new expenses every few minutes, "Hämta nu" does it at once.
 */
export default function SpendPage() {
  const t = useTranslations('spend')
  const errorLocale = useLocale() as ErrorLocale
  const { canWrite } = useCanWrite()
  const { toast } = useToast()
  const healthText = useSpendHealthText()
  const fetchToast = useSpendFetchToast()
  const kindText = useSpendKindText()
  const searchParams = useSearchParams()
  const [items, setItems] = useState<SpendItemJson[]>([])
  const [total, setTotal] = useState(0)
  const [connections, setConnections] = useState<SpendConnectionJson[] | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [filter, setFilter] = useState<StatusFilter>('all')
  const [page, setPage] = useState(0)
  const [openItemId, setOpenItemId] = useState<string | null>(searchParams.get('item'))
  const [fetching, setFetching] = useState(false)
  const [bookingAll, setBookingAll] = useState(false)
  // Hämta nu and Bokför klara say a failure under the top bar they sit in.
  const headerFailure = useHeaderFailure()
  /**
   * Ready expenses across every page, not only the one shown, in the
   * versions the page read: "Bokför klara" books exactly these.
   */
  const [ready, setReady] = useState<ReadyExpense[]>([])
  const readyTotal = ready.length
  /** The newest list read: an older one that answers last never writes the page. */
  const latestLoad = useRef(0)

  const load = useCallback(async () => {
    const requestId = ++latestLoad.current
    setLoading(true)
    try {
      const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(page * PAGE_SIZE) })
      if (filter !== 'all') params.set('status', filter)
      // The count on "Bokför klara" is the set it books: ready and received, on every page.
      const [itemsRes, connectionsRes, readyNow] = await Promise.all([
        fetch(`/api/spend/items?${params.toString()}`),
        fetch('/api/spend/connections'),
        fetchReady(),
      ])
      if (!itemsRes.ok || !connectionsRes.ok) throw new Error('spend list failed')
      const itemsJson = (await itemsRes.json()) as { data: { items: SpendItemJson[]; total: number } }
      const connectionsJson = (await connectionsRes.json()) as { data: { connections: SpendConnectionJson[] } }
      if (requestId !== latestLoad.current) return
      // Booking the last expense on the last page empties it: step back to the last page that has rows.
      const lastPage = Math.max(0, Math.ceil(itemsJson.data.total / PAGE_SIZE) - 1)
      if (itemsJson.data.items.length === 0 && page > lastPage) {
        setPage(lastPage)
        return
      }
      setItems(itemsJson.data.items)
      setTotal(itemsJson.data.total)
      setConnections(connectionsJson.data.connections)
      setReady(readyNow)
      setLoadFailed(false)
    } catch {
      if (requestId !== latestLoad.current) return
      setItems([])
      setTotal(0)
      setReady([])
      setLoadFailed(true)
    } finally {
      if (requestId === latestLoad.current) setLoading(false)
    }
  }, [filter, page])

  useEffect(() => {
    void load()
  }, [load])

  const activeConnections = useMemo(() => (connections ?? []).filter((c) => c.status === 'active'), [connections])
  const stuck = activeConnections.find((c) => c.health === 'action_required') ?? null

  async function fetchNow() {
    setFetching(true)
    headerFailure.clear()
    try {
      const res = await fetch('/api/spend/fetch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) })
      const json = await res.json()
      if (!res.ok || json.error) {
        headerFailure.fail(`${t('fetch_failed')}: ${getErrorMessage(json, { statusCode: res.status, locale: errorLocale })}`)
        return
      }
      fetchToast((json.data?.results ?? []) as SpendFetchResultJson[])
      void load()
    } catch {
      headerFailure.fail(t('fetch_failed'))
    } finally {
      setFetching(false)
    }
  }

  /**
   * The ready expenses the page read, on every page, in batches of
   * BOOK_BATCH_MAX, each pinned to the version read: one that changed since
   * comes back as SPEND_ITEM_CHANGED, and one that arrived since waits for
   * the next click.
   */
  async function bookReady() {
    if (readyTotal === 0) return
    setBookingAll(true)
    headerFailure.clear()
    let booked = 0
    let failed = 0
    // What a booking left for a person (a receipt that could not be linked), said once.
    let warning: { message_sv: string; message_en: string } | undefined
    try {
      for (let i = 0; i < ready.length; i += BOOK_BATCH_MAX) {
        const batch = ready.slice(i, i + BOOK_BATCH_MAX)
        const res = await fetch('/api/spend/items/book', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            item_ids: batch.map((expense) => expense.id),
            expected_raw_sha256: Object.fromEntries(batch.map((expense) => [expense.id, expense.raw_sha256])),
          }),
        })
        const json = await res.json()
        if (!res.ok || json.error) {
          headerFailure.fail(`${t('book_failed')}: ${getErrorMessage(json, { statusCode: res.status, locale: errorLocale })}`)
          return
        }
        booked += (json.data?.booked ?? []).length as number
        failed += (json.data?.failed ?? []).length as number
        warning ??= (json.warnings as Array<{ message_sv: string; message_en: string }> | undefined)?.[0]
      }
      toast({
        title: failed > 0 ? t('booked_many_partial', { booked, failed }) : t('booked_many', { count: booked }),
        ...(warning ? { description: errorLocale === 'en' ? warning.message_en : warning.message_sv } : {}),
      })
    } catch {
      headerFailure.fail(t('book_failed'))
    } finally {
      setBookingAll(false)
      void load()
    }
  }

  // A new filter starts the list from its first page.
  const chooseFilter = (next: StatusFilter) => {
    setFilter(next)
    setPage(0)
  }
  const filters: Array<{ id: StatusFilter; label: string }> = [
    { id: 'all', label: t('filter_all') },
    { id: 'ready', label: t('filter_ready') },
    { id: 'review', label: t('filter_review') },
    { id: 'rejected', label: t('filter_rejected') },
    { id: 'booked', label: t('filter_booked') },
  ]
  const noConnection = connections !== null && connections.length === 0

  return (
    <div className="space-y-8">
      <PageHeader
        title={t('title')}
        help={<HelpPopover>{t('help')}</HelpPopover>}
        action={
          activeConnections.length > 0 && canWrite ? (
            <div className="flex items-center gap-2">
              <Button size="toolbar" variant="outline" loading={fetching} onClick={() => void fetchNow()}>
                {t('fetch_now')}
              </Button>
              <Button size="toolbar" disabled={readyTotal === 0} loading={bookingAll} onClick={() => void bookReady()}>
                {t('book_ready', { count: readyTotal })}
              </Button>
            </div>
          ) : undefined
        }
        failure={headerFailure.failure}
      />

      {stuck ? (
        <AttnLine action={{ label: t('attn_fix'), href: '/settings/spend' }}>
          {t('attn_stuck', { provider: stuck.provider_name, reason: healthText(stuck.health_code) })}
        </AttnLine>
      ) : null}

      {!noConnection ? (
        <div className="flex flex-wrap items-center gap-2">
          <ListStatusFilter
            filters={filters}
            value={filter}
            onChange={chooseFilter}
            allLabel={t('filter_all')}
            ariaLabel={t('col_status')}
          />
        </div>
      ) : null}

      {loading ? (
        <div className="space-y-2">
          <Skeleton className="h-9 w-full" />
          <Skeleton className="h-9 w-full" />
          <Skeleton className="h-9 w-full" />
        </div>
      ) : loadFailed ? (
        <div className="space-y-4 py-8 text-center">
          <p className="text-[13px] text-muted-foreground">{t('load_failed')}</p>
          <Button variant="outline" onClick={() => void load()}>
            {t('retry')}
          </Button>
        </div>
      ) : noConnection ? (
        <EmptyState
          icon={CreditCardIcon}
          title={t('no_connection_title')}
          description={t('no_connection_description')}
          actionLabel={t('no_connection_action')}
          actionHref="/settings/spend"
        />
      ) : items.length === 0 ? (
        <div role="status" aria-live="polite">
          <EmptyState
            icon={CreditCardIcon}
            title={filter === 'all' ? t('empty_title') : t('empty_filtered_title')}
            description={filter === 'all' ? t('empty_description') : undefined}
          />
        </div>
      ) : (
        <div className="stagger-enter">
          <div className="@container overflow-x-auto">
            <table className="w-full border-collapse text-[13px]">
              <thead>
                <tr>
                  <th className={TH_CLASS}>{t('col_date')}</th>
                  <th className={TH_CLASS}>{t('col_kind')}</th>
                  <th className={TH_CLASS}>{t('col_merchant')}</th>
                  <th className={TH_CLASS}>{t('col_person')}</th>
                  <th className={cn(TH_CLASS, 'text-right')}>{t('col_amount')}</th>
                  <th className={cn(TH_CLASS, 'text-right')}>{t('col_receipts')}</th>
                  <th className={TH_CLASS}>{t('col_status')}</th>
                  <th className={cn(TH_CLASS, 'w-0')} />
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr
                    key={item.id}
                    // Every row opens its expense from the keyboard too, not only the ones with a booking button.
                    tabIndex={0}
                    className="group cursor-pointer transition-colors duration-150 hover:bg-secondary/35 focus-visible:bg-secondary/35 focus-visible:outline-none"
                    onClick={() => setOpenItemId(item.id)}
                    onKeyDown={(e) => {
                      if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return
                      e.preventDefault()
                      setOpenItemId(item.id)
                    }}
                  >
                    <td className={cn(TD_CLASS, 'whitespace-nowrap tabular-nums')}>{formatDate(item.expense_date)}</td>
                    <td className={cn(TD_CLASS, 'whitespace-nowrap text-muted-foreground')}>{kindText(item.kind)}</td>
                    <td className={cn(TD_CLASS, 'max-w-[220px] truncate')}>{item.merchant_name ?? ''}</td>
                    <td className={cn(TD_CLASS, 'max-w-[160px] truncate text-muted-foreground')}>{item.person_name ?? ''}</td>
                    <td className={cn(TD_CLASS, 'whitespace-nowrap text-right tabular-nums')}>{formatRowAmount(item.amount, item.currency)}</td>
                    <td className={cn(TD_CLASS, 'whitespace-nowrap text-right tabular-nums text-muted-foreground')}>
                      {item.document_ids.length > 0 ? item.document_ids.length : ''}
                    </td>
                    <td className={cn(TD_CLASS, 'whitespace-nowrap')}>
                      <ItemStatus item={item} t={t} />
                    </td>
                    <td className={cn(TD_CLASS, 'whitespace-nowrap text-right')} onClick={(e) => e.stopPropagation()}>
                      {canWrite && !item.journal_entry_id && (item.status === 'ready' || item.status === 'review') ? (
                        <Button variant="outline" className={HOVER_REVEAL_CLASS} onClick={() => setOpenItemId(item.id)}>
                          {item.status === 'ready' ? (
                            // It opens the booking to look through, so never a bare Bokför.
                            <>
                              <span className={BUTTON_LABEL_CLASS.long.short}>{t('action_review')}</span>
                              <span className={BUTTON_LABEL_CLASS.long.whole}>{t('action_review_and_book')}</span>
                            </>
                          ) : (
                            t('action_review')
                          )}
                        </Button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <ListPager
            page={page}
            pageSize={PAGE_SIZE}
            total={total}
            onPageChange={setPage}
            rangeLabel={(range) => t('pagination', range)}
            previousLabel={t('prev')}
            nextLabel={t('next')}
          />
        </div>
      )}

      {openItemId ? (
        <SpendItemDialog
          itemId={openItemId}
          open={!!openItemId}
          onOpenChange={(open) => {
            if (!open) setOpenItemId(null)
          }}
          onBooked={() => {
            setOpenItemId(null)
            void load()
          }}
        />
      ) : null}
    </div>
  )
}

/**
 * Chips mark exceptions (convention 5): a booked expense and one booked from
 * the bank row are muted text; one to book, to review, sent back or changed
 * after booking gets a chip.
 */
function ItemStatus({ item, t }: { item: SpendItemJson; t: ReturnType<typeof useTranslations<'spend'>> }) {
  if (item.changed_after_booking) return <Badge variant="destructive">{t('status_changed')}</Badge>
  if (item.journal_entry_id) {
    return (
      <Link
        href={`/bookkeeping/${item.journal_entry_id}`}
        onClick={(e) => e.stopPropagation()}
        className="text-xs text-muted-foreground underline decoration-border underline-offset-[3px] hover:text-foreground"
      >
        {t('status_booked')}
      </Link>
    )
  }
  if (item.status === 'no_entry') return <span className="text-xs text-muted-foreground">{t('status_no_entry')}</span>
  if (item.status === 'rejected') return <Badge variant="destructive">{t('status_rejected')}</Badge>
  if (item.ack_outcome !== 'received') return <span className="text-xs text-muted-foreground">{t('status_receiving')}</span>
  if (item.status === 'review') return <Badge variant="warning">{t('status_review')}</Badge>
  return <Badge variant="outline">{t('status_ready')}</Badge>
}
