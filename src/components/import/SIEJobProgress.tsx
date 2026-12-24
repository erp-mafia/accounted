'use client'

import { useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Progress } from '@/components/ui/progress'
import { RowFailure } from '@/components/ui/row-failure'
import { Button } from '@/components/ui/button'
import { DestructiveConfirmDialog } from '@/components/ui/destructive-confirm-dialog'
import { MigrationRestartOffer } from '@/components/import/MigrationRestartOffer'
import { fetchSIEJob } from '@/lib/import/sie-job-client'
import { failureEndsPolling } from '@/lib/http/failed-request'
import { announceSIEHoldsChanged } from '@/lib/import/sie-holds-client'
import { describeSIEJobFailure, formatImportFailureReference } from '@/lib/import/import-failure'
import type { SIEJob } from '@/lib/import/sie-job-contract'
import type { ImportResult } from '@/lib/import/types'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import Link from 'next/link'
import { SpinnerIcon } from '@/components/icons'

export default function SIEJobProgress({importId,onCompleted,onUndone,onFailed,onLost,onNewImport}:{
  importId:string;onCompleted?:(result:ImportResult)=>void;onUndone?:()=>void
  /** The job ended in failed: a run of several files stops there. */
  onFailed?:()=>void
  /** The job's state can no longer be read (polling stopped): a run of several files stops there too. */
  onLost?:()=>void
  /** "Ny import" after a failure, where the link alone would not reset the wizard (a job kept out of the URL). */
  onNewImport?:()=>void
}) {
  const t = useTranslations('import.sie_job')
  const [job,setJob] = useState<SIEJob|null>(null)
  const [error,setError] = useState<string|null>(null)
  const [confirmUndo,setConfirmUndo] = useState(false)
  const [busy,setBusy] = useState(false)
  // The job holds its year: the dashboard hold banner refetches now instead
  // of waiting for its next nudge.
  useEffect(() => {announceSIEHoldsChanged()},[importId])
  // Read at the moment they are called: a parent that passes new callbacks on
  // every render must not start a poll that stopped over again.
  const callbacks = useRef({onCompleted,onUndone,onFailed,onLost})
  useEffect(() => {callbacks.current = {onCompleted,onUndone,onFailed,onLost}},[onCompleted,onUndone,onFailed,onLost])
  useEffect(() => {
    const controller = new AbortController()
    let timer:ReturnType<typeof setTimeout>
    async function poll() {
      try {
        const next = await fetchSIEJob(importId,controller.signal)
        setJob(next);setError(null)
        if (next.job_state === 'completed') {
          if (next.job_kind !== 'duplicate_repair') callbacks.current.onCompleted?.(next.job_result as unknown as ImportResult)
          return
        }
        if (next.job_state === 'undone') {callbacks.current.onUndone?.();return}
        if (next.job_state === 'failed') {callbacks.current.onFailed?.();return}
      } catch (failure) {
        if (controller.signal.aborted) return
        // A refused session or an import the server does not know answers the same again: stop asking.
        if (failureEndsPolling(failure)) {setError(t('connectionStopped'));callbacks.current.onLost?.();return}
        setError(t('connection'))
      }
      if (!controller.signal.aborted) timer = setTimeout(poll,2000)
    }
    void poll()
    return () => {controller.abort();clearTimeout(timer)}
  },[importId,t])
  async function act(action:'resume'|'undo') {
    setBusy(true)
    try {
      const response = await fetch(`/api/import/sie/${importId}/action`,{
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action}),
      })
      const body = await response.json()
      if (!response.ok) throw new Error(getErrorMessage(body))
      setJob(body.data);setError(null);setConfirmUndo(false)
      announceSIEHoldsChanged()
    } catch (err) {setError(getErrorMessage(err))}
    finally {setBusy(false)}
  }
  const terminal = job && ['completed','undone','failed'].includes(job.job_state)
  // The job's own reason, its per-voucher errors and the import reference,
  // whenever the row carries a reason or ended in failed/paused.
  const failure = job && (job.error_message || ['failed','paused'].includes(job.job_state))
    ? describeSIEJobFailure(job) : null
  const reference = failure ? formatImportFailureReference(failure) : null
  const canResume = job && ['paused', 'reconciling'].includes(job.job_state)
  const progressText = !job ? t('loading')
    : job.job_state === 'queued' && job.chunks_total === 0 ? t('waitingDetails')
    : job.job_state === 'preparing' ? t('preparingProgress',{count:job.prepared_through})
    : job.chunks_total > 0 ? t('progress',{done:job.chunks_done,total:job.chunks_total,count:job.transactions_count})
    : t('savedProgress',{count:job.transactions_count})
  return <section className="space-y-4 rounded-lg p-6 bg-control shadow-raised" aria-label={t('title')}>
    <div role="status" aria-live="polite" className="space-y-2">
      <p className="text-sm font-medium">{job?.job_result?.repairOutcome === 'stopped' ? t('repairStopped') : job ? t(`states.${job.job_state}`) : t('loading')}</p>
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        {job?.job_state === 'preparing' && <SpinnerIcon aria-hidden="true" className="h-4 w-4 shrink-0 animate-spin motion-reduce:animate-none"/>}
        {progressText}
      </div>
      {job && job.chunks_total > 0 && <Progress value={100*job.chunks_done/job.chunks_total}/>}
    </div>
    {!terminal && <p className="text-sm text-muted-foreground">{t('durable')}</p>}
    <RowFailure>{error}</RowFailure>
    {!error && failure && <div role="alert" className="space-y-1 text-sm text-destructive">
      <p>{failure.message}</p>
      {failure.details.length > 0 && <ul className="list-disc space-y-0.5 pl-5">
        {failure.details.map((line, i) => <li key={i}>{line}</li>)}
      </ul>}
      {reference && <p className="text-xs text-muted-foreground">{reference}</p>}
    </div>}
    {job?.job_result?.repairOutcome === 'stopped' && <p className="text-sm text-muted-foreground">
      {t('repairStoppedDetails',{reversed:Number(job.job_result.reversed),cancelled:Number(job.job_result.cancelled)})}
    </p>}
    {!terminal && <div className="flex flex-wrap gap-3">
      {canResume && <Button variant="outline" disabled={busy} onClick={() => void act('resume')}>{t('resume')}</Button>}
      {job?.job_kind !== 'duplicate_repair' && <Button variant="ghost" disabled={busy || job?.job_state === 'undoing'} onClick={() => setConfirmUndo(true)}>{t('undo')}</Button>}
    </div>}
    {job?.job_state === 'failed' && (onNewImport
      ? <Button variant="outline" onClick={onNewImport}>{t('newImport')}</Button>
      : <Button variant="outline" asChild>
        <Link href="/import?mode=sie">{t('newImport')}</Link>
      </Button>)}
    {/* Closed once the job has ended: an undo confirmed after it completed would reverse a year the next one may already build on. */}
    <DestructiveConfirmDialog open={confirmUndo && !terminal} onOpenChange={setConfirmUndo} title={t('undo')}
      description={t('undoConfirm')} confirmLabel={t('undo')} onConfirm={() => act('undo')}>
      <MigrationRestartOffer />
    </DestructiveConfirmDialog>
  </section>
}
