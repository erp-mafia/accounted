'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFailure,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  useDialogFailure,
  DialogConsequence,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { LoadError } from '@/components/ui/empty-state'
import { useToast } from '@/components/ui/use-toast'
import { cn, formatCurrency, formatDate } from '@/lib/utils'
import { roundOre } from '@/lib/money'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import type { WebshopOrder } from '@/types'
import { addDaysIso } from '@/lib/dates/iso'

interface MarkOrderBookedDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The rows to mark: one from its row menu, or the list's selection. */
  orders: WebshopOrder[]
  /** Called after the server marked rows (also when some of them failed). */
  onMarked: () => void
}

/** One order of the bulk answer (POST /api/webshop-orders/bulk-mark-booked). */
interface BulkMarkResult {
  order_id: string
  order_number: string | null
  success: boolean
  error?: { code: string; message: string; message_en?: string }
}

interface EntryCandidate {
  id: string
  entry_date: string
  description: string | null
  voucher_series?: string | null
  voucher_number?: number | null
  /** The list API returns full rows with nested lines; the gross is their debit sum. */
  lines?: Array<{ debit_amount: number | string | null }>
}

/** Gross amount of a candidate = sum of its debit legs (total_amount is a DB
 * computed column and not part of the select the list route returns). */
function candidateGross(entry: EntryCandidate): number | null {
  if (!entry.lines || entry.lines.length === 0) return null
  const sum = entry.lines.reduce((acc, l) => acc + (Number(l.debit_amount) || 0), 0)
  return roundOre(sum)
}

// ±45 days around the order date: wide enough for a manual booking done in
// the same period, narrow enough to keep the candidate list short. Typing a
// search drops the window (search over all posted entries instead).
const WINDOW_DAYS = 45
const CANDIDATE_LIMIT = 30

/**
 * Marks one order/refund row as already booked/handled outside the
 * integration (issue #1879): no verifikat is created, the row just leaves
 * the to-book list. Optionally links the existing posted verifikat that
 * covers the order, picked from a searchable candidate list. Several orders
 * are marked in one go with the same optional verifikat, e.g. a day's register
 * sales and the Z report that booked them; the rows that could not be marked
 * are listed with their reasons and the dialog stays open on that report.
 */
