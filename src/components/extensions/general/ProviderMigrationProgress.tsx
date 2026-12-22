'use client'

import MigrationSkippedRecords from './MigrationSkippedRecords'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { RowFailure } from '@/components/ui/row-failure'
import { Progress } from '@/components/ui/progress'
import { failureEndsPolling } from '@/lib/http/failed-request'
import {
  MIGRATION_RESOURCES, emptyMigrationRegisters, migrationProgress, migrationIssueKind, migrationJobErrorMessageKey,
  migrationNotedCounts, migrationRecordsNotImported, migrationRefusalMessageValues, migrationRefusals,
  type MigrationResource, type ProviderMigrationStatus,
} from '@/lib/providers/migration-contract'
import { migrationStatusPollDelay } from '@/lib/providers/migration-status-poll'
import ProviderMigrationIssues, { migrationProviderName } from './ProviderMigrationIssues'
import { inPlaceSentence, leftOutSentences } from './migration-in-place'

const ROOT = '/api/extensions/ext/arcim-migration/migration-jobs'

/** What came in, from the finished job's own counts (null when nothing did), and what it left out. */
function reviewOpening(t: (key: string, values?: Record<string, string | number>) => string,
  status: ProviderMigrationStatus): { title: string | null; leftOut: string[] } {
  const { job, counts } = status
  const imported = (resource: MigrationResource) => counts.find(row => row.resource === resource)?.imported ?? 0
  const leftOut = leftOutSentences(t, migrationProviderName(job.provider), {
    unpaidSupplierInvoicesOnly: job.provider === 'fortnox' && job.resources.includes('supplierInvoices')
      && !job.refused_resources?.supplierInvoices && !job.fiscal_year_scope?.allSupplierInvoices,
    emptyRegisters: emptyMigrationRegisters(job, counts),
  })
  // A refused register has no counts row either, so it is never "everything".
  const everything = leftOut.length === 0 && MIGRATION_RESOURCES.every(resource =>
    counts.some(row => row.resource === resource && row.skipped === 0 && migrationRecordsNotImported(row) === 0))
  return { leftOut, title: inPlaceSentence(t, { customers: imported('customers'), suppliers: imported('suppliers'),
    invoices: imported('salesInvoices') + imported('supplierInvoices') }, everything) }
}

