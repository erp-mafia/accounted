'use client'

import { useTranslations } from 'next-intl'
import { formatDate } from '@/lib/utils'
import { CheckCircleIcon, SpinnerIcon, XCircleIcon } from '@/components/icons'
import type { SIEBatchFile } from '@/lib/import/sie-batch'

/**
 * Where a run of several files stands. `imported` holds each completed file's
 * verifikat count, oldest first, so the file after them is the one running.
 * `stopped`: the run ended before the last file, `reason` says why when the
 * job's own screen does not. `unsure`: whether the file it stopped at was
 * imported is not known here (its submit or its status was lost on the way).
 */
export interface SIEBatchProgress {
  imported: number[]
  stopped: boolean
  reason: string | null
  unsure?: boolean
}

type FileState = 'waiting' | 'running' | 'done' | 'not_imported' | 'unknown'

function stateOf(index: number, progress: SIEBatchProgress | null): FileState {
  if (!progress) return 'waiting'
  if (index < progress.imported.length) return 'done'
  if (progress.stopped) return progress.unsure && index === progress.imported.length ? 'unknown' : 'not_imported'
  return index === progress.imported.length ? 'running' : 'waiting'
}

/**
 * The files of a several-file SIE import in the order they are booked, oldest
 * year first, and each one's state once the run has started.
 */
export default function SIEBatchFiles({ files, progress }: {
  files: SIEBatchFile[]
  /** Null before the import starts: the review still applies to every file. */
  progress: SIEBatchProgress | null
}) {
  const t = useTranslations('import.sie_batch')
  const running = progress !== null && !progress.stopped && progress.imported.length < files.length
  const stoppedAt = progress?.stopped ? files[progress.imported.length] : null
  return (
    <section className="space-y-3 rounded-lg p-4 bg-control shadow-raised" aria-label={t('title', { count: files.length })}>
      <p className="text-sm font-medium">{t('title', { count: files.length })}</p>
      <ol className="space-y-1.5">
        {files.map((file, index) => {
          const state = stateOf(index, progress)
          return (
            <li key={file.storagePath} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-sm">
              <span className="tabular-nums">
                {t('period', { start: formatDate(file.preview.fiscalYearStart!), end: formatDate(file.preview.fiscalYearEnd!) })}
              </span>
              <span className="min-w-0 break-all text-muted-foreground">{file.filename}</span>
              <span className="ml-auto flex items-center gap-1.5 text-muted-foreground tabular-nums">
                {state === 'done' && <CheckCircleIcon aria-hidden="true" className="h-4 w-4 text-success" />}
                {state === 'running' && <SpinnerIcon aria-hidden="true" className="h-4 w-4 animate-spin motion-reduce:animate-none" />}
                {state === 'not_imported' && <XCircleIcon aria-hidden="true" className="h-4 w-4 text-destructive" />}
                {state === 'done'
                  ? t('state_done', { count: progress!.imported[index] })
                  : progress
                    ? t(`state_${state}`)
                    : t('vouchers', { count: file.preview.voucherCount })}
              </span>
            </li>
          )
        })}
      </ol>
      {!progress && <p className="text-sm text-muted-foreground">{t('shared')}</p>}
      {running && <p className="text-sm text-muted-foreground">{t('stay')}</p>}
      {stoppedAt && (
        <div role="alert" className="space-y-1 text-sm">
          <p className="text-destructive">{progress?.unsure
            ? t('stopped_unsure', { filename: stoppedAt.filename, later: files.length - progress.imported.length - 1 })
            : t('stopped', { filename: stoppedAt.filename })}</p>
          {progress?.reason && <p className="text-muted-foreground">{progress.reason}</p>}
        </div>
      )}
    </section>
  )
}