export default function MarkOrderBookedDialog({
  open,
  onOpenChange,
  orders,
  onMarked,
}: MarkOrderBookedDialogProps) {
  const t = useTranslations('webshop_orders')
  const errorLocale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const [candidates, setCandidates] = useState<EntryCandidate[]>([])
  const [loading, setLoading] = useState(false)
  // The candidates could not be read: said in place of the list, with
  // "Försök igen", instead of reading as "none found".
  const [loadFailed, setLoadFailed] = useState(false)
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [failure, setFailure] = useDialogFailure(open)
  const [failures, setFailures] = useState<{ marked: number; rows: BulkMarkResult[] } | null>(null)

  // The days the orders were paid, first and last: one order has the same
  // day twice.
  const { firstDay, lastDay } = useMemo(() => {
    const days = orders.map((o) => o.paid_date ?? o.order_date).sort()
    return { firstDay: days[0], lastDay: days[days.length - 1] }
  }, [orders])
  // Signed sum per currency: a refund's total is negative.
  const totals = useMemo(() => {
    const byCurrency = new Map<string, number>()
    for (const order of orders) {
      const code = order.currency.toUpperCase()
      byCurrency.set(code, roundOre((byCurrency.get(code) ?? 0) + order.total))
    }
    return Array.from(byCurrency, ([code, total]) => formatCurrency(total, code)).join(' + ')
  }, [orders])

  const loadCandidates = useCallback(
    async (query: string, signal: { cancelled: boolean }) => {
      setLoading(true)
      try {
        const params = new URLSearchParams()
        params.set('status', 'posted')
        params.set('exclude_draft', 'true')
        params.set('limit', String(CANDIDATE_LIMIT))
        // Newest first: the manual booking is usually recent relative to the
        // window; default voucher order would surface the year's first
        // vouchers and hide the relevant ones behind the cap.
        params.set('sort_by', 'date_desc')
        if (query) {
          params.set('search', query)
        } else {
          params.set('date_from', addDaysIso(firstDay, -WINDOW_DAYS))
          params.set('date_to', addDaysIso(lastDay, WINDOW_DAYS))
        }
        const res = await fetch(`/api/bookkeeping/journal-entries?${params}`)
        if (!res.ok) throw new Error(`list failed: ${res.status}`)
        const json = (await res.json()) as { data: EntryCandidate[] }
        if (signal.cancelled) return
        const found = json.data ?? []
        setCandidates(found)
        // Only a verifikat the list shows is linked, never one a new search hid.
        setSelected((id) => (found.some((entry) => entry.id === id) ? id : ''))
        setLoadFailed(false)
      } catch {
        if (signal.cancelled) return
        setCandidates([])
        setLoadFailed(true)
      } finally {
        if (!signal.cancelled) setLoading(false)
      }
    },
    [firstDay, lastDay],
  )

  // (Re)load when the dialog opens or the search changes (debounced).
  useEffect(() => {
    if (!open) return
    const signal = { cancelled: false }
    const timer = setTimeout(() => void loadCandidates(search.trim(), signal), 250)
    return () => {
      signal.cancelled = true
      clearTimeout(timer)
    }
  }, [open, search, loadCandidates])

  // Reset transient state when the dialog closes.
  useEffect(() => {
    if (open) return
    setCandidates([])
    setSearch('')
    setSelected('')
    setFailures(null)
  }, [open])

  const [order] = orders
  const several = orders.length > 1
  const unpaidCount = orders.filter((o) => o.row_type === 'order' && !o.is_paid).length

  async function handleConfirm() {
    setFailure(null)
    setSubmitting(true)
    try {
      const link = selected ? { journal_entry_id: selected } : {}
      const res = await fetch(
        several ? '/api/webshop-orders/bulk-mark-booked' : `/api/webshop-orders/${order.id}/mark-booked`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(several ? { order_ids: orders.map((o) => o.id), ...link } : link),
        },
      )
      const json = await res.json()
      if (!res.ok || json.error) {
        setFailure(`${several ? t('mark_bulk_failed') : t('mark_failed')}: ${getErrorMessage(json, {
            context: 'transaction',
            statusCode: res.status,
            locale: errorLocale,
          })}`)
        return
      }
      onMarked()
      if (several) {
        const { results, marked_count } = json.data as { results: BulkMarkResult[]; marked_count: number }
        const failed = results.filter((r) => !r.success)
        if (failed.length > 0) {
          setFailures({ marked: marked_count, rows: failed })
          return
        }
        toast({ title: t('mark_bulk_done', { count: marked_count }), variant: 'success' })
      }
      onOpenChange(false)
    } catch {
      setFailure(several ? t('mark_bulk_failed') : t('mark_failed'))
    } finally {
      setSubmitting(false)
    }
  }

  if (!order) return null

  return (
    // Open until the answer is in: it may hold orders that could not be marked.
    <Dialog open={open} onOpenChange={(next) => !submitting && onOpenChange(next)}>
      <DialogContent size="form">
        <DialogHeader>
          {/* data-ph-mask: the order number is user data */}
          <DialogTitle data-ph-mask="">
            {several
              ? t('mark_bulk_title', { count: orders.length })
              : order.row_type === 'refund'
                ? t('mark_refund_title', { number: order.order_number })
                : t('mark_title', { number: order.order_number })}
          </DialogTitle>
          <DialogDescription>
            {firstDay === lastDay
              ? formatDate(firstDay)
              : t('mark_bulk_days', { from: formatDate(firstDay), to: formatDate(lastDay) })}
            {' · '}
            {totals}
          </DialogDescription>
        </DialogHeader>

        {failures ? (
          <div className="space-y-4">
            <p className="text-sm">
              {t('mark_bulk_partial_summary', { marked: failures.marked, failed: failures.rows.length })}
            </p>
            <div className="space-y-2">
              <p className="text-xs font-medium text-muted-foreground">{t('mark_bulk_failed_heading')}</p>
              <ul className="space-y-1">
                {failures.rows.map((r) => (
                  <li key={r.order_id} className="text-xs" data-ph-mask="">
                    <span className="tabular-nums">{r.order_number ?? r.order_id}</span>
                    {': '}
                    <span className="text-muted-foreground">
                      {getErrorMessage(r.error, { locale: errorLocale, fallback: t('bulk_unknown_error') })}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        ) : (
        <>
        <p className="text-sm text-muted-foreground">
          {several ? t('mark_bulk_description') : t('mark_description')}
        </p>
        {several && unpaidCount > 0 && (
          <p className="text-sm">{t('mark_bulk_unpaid', { count: unpaidCount })}</p>
        )}

        <div className="space-y-2">
          <p className="text-xs font-medium text-muted-foreground">{t('mark_link_label')}</p>
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t('mark_link_search_placeholder')}
            aria-label={t('mark_link_search_placeholder')}
          />
          {loading ? (
            <LateReveal className="space-y-1 p-1" role="status" aria-label={t('mark_link_loading')}>
              {[1, 2, 3].map((i) => (
                <Skeleton key={i} className="h-9 w-full" />
              ))}
            </LateReveal>
          ) : loadFailed ? (
            <LoadError onRetry={() => void loadCandidates(search.trim(), { cancelled: false })} />
          ) : candidates.length === 0 ? (
            <p className="py-3 text-sm text-muted-foreground">{t('mark_link_empty')}</p>
          ) : (
            <div
              role="radiogroup"
              aria-label={t('mark_link_label')}
              className="max-h-56 space-y-1 overflow-y-auto p-1"
            >
              {candidates.map((entry) => {
                const active = selected === entry.id
                const gross = candidateGross(entry)
                return (
                  <button
                    key={entry.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => setSelected(active ? '' : entry.id)}
                    className={cn(
                      'flex w-full items-center gap-3 rounded-sm px-2 py-2 text-left text-[13px] transition-colors duration-150',
                      active ? 'bg-secondary text-foreground' : 'hover:bg-secondary/60',
                    )}
                  >
                    <span className="w-12 shrink-0 font-medium tabular-nums">
                      {formatVoucher(entry)}
                    </span>
                    <span className="shrink-0 tabular-nums text-muted-foreground">
                      {formatDate(entry.entry_date)}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{entry.description}</span>
                    <span className="shrink-0 text-right tabular-nums">
                      {gross != null ? formatCurrency(gross) : ''}
                    </span>
                  </button>
                )
              })}
            </div>
          )}
          <p className="text-xs text-muted-foreground">
            {candidates.length >= CANDIDATE_LIMIT
              ? t('mark_link_capped', { count: CANDIDATE_LIMIT })
              : t('mark_link_optional_hint')}
          </p>
          {several && selected && (
            <p className="text-sm">{t('mark_bulk_link', { count: orders.length })}</p>
          )}
        </div>

        </>
        )}

        <DialogFooter>
          {failure ? (
            <DialogFailure>{failure}</DialogFailure>
          ) : !failures ? (
            <DialogConsequence>{t('mark_consequence')}</DialogConsequence>
          ) : null}
          {failures ? (
            <Button variant="outline" onClick={() => onOpenChange(false)}>
              {t('bulk_close')}
            </Button>
          ) : (
            <>
              <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={submitting}>
                {t('cancel')}
              </Button>
              <Button onClick={handleConfirm} loading={submitting}>
                {submitting
                  ? t('mark_submitting')
                  : several
                    ? t('bulk_mark_action', { count: orders.length })
                    : t('mark_confirm')}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
