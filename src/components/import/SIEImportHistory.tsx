'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { createSIEHistoryPollGate, startSIEHistoryPolling, type SIEHistoryPollGate } from '@/lib/import/sie-history-poll'
import { ArrowUturnLeftIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { LoadError } from '@/components/ui/empty-state'
import { AttnLine } from '@/components/ui/attn-line'
import { useToast } from '@/components/ui/use-toast'
import { DestructiveConfirmDialog } from '@/components/ui/destructive-confirm-dialog'
import { useDialogFailure } from '@/components/ui/dialog'
import { MigrationRestartOffer } from '@/components/import/MigrationRestartOffer'
import { TH_CLASS, TD_CLASS } from '@/components/ui/dry-table'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { cn, formatDate } from '@/lib/utils'
import Link from 'next/link'
import SIELegacyRecoveryPanel from './SIELegacyRecoveryPanel'
import { announceSIEHoldsChanged } from '@/lib/import/sie-holds-client'
import { ImportHistorySkeleton, ImportStatus } from './import-history-parts'
import { useViewerLock } from '@/components/ui/viewer-lock'

const PAGE_SIZE = 20

/**
 * Subset of the sie_imports row (GET /api/import/sie) actually rendered here.
 * `status` stays a plain string: the DB CHECK also allows values this table
 * never renders specially (e.g. the legacy 'mapped'), which fall back to raw
 * muted text instead of crashing on a missing translation key.
 */
interface SIEImportListRow {
  id: string
  filename: string
  fiscal_year_start: string | null
  fiscal_year_end: string | null
  transactions_count: number
  status: string
  job_state?: string | null
  job_kind?: string | null
  /** job_result->>repairOutcome: the route leaves the rest of job_result out. */
  repair_outcome?: string | null
  /** When support removed this undone import from the ledger (job_result.support_removal). */
  removed_at?: string | null
  imported_at: string | null
  created_at: string
}

const STATUS_LABEL_KEY: Record<string, string> = {
  completed: 'sie_history_status_completed',
  undone: 'sie_history_status_undone',
  replaced: 'sie_history_status_replaced',
  failed: 'sie_history_status_failed',
  pending: 'sie_history_status_pending',
}

/**
 * Chips mark exceptions: the normal 'completed'
 * state renders as muted text; only deviating states get a Badge.
 */
const STATUS_BADGE_VARIANT: Record<string, 'secondary' | 'warning' | 'destructive'> = {
  undone: 'secondary',
  replaced: 'secondary',
  failed: 'destructive',
  pending: 'warning',
}

/**
 * History of past SIE imports with per-row undo for completed ones.
 * Rendered fold-open from the 'Tidigare SIE-importer' row on the import tab.
 */
export default function SIEImportHistory() {
  const t = useTranslations('import')
  const tCommon = useTranslations('common')
  const { canWrite, lockedTitle } = useViewerLock()
  const { toast } = useToast()
  const [rows, setRows] = useState<SIEImportListRow[] | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [pendingUndo, setPendingUndo] = useState<SIEImportListRow | null>(null)
  const [undoFailure, setUndoFailure] = useDialogFailure(pendingUndo !== null)
  const [reviewImport, setReviewImport] = useState<SIEImportListRow | null>(null)
  const [offset, setOffset] = useState(0)
  const [total, setTotal] = useState(0)
  const requestVersion = useRef(0)
  const reviewTrigger = useRef<HTMLButtonElement | null>(null)
  const pollGate = useRef<SIEHistoryPollGate | null>(null)

  const fetchImports = useCallback(async (signal?: AbortSignal) => {
    const version = ++requestVersion.current
    try {
      const res = await fetch(`/api/import/sie?limit=${PAGE_SIZE}&offset=${offset}`, { signal })
      if (signal?.aborted || version !== requestVersion.current) return
      if (!res.ok) {
        setLoadFailed(true)
        return
      }
      const data = await res.json()
      if (signal?.aborted || version !== requestVersion.current) return
      const list: SIEImportListRow[] = Array.isArray(data.data) ? data.data : []
      setRows(list)
      pollGate.current?.record(list, Date.now())
      setTotal(data.count ?? 0)
      setLoadFailed(false)
    } catch {
      if (signal?.aborted || version !== requestVersion.current) return
      setLoadFailed(true)
    }
  }, [offset])

  // Every 5 s while a job moves, slower while nothing changes, never while
  // the tab is hidden (lib/import/sie-history-poll.ts). A new page starts over.
  useEffect(() => {
    const controller = new AbortController()
    pollGate.current = createSIEHistoryPollGate()
    startSIEHistoryPolling({
      gate: pollGate.current,
      fetchPage: () => fetchImports(controller.signal),
      isVisible: () => document.visibilityState !== 'hidden',
      signal: controller.signal,
    })
    return () => controller.abort()
  }, [fetchImports])

  // The route acknowledges the durable undo job; history polls its progress.
  // Answers false when the undo failed: the confirm stays open and says why (failure).
  const handleUndoConfirm = useCallback(async (): Promise<boolean | void> => {
    if (!pendingUndo) return
    setUndoFailure(null)
    try {
      const res = await fetch(`/api/import/sie/${pendingUndo.id}/undo`, { method: 'DELETE' })
      const data = await res.json()

      if (!res.ok) {
        setUndoFailure(`${t('sie_history_undo_failed')}: ${getErrorMessage(data)}`)
        return false
      }
      announceSIEHoldsChanged()

      toast({
        title: t('sie_history_undo_success_title'),
        description: t('sie_job.queued'),
      })
      await fetchImports()
    } catch (err) {
      setUndoFailure(`${t('sie_history_undo_failed')}: ${getErrorMessage(err)}`)
      return false
    }
  }, [pendingUndo, fetchImports, setUndoFailure, t, toast])

  const fiscalYearLabel = (row: SIEImportListRow): string => {
    if (row.fiscal_year_start && row.fiscal_year_end) {
      return t('sie_history_fiscal_year_range', {
        start: formatDate(row.fiscal_year_start),
        end: formatDate(row.fiscal_year_end),
      })
    }
    if (row.fiscal_year_start) return formatDate(row.fiscal_year_start)
    if (row.fiscal_year_end) return formatDate(row.fiscal_year_end)
    return '-'
  }

  const statusCell = (status: string) => {
    const labelKey = STATUS_LABEL_KEY[status]
    return <ImportStatus label={labelKey ? t(labelKey) : status} variant={STATUS_BADGE_VARIANT[status]} />
  }

  if (loadFailed && rows === null) {
    return <LoadError title={t('sie_history_load_error')} onRetry={() => void fetchImports()} />
  }

  if (rows === null) {
    return <ImportHistorySkeleton />
  }

  if (rows.length === 0 && offset === 0) {
    return <p className="px-1 text-xs leading-5 text-muted-foreground">{t('sie_history_empty')}</p>
  }

  const confirmDescription = t('sie_job.undoConfirm')

  return (
    <div>
      {loadFailed && (
        <AttnLine className="mb-3" action={{ label: tCommon('retry'), onClick: () => void fetchImports() }}>
          {tCommon('refresh_failed')}
        </AttnLine>
      )}
      <div className="-mx-2 overflow-x-auto">
        <table className="w-full border-collapse text-[13px]">
          <thead>
            <tr>
              <th className={TH_CLASS}>{t('sie_history_col_file')}</th>
              <th className={TH_CLASS}>{t('sie_history_col_date')}</th>
              <th className={TH_CLASS}>{t('sie_history_col_fiscal_year')}</th>
              <th className={cn(TH_CLASS, 'text-right')}>{t('sie_history_col_vouchers')}</th>
              <th className={TH_CLASS}>{t('sie_history_col_status')}</th>
              <th className={TH_CLASS}>
                <span className="sr-only">{t('sie_history_undo_button')}</span>
              </th>
            </tr>
          </thead>
          <tbody className="stagger-enter">
            {rows.map((row) => (
              <tr key={row.id} className="transition-colors duration-150 hover:bg-secondary/35">
                <td className={TD_CLASS}>{row.filename}</td>
                <td className={cn(TD_CLASS, 'whitespace-nowrap date-figures')}>
                  {formatDate(row.imported_at ?? row.created_at)}
                </td>
                <td className={cn(TD_CLASS, 'whitespace-nowrap tabular-nums')}>
                  {fiscalYearLabel(row)}
                </td>
                <td className={cn(TD_CLASS, 'text-right tabular-nums')}>{row.transactions_count}</td>
                <td className={TD_CLASS}>{row.repair_outcome === 'stopped' ? t('sie_job.repairStopped') : row.removed_at ? t('sie_job.removed') : row.job_state ? t(`sie_job.states.${row.job_state}`) : statusCell(row.status)}</td>
                <td className={cn(TD_CLASS, 'text-right')}>
                  {row.job_state && !['completed','undone','failed'].includes(row.job_state) && (
                    <Link className="text-primary underline underline-offset-[3px]" href={`/import?mode=sie&job=${row.id}`}>{t('sie_job.open')}</Link>
                  )}
                  {row.job_state === 'completed' && row.job_kind !== 'duplicate_repair' && (
                    <Button
                      variant="outline"
                      className="text-destructive hover:text-destructive"
                      onClick={() => setPendingUndo(row)}
                      disabled={!canWrite}
                      title={lockedTitle}
                    >
                      <ArrowUturnLeftIcon className="h-4 w-4" />
                      {t('sie_history_undo_button')}
                    </Button>
                  )}
                  {!row.job_state && (
                    <Button variant="outline" onClick={event => {
                      reviewTrigger.current = event.currentTarget
                      setReviewImport(row)
                    }}>
                      {t('sie_recovery.review')}
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {(total > PAGE_SIZE || offset > 0) && (
        <nav className="mt-4 flex flex-wrap items-center justify-end gap-3" aria-label={t('sie_recovery.pagination')}>
          <span className="text-xs tabular-nums text-muted-foreground">{t('sie_recovery.page', { page: offset / PAGE_SIZE + 1 })}</span>
          <Button variant="outline" disabled={offset === 0} onClick={() => {
            setRows(null)
            setOffset(value => Math.max(0, value - PAGE_SIZE))
          }}>{t('sie_recovery.previous')}</Button>
          <Button variant="outline" disabled={offset + PAGE_SIZE >= total} onClick={() => {
            setRows(null)
            setOffset(value => value + PAGE_SIZE)
          }}>{t('sie_recovery.next')}</Button>
        </nav>
      )}

      {reviewImport && (
        <SIELegacyRecoveryPanel key={reviewImport.id} importId={reviewImport.id} filename={reviewImport.filename}
          onClose={() => setReviewImport(null)} onCloseAutoFocus={() => reviewTrigger.current?.focus()} />
      )}

      <DestructiveConfirmDialog
        open={pendingUndo !== null}
        onOpenChange={(open) => {
          if (!open) setPendingUndo(null)
        }}
        title={t('sie_history_undo_confirm_title')}
        description={confirmDescription}
        confirmLabel={t('sie_history_undo_confirm_label')}
        onConfirm={handleUndoConfirm}
        failure={undoFailure}
      >
        <MigrationRestartOffer />
      </DestructiveConfirmDialog>
    </div>
  )
}