export default function ProviderMigrationProgress({ jobId, onResult, onReconnect, onRegistersReady, followUp }: {
  onReconnect: (status: ProviderMigrationStatus) => void
  jobId: string
  onResult: (status: ProviderMigrationStatus) => void
  onRegistersReady?: (status: ProviderMigrationStatus) => void
  followUp?: ReactNode
}) {
  const t = useTranslations('extensions')
  const [status, setStatus] = useState<ProviderMigrationStatus | null>(null)
  /** The status read failed: read again (retrying), or not after an answer that stays the same (stopped). */
  const [disconnected, setDisconnected] = useState<'retrying' | 'stopped' | null>(null)
  const [busy, setBusy] = useState<'retry' | 'accept' | null>(null)
  const [actionFailed, setActionFailed] = useState<'retry' | 'accept' | null>(null)
  const [refresh, setRefresh] = useState(0)
  const onResultRef = useRef(onResult)
  const readyRef = useRef(onRegistersReady)
  useEffect(() => { readyRef.current = onRegistersReady }, [onRegistersReady])
  useEffect(() => { onResultRef.current = onResult }, [onResult])

  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let lastNudge = 0
    // Reads made so far: quick for the first minute, then slower
    // (lib/providers/migration-status-poll.ts).
    let polls = 0
    let reading = false
    // A finished job, one waiting for the person, or an answer that stays the same: no more reads.
    let done = false
    async function poll() {
      // A hidden tab reads nothing and arms no timer: showing it again reads at once (below).
      if (document.visibilityState !== 'visible') return
      reading = true
      polls += 1
      try {
        const response = await fetch(`${ROOT}?jobId=${encodeURIComponent(jobId)}`, { signal: controller.signal, cache: 'no-store' })
        if (!response.ok) throw Object.assign(new Error('status unavailable'), { status: response.status })
        const data = await response.json() as { data: ProviderMigrationStatus }
        if (controller.signal.aborted) return
        setStatus(data.data)
        setDisconnected(null)
        // Documents follow the completed register fetch, independently of review decisions.
        if (data.data.job.phase === 'completed') readyRef.current?.(data.data)
        if (data.data.job.state === 'completed') {
          done = true
          onResultRef.current(data.data)
          return
        }
        if (data.data.job.state === 'needs_attention') { done = true; return }
        // Cron remains authoritative. This nudge also allows local development
        // to make progress without a hosted scheduler.
        if (Date.now() - lastNudge > 30_000) {
          lastNudge = Date.now()
          void fetch(`${ROOT}/run`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jobId }), signal: controller.signal }).catch(() => {}) // a nudge only: the cron runs the job, and the poll above reports it
        }
      } catch (failure) {
        if (controller.signal.aborted) return
        // A refused session or a job the server does not know answers the same again: stop asking.
        if (failureEndsPolling(failure)) { done = true; setDisconnected('stopped'); return }
        setDisconnected('retrying')
      } finally {
        reading = false
      }
      if (!controller.signal.aborted) {
        timer = setTimeout(() => { timer = undefined; void poll() }, migrationStatusPollDelay(polls))
      }
    }
    // Back in view: read now instead of at the next timer, unless a read is
    // already on its way or there is nothing left to ask.
    function onVisibilityChange() {
      if (document.visibilityState !== 'visible' || reading || done || controller.signal.aborted) return
      if (timer) { clearTimeout(timer); timer = undefined }
      void poll()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    void poll()
    return () => {
      controller.abort()
      if (timer) clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [jobId, refresh])

  const act = useCallback(async (action: 'retry' | 'accept') => {
    setBusy(action)
    setActionFailed(null)
    try {
      const response = await fetch(`${ROOT}/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jobId }) })
      if (!response.ok) throw new Error(`${action} unavailable`)
      setRefresh(n => n + 1)
    } catch { setActionFailed(action) }
    finally { setBusy(null) }
  }, [jobId])

  const needsAttention = status?.job.state === 'needs_attention'
  // Every record has an outcome: the import is done, only the review remains.
  const review = needsAttention && status?.review.acceptable ? status.review : null
  const opening = review && status ? reviewOpening(t, status) : null
  const { missing, noted } = status ? migrationNotedCounts(status) : { missing: 0, noted: 0 }
  const provider = migrationProviderName(status?.job.provider)
  // A dead token and a refused permission are both fixed by a new connection.
  const reconnect = status?.job.error_code === 'PROVIDER_AUTH_EXPIRED' || migrationIssueKind(status?.job.error_code ?? null) === 'refused'
  return (
    <div className="space-y-6" aria-live="polite">
      <div className="space-y-2">
        {review
          ? <h2 className="text-xl text-balance">{opening?.title ?? t('ext_arcim_review_title')}</h2>
          : <p className="text-sm">{t(needsAttention ? 'ext_arcim_job_attention' : 'ext_arcim_job_running')}</p>}
        <p className="text-sm text-muted-foreground">
          {review ? t(missing > 0 ? 'ext_arcim_review_lede' : 'ext_arcim_review_lede_all_in')
            : t(needsAttention ? 'ext_arcim_job_attention_detail' : 'ext_arcim_job_background')}
        </p>
        {opening && opening.leftOut.length > 0 && <p className="text-[13px] text-muted-foreground">{opening.leftOut.join(' ')}</p>}
      </div>
      {status && <>
        {!review && <>
          <p className="text-sm">{t(`ext_arcim_job_phase_${status.job.phase}`)}</p>
          <Progress value={migrationProgress(status)} className="h-1" />
        </>}
        <ul className="space-y-2 text-sm">
          {status.counts.map(row => <li key={row.resource} className="space-y-2">
            <div className="flex flex-wrap justify-between gap-2">
            <span>{t(`ext_arcim_job_resource_${row.resource}`)}</span>
            <span className="tabular-nums text-muted-foreground">{t('ext_arcim_job_counts', {
              imported: row.imported, total: row.total, pending: row.pending,
              // Only a finished job's counts tell a record that did not come in from one not reached yet.
              missing: status.job.phase === 'completed' ? migrationRecordsNotImported(row) : 0,
            })}{row.skipped > 0 && `, ${t('ext_arcim_job_counts_skipped', { skipped: row.skipped })}`}</span>
            </div>
            <MigrationSkippedRecords status={status} resource={row.resource} />
          </li>)}
        </ul>
        {migrationRefusals(status.job).map(group => <div key={group.messageKey} className="space-y-1 text-sm">
          <p>{t('ext_arcim_job_refused', {
            resources: group.resources.map(resource => t(`ext_arcim_job_resource_${resource}`)).join(', '),
          })}</p>
          <p className="text-muted-foreground">{t(group.messageKey, migrationRefusalMessageValues(group.resources, provider,
            resource => t(`ext_arcim_job_resource_${resource}`)))}</p>
        </div>)}
        {/* The job counts skipped records but not why (agent feedback seq 939430). */}
        {status.counts.some(row => row.skipped > 0) && (
          <p className="text-sm text-muted-foreground">{t('ext_arcim_job_skipped_explanation')}</p>
        )}
        {/* Years imported since: the retry judges those invoices again (crm#2002). */}
        {review && review.staleOutsideYears > 0 && (
          <p className="text-sm">{t('ext_arcim_review_stale_outside_years', { count: review.staleOutsideYears })}</p>
        )}
      </>}
      {followUp}
      {disconnected && <p className="text-sm text-muted-foreground">
        {t(disconnected === 'stopped' ? 'ext_arcim_job_connection_stopped' : 'ext_arcim_job_connection')}
      </p>}
      {review && status && <div className="space-y-6">
        <ProviderMigrationIssues issues={status.issues} provider={status.job.provider}
          missing={missing} noted={noted} truncated={review.truncated} jobId={jobId} onUpdated={updated => { setStatus(updated); if (updated.job.state === 'completed') onResultRef.current(updated) }} />
        {review.unchanged && missing > 0 && <div className="space-y-1">
          <p className="text-sm">{t('ext_arcim_review_unchanged', { provider })}</p>
          <p className="text-[13px] text-muted-foreground">{t('ext_arcim_review_unchanged_next')}</p>
        </div>}
        {actionFailed && (
          <RowFailure>
            {t(actionFailed === 'accept' ? 'ext_arcim_review_accept_failed' : 'ext_arcim_review_retry_failed')}
          </RowFailure>
        )}
        <div className="flex flex-col-reverse gap-3 border-t-hairline pt-6 sm:flex-row sm:justify-end">
          <Button onClick={() => void act('accept')} loading={busy === 'accept'} disabled={busy !== null}>
            {t('ext_arcim_review_accept')}
          </Button>
        </div>
      </div>}
      {needsAttention && !review && <div className="space-y-3">
        {status?.job.error_code && <p className="text-sm">{t(migrationJobErrorMessageKey(status.job), {
          provider, what: t('ext_arcim_refused_what_part'),
        })}</p>}
        {status?.issues.length ? <ProviderMigrationIssues issues={status.issues} provider={status.job.provider}
          missing={missing} noted={noted} truncated={status.review.truncated} /> : null}
        {actionFailed === 'retry' && <RowFailure>{t('ext_arcim_review_retry_failed')}</RowFailure>}
        {reconnect && status && <Button variant="outline" onClick={() => onReconnect(status)}>{t('ext_arcim_job_reconnect')}</Button>}
        <Button onClick={() => void act('retry')} loading={busy === 'retry'} disabled={busy !== null}>{t('ext_arcim_job_retry')}</Button>
      </div>}
    </div>
  )
}
