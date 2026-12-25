'use client'

// Periodiseringar: running accrual schedules (förutbetalda kostnader 17xx,
// upplupna kostnader 29xx / förutbetalda intäkter 29xx, upplupna intäkter
// 17xx) created from invoice lines or set up by hand (Ny periodisering,
// accounted#164). Not on the stays-Swedish list, so
// the chrome reads the `periodiseringar` namespace; account numbers and
// server error texts pass through as they are.

import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { CalendarDaysIcon, PlusIcon } from '@/components/icons'
import { PageHeader } from '@/components/ui/page-header'
import { HelpPopover } from '@/components/ui/help-popover'
import { AttnLine } from '@/components/ui/attn-line'
import { Badge } from '@/components/ui/badge'
import { TableSkeleton } from '@/components/ui/table-skeleton'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { TH_CLASS, TD_CLASS, QUIET_LINK_CLASS, HOVER_REVEAL_CLASS, RowFoldout } from '@/components/ui/dry-table'
import { useToast } from '@/components/ui/use-toast'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { cn, formatCurrency, formatDate, formatRowAmount } from '@/lib/utils'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { AccrualReplanDialog, canReplanSchedule } from '@/components/bookkeeping/AccrualReplanDialog'
import { accrualRemaining } from '@/lib/bookkeeping/accruals/remaining'
import { hasUnfinishedUndo, type ScheduleInvoice } from '@/lib/bookkeeping/accruals/unfinished-undo'
import { ManualAccrualDialog } from '@/components/bookkeeping/ManualAccrualDialog'
import { Button } from '@/components/ui/button'
import type {
  AccrualSchedule,
  AccrualScheduleInstallment,
  AccrualScheduleStatus,
} from '@/types'

type ScheduleWithInstallments = AccrualSchedule & ScheduleInvoice & {
  installments: AccrualScheduleInstallment[]
}

type StatusFilter = 'active' | 'completed' | 'all'

// Chips mark exceptions (design.md): Aktiv/Avslutad are normal states and
// render as muted text; only Makulerad deviates.
const SCHEDULE_STATUS_KEY: Record<AccrualScheduleStatus, 'status_active' | 'status_completed' | 'status_cancelled'> = {
  active: 'status_active',
  completed: 'status_completed',
  cancelled: 'status_cancelled',
}

/** A month the nightly run could not book: still pending, with the reason. */
function isBlockedInstallment(month: { status: string; last_error?: string | null }): boolean {
  return month.status === 'pending' && !!month.last_error
}

function monthLabel(periodMonth: string): string {
  return periodMonth.slice(0, 7)
}

export default function AccrualSchedulesPage() {
  const t = useTranslations('periodiseringar')
  const tNav = useTranslations('nav')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const { canWrite } = useCanWrite()
  const tAccruals = useTranslations('accruals')
  const tCommon = useTranslations('common')

  const [statusFilter, setStatusFilter] = useState<StatusFilter>('active')
  // Every schedule, read once: the segment picks among them.
  const [schedules, setSchedules] = useState<ScheduleWithInstallments[]>([])
  const [dueCount, setDueCount] = useState(0)
  const [isLoading, setIsLoading] = useState(true)
  // The last load's failure, said in the page (Stil v3 states), never a toast.
  const [loadError, setLoadError] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [postConfirmOpen, setPostConfirmOpen] = useState(false)
  const [dissolveTarget, setDissolveTarget] = useState<ScheduleWithInstallments | null>(null)
  const [replanTarget, setReplanTarget] = useState<ScheduleWithInstallments | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [cancelTarget, setCancelTarget] = useState<ScheduleWithInstallments | null>(null)

  const fetchSchedules = useCallback(async () => {
    try {
      const res = await fetch('/api/bookkeeping/accruals?status=all')
      const json = await res.json()
      if (!res.ok) throw new Error(getErrorMessage(json, { context: 'journal_entry', locale }))
      setSchedules(json.data ?? [])
      setDueCount(json.due_count ?? 0)
      setLoadError(null)
    } catch (error) {
      setLoadError(getErrorMessage(error, { context: 'journal_entry', locale }))
    } finally {
      setIsLoading(false)
    }
  }, [locale])

  useEffect(() => {
    fetchSchedules()
  }, [fetchSchedules])

  const active = schedules.filter((schedule) => schedule.status === 'active')
  const visible = statusFilter === 'all' ? schedules : schedules.filter((schedule) => schedule.status === statusFilter)

  function toggleExpanded(id: string) {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  async function handlePostDue() {
    try {
      const res = await fetch('/api/bookkeeping/accruals/post-due', { method: 'POST' })
      const json = await res.json()
      if (!res.ok) throw new Error(getErrorMessage(json, { context: 'journal_entry', locale }))
      const result = json.data as { posted: number; failed: number }
      await fetchSchedules()
      if (result.failed > 0) return t('post_partial_description', { posted: result.posted, failed: result.failed })
      toast({ title: t('post_done_title'), description: t('post_done_description', { posted: result.posted }) })
    } catch (error) {
      // Not swallowed: the confirm stays open and says it in its footer.
      return `${t('post_failed_title')}: ${getErrorMessage(error, { context: 'journal_entry', locale })}`
    }
  }

  async function handleDissolve() {
    if (!dissolveTarget) return
    try {
      const res = await fetch(`/api/bookkeeping/accruals/${dissolveTarget.id}/dissolve`, {
        method: 'POST',
      })
      const json = await res.json()
      if (!res.ok) throw new Error(getErrorMessage(json, { context: 'journal_entry', locale }))
      toast({
        title: t('dissolve_done_title'),
        description: t('dissolve_done_description', { amount: formatCurrency(json.data.amount) }),
      })
      // The list first: closed before it, the old row still offered what is done.
      await fetchSchedules()
      setDissolveTarget(null)
    } catch (error) {
      // Not swallowed: the confirm stays open and says it in its footer. The
      // list is read again: an answer that was lost may have booked it.
      void fetchSchedules()
      return `${t('dissolve_failed_title')}: ${getErrorMessage(error, { context: 'journal_entry', locale })}`
    }
  }

  // "Ångra" on a periodisering set up by hand: the months not yet posted go
  // and the posted ones are stornoed (POST /api/bookkeeping/accruals/[id]/cancel).
  // Also the way to finish the credit of an invoice that left a month standing.
  async function handleCancel() {
    if (!cancelTarget) return
    try {
      const res = await fetch(`/api/bookkeeping/accruals/${cancelTarget.id}/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      const json = await res.json()
      if (!res.ok) throw new Error(getErrorMessage(json, { context: 'journal_entry', locale }))
      const result = json.data as { status: 'cancelled' | 'active'; failed_reversals: number }
      toast(
        result.status === 'cancelled'
          ? { title: tAccruals('cancel_done') }
          : { title: tAccruals('cancel_failed'), description: tAccruals('cancel_partial', { count: result.failed_reversals }), variant: 'destructive' },
      )
      await fetchSchedules()
      setCancelTarget(null)
    } catch (error) {
      // As handleDissolve: said in the footer, and the list is read again.
      void fetchSchedules()
      return `${tAccruals('cancel_failed')}: ${getErrorMessage(error, { context: 'journal_entry', locale })}`
    }
  }

  const blockedInstallments = useMemo(
    () =>
      schedules.reduce(
        (count, schedule) =>
          count +
          schedule.installments.filter(isBlockedInstallment).length,
        0,
      ),
    [schedules],
  )

  const dissolveRemaining = dissolveTarget ? accrualRemaining(dissolveTarget) : 0

  return (
    <div className="space-y-8">
      <PageHeader
        title={tNav('periodiseringar')}
        help={
          <HelpPopover>
            <p>{t('help')}</p>
          </HelpPopover>
        }
        action={canWrite ? <Button size="toolbar" onClick={() => setCreateOpen(true)}><PlusIcon className="h-4 w-4" />{tAccruals('manual_title')}</Button> : undefined}
      />

      {loadError && schedules.length > 0 ? (
        <AttnLine action={{ label: tCommon('retry'), onClick: () => void fetchSchedules() }}>
          {tCommon('refresh_failed')}
        </AttnLine>
      ) : blockedInstallments > 0 || dueCount > 0 ? (
        // A month that failed is still due, so it comes first: "books by
        // itself every night" is untrue of it.
        <AttnLine
          action={canWrite && dueCount > 0 ? { label: t('post_due'), onClick: () => setPostConfirmOpen(true) } : undefined}
        >
          {blockedInstallments > 0
            ? t('blocked_months', { count: blockedInstallments })
            : `${t('due_months', { count: dueCount })} ${t('due_nightly')}`}
        </AttnLine>
      ) : null}

      {/* Toolbar: status seg (concept scene 33) */}
      <SegmentedControl
        value={statusFilter}
        onChange={setStatusFilter}
        options={[
          { value: 'active', label: t('filter_active'), count: isLoading ? undefined : active.length },
          { value: 'completed', label: t('filter_completed') },
          { value: 'all', label: t('filter_all') },
        ]}
      />

      {isLoading ? (
        <TableSkeleton
          rows={3}
          columns={[
            { bar: 'w-56', cell: 'w-full' },
            { bar: 'w-24' },
            { bar: 'w-40' },
            { bar: 'w-20', right: true },
          ]}
        />
      ) : loadError && schedules.length === 0 ? (
        <LoadError title={t('load_failed')} description={loadError} onRetry={() => void fetchSchedules()} />
      ) : visible.length === 0 && statusFilter !== 'all' ? (
        // The segment narrows the list: none under it is a no-hits line
        // with the way to every periodisering, not the first-time copy.
        <p className="px-1 py-3 text-[13px] text-muted-foreground">
          {statusFilter === 'active' ? t('empty_active_line') : t('empty_completed_line')}{' '}
          <button type="button" className={QUIET_LINK_CLASS} onClick={() => setStatusFilter('all')}>
            {t('show_all')}
          </button>
        </p>
      ) : schedules.length === 0 ? (
        <EmptyState
          icon={CalendarDaysIcon}
          title={t('empty_title')}
          description={t('empty_description')}
        />
      ) : (
        <>
          <div className="-mx-2 overflow-x-auto" role="region" aria-label={tNav('periodiseringar')}>
            <table className="w-full border-collapse text-[13px]">
              <thead>
                <tr>
                  <th className={TH_CLASS}>{t('col_description')}</th>
                  <th className={TH_CLASS}>{t('col_account')}</th>
                  <th className={TH_CLASS}>{t('col_period')}</th>
                  <th className={cn(TH_CLASS, 'text-right')}>{t('col_total')}</th>
                  <th className={cn(TH_CLASS, 'text-right')}>{t('col_remaining')}</th>
                  <th className={TH_CLASS}>{t('col_status')}</th>
                  <th className={cn(TH_CLASS, 'w-56')} />
                </tr>
              </thead>
              <tbody className="stagger-enter">
                {visible.map((schedule) => {
                  const remaining = accrualRemaining(schedule)
                  const unfinishedUndo = hasUnfinishedUndo(schedule)
                  // The notice above says to open the row that failed: this marks which one.
                  const hasBlockedMonth = schedule.status !== 'cancelled' && schedule.installments.some(isBlockedInstallment)
                  const isOpen = expanded.has(schedule.id)
                  const sourceHref = schedule.supplier_invoice_id
                    ? `/supplier-invoices/${schedule.supplier_invoice_id}`
                    : schedule.invoice_id
                      ? `/invoices/${schedule.invoice_id}`
                      : null
                  return (
                    <Fragment key={schedule.id}>
                      <tr
                        className="group cursor-pointer transition-colors duration-150 hover:bg-secondary/35"
                        onClick={() => toggleExpanded(schedule.id)}
                      >
                        {/* One line per row (convention 4): the source
                            invoice link lives in the foldout below. */}
                        <td className={cn(TD_CLASS, 'max-w-[320px]')}>
                          <span className="block truncate" title={schedule.description ?? ''}>
                            {schedule.description || '-'}
                          </span>
                        </td>
                        <td className={cn(TD_CLASS, 'whitespace-nowrap tabular-nums text-muted-foreground')}>
                          {schedule.balance_account} → {schedule.target_account}
                        </td>
                        <td className={cn(TD_CLASS, 'whitespace-nowrap date-figures text-muted-foreground')}>
                          {t('period_range', {
                            from: formatDate(schedule.period_start),
                            to: formatDate(schedule.period_end),
                          })}
                        </td>
                        <td className={cn(TD_CLASS, 'whitespace-nowrap text-right tabular-nums')}>
                          {formatRowAmount(schedule.total_amount)}
                        </td>
                        <td className={cn(TD_CLASS, 'whitespace-nowrap text-right tabular-nums')}>
                          {formatRowAmount(remaining)}
                        </td>
                        <td className={cn(TD_CLASS, 'whitespace-nowrap')}>
                          {schedule.status === 'cancelled' ? (
                            <Badge variant="outline" className="font-normal">
                              {t(SCHEDULE_STATUS_KEY.cancelled)}
                            </Badge>
                          ) : unfinishedUndo || hasBlockedMonth ? (
                            <Badge variant="destructive" className="font-normal">{t('installment_error')}</Badge>
                          ) : (
                            <span className="text-xs text-muted-foreground">
                              {t(SCHEDULE_STATUS_KEY[schedule.status])}
                            </span>
                          )}
                        </td>
                        <td className={cn(TD_CLASS, 'whitespace-nowrap text-right')}>
                          {canWrite && canReplanSchedule(schedule) && !unfinishedUndo && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation()
                                setReplanTarget(schedule)
                              }}
                              className={cn(QUIET_LINK_CLASS, HOVER_REVEAL_CLASS, 'mr-4')}
                            >
                              {tAccruals('replan_action')}
                            </button>
                          )}
                          {canWrite && schedule.status === 'active' && remaining > 0 && !unfinishedUndo && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation()
                                setDissolveTarget(schedule)
                              }}
                              className={cn(QUIET_LINK_CLASS, HOVER_REVEAL_CLASS)}
                            >
                              {t('dissolve_now')}
                            </button>
                          )}
                          {canWrite && schedule.status !== 'cancelled' && (schedule.source_kind === 'manual' || unfinishedUndo) && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation()
                                setCancelTarget(schedule)
                              }}
                              className={cn(QUIET_LINK_CLASS, HOVER_REVEAL_CLASS, 'ml-4')}
                            >
                              {tAccruals('cancel_action')}
                            </button>
                          )}
                        </td>
                      </tr>
                      {isOpen && (
                        <tr data-no-stagger className="hover:bg-transparent">
                          <td colSpan={7} className="border-b-hairline bg-muted/30 p-0">
                            <RowFoldout>
                              <div className="space-y-3 px-6 py-4">
                                {sourceHref && (
                                  <Link href={sourceHref} className={QUIET_LINK_CLASS}>
                                    {schedule.supplier_invoice_id
                                      ? t('source_supplier_invoice')
                                      : t('source_customer_invoice')}
                                  </Link>
                                )}
                                {schedule.source_kind === 'manual' && (schedule.origin_journal_entry_id ? (
                                  <Link href={`/bookkeeping/${schedule.origin_journal_entry_id}`} className={QUIET_LINK_CLASS}>
                                    {tAccruals('source_origin')}
                                  </Link>
                                ) : (
                                  <span className="text-xs text-muted-foreground">{tAccruals('source_opening_balance')}</span>
                                ))}
                                <table className="w-full text-sm">
                                  <thead>
                                    <tr className="text-left text-xs font-medium text-muted-foreground">
                                      <th className="pb-2">{t('col_month')}</th>
                                      <th className="pb-2 text-right">{t('col_amount')}</th>
                                      <th className="pb-2 pl-6">{t('col_status')}</th>
                                      <th className="pb-2 pl-6">{t('col_voucher')}</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {schedule.installments.map((installment) => (
                                      <tr key={installment.id} className="border-t-hairline">
                                        <td className="py-1.5 tabular-nums">
                                          {monthLabel(installment.period_month)}
                                        </td>
                                        <td className="py-1.5 text-right tabular-nums">
                                          {formatRowAmount(installment.amount)}
                                        </td>
                                        <td className="py-1.5 pl-6">
                                          {installment.status === 'cancelled' ? (
                                            <Badge variant="outline" className="font-normal">{t('status_cancelled')}</Badge>
                                          ) : installment.last_error && schedule.status !== 'cancelled' ? (
                                            <span className="inline-flex items-center gap-1.5">
                                              <Badge variant="destructive" className="font-normal">{t('installment_error')}</Badge>
                                              <span className="text-xs text-muted-foreground">
                                                {installment.last_error}
                                              </span>
                                            </span>
                                          ) : installment.status === 'posted' ? (
                                            <span className="text-xs text-muted-foreground">{t('installment_posted')}</span>
                                          ) : (
                                            <span className="text-xs text-muted-foreground">{t('installment_pending')}</span>
                                          )}
                                        </td>
                                        <td className="py-1.5 pl-6">
                                          {installment.journal_entry_id ? (
                                            <Link
                                              href={`/bookkeeping/${installment.journal_entry_id}`}
                                              className="text-xs underline-offset-[3px] hover:underline"
                                            >
                                              {t('open_voucher')}
                                            </Link>
                                          ) : (
                                            <span className="text-xs text-muted-foreground">-</span>
                                          )}
                                        </td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                            </RowFoldout>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  )
                })}
              </tbody>
            </table>
          </div>
        </>
      )}

      <AccrualReplanDialog
        schedule={replanTarget}
        onOpenChange={(open) => !open && setReplanTarget(null)}
        onReplanned={() => {
          setReplanTarget(null)
          void fetchSchedules()
        }}
      />

      <ConfirmDialog
        open={postConfirmOpen}
        onOpenChange={setPostConfirmOpen}
        title={t('post_confirm_title')}
        description={t('post_confirm_description', { count: dueCount })}
        confirmLabel={t('post_confirm')}
        onConfirm={handlePostDue}
      />

      <ConfirmDialog
        open={dissolveTarget !== null}
        onOpenChange={(open) => !open && setDissolveTarget(null)}
        title={t('dissolve_confirm_title')}
        description={
          dissolveTarget
            ? t('dissolve_confirm_description', { amount: formatCurrency(dissolveRemaining) })
            : undefined
        }
        confirmLabel={t('dissolve_now')}
        onConfirm={handleDissolve}
      >
        {dissolveTarget && (
          <div className="space-y-1 text-sm">
            <p className="font-medium">{dissolveTarget.description || t('fallback_description')}</p>
            <p className="tabular-nums text-muted-foreground">
              {dissolveTarget.target_account} ← {dissolveTarget.balance_account} ·{' '}
              {t('period_range', {
                from: formatDate(dissolveTarget.period_start),
                to: formatDate(dissolveTarget.period_end),
              })}
            </p>
          </div>
        )}
      </ConfirmDialog>

      <ConfirmDialog
        open={cancelTarget !== null}
        onOpenChange={(open) => !open && setCancelTarget(null)}
        title={tAccruals('cancel_title')}
        description={
          !cancelTarget
            ? undefined
            : hasUnfinishedUndo(cancelTarget)
              ? tAccruals('cancel_rest_description')
              : tAccruals('cancel_description', {
                  posted: cancelTarget.installments.filter((i) => i.status === 'posted').length,
                  account: cancelTarget.balance_account,
                })
        }
        confirmLabel={tAccruals('cancel_confirm')}
        destructive
        onConfirm={handleCancel}
      >
        {cancelTarget && (
          <div className="space-y-1 text-sm">
            <p className="font-medium">{cancelTarget.description || t('fallback_description')}</p>
            <p className="tabular-nums text-muted-foreground">
              {cancelTarget.target_account} ← {cancelTarget.balance_account} ·{' '}
              {formatCurrency(cancelTarget.total_amount)}
            </p>
          </div>
        )}
      </ConfirmDialog>

      <ManualAccrualDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreated={() => {
          // A new one is active: shown whatever segment was open.
          setStatusFilter('active')
          void fetchSchedules()
        }}
      />
    </div>
  )
}
