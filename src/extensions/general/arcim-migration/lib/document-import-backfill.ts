/**
 * Queue the underlag runs of register jobs that finished before the server
 * started runs on its own, once (scripts/backfill-underlag-import-runs.ts).
 *
 * The continuation (document-import-continuation.ts) starts a run for a
 * register job no run followed only while the job finished inside its window
 * (DOCUMENT_IMPORT_SERVER_WINDOW_MS). A company whose latest finished job is
 * older than that, and whose member never pressed "Hämta underlag", has no run
 * and never gets one.
 *
 * This writes those companies the run the continuation itself queues: the same
 * refusals (documentImportStartRefusal), the same summary
 * (queuedDocumentImportRun) and the same insert, as the member who started the
 * job, on the job's connection. It drives nothing: the continuation's cron
 * takes each queued run like any run it drives, one worker per run and one run
 * per worker at a time, so the queue drains within the cron's own limits.
 *
 * A company that keeps any run (finished, unfinished, waiting for a reconnect,
 * queued, or a value that is no summary) is left as it is, and the insert
 * yields to a row someone else wrote first, so a second pass queues nothing.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { UNDERLAG_IMPORT_PROVIDERS } from '@/lib/providers/underlag-import'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import {
  documentImportStartRefusal,
  latestFinishedJobs,
  readKeptDocumentImportRuns,
  writeQueuedDocumentImportRun,
  type DocumentImportStartRefusal,
  type FinishedJob,
  type StartableJob,
} from './document-import-continuation'
import { DOCUMENT_IMPORT_SERVER_WINDOW_MS, queuedDocumentImportRun } from './document-import-run'

const log = createLogger('extensions/arcim-migration/document-import-backfill')

/** Why a company outside the window gets no queued run. */
export type DocumentImportBackfillSkip =
  /** It keeps a run already: nothing is replaced. */
  | 'run_kept'
  /** The job names no member or no connection to act as. */
  | 'job_without_member_or_connection'
  /** Another writer queued or started a run between the read and the insert. */
  | 'written_elsewhere'
  /** Past the --limit of this pass; a later pass takes it. */
  | 'after_limit'
  /** A read or write the database refused; a later pass tries again. */
  | 'failed'
  | DocumentImportStartRefusal

export interface DocumentImportBackfillProviderCount {
  /** Companies whose latest finished register job is older than the window. */
  companies: number
  /** Runs queued, one per company for its latest job; on a dry run, the runs that would be. */
  queued: number
  skipped: Partial<Record<DocumentImportBackfillSkip, number>>
}

export interface DocumentImportBackfillResult {
  apply: boolean
  /** Jobs that finished before this are the ones the continuation no longer starts. */
  finishedBefore: string
  providers: Record<string, DocumentImportBackfillProviderCount>
}

export interface DocumentImportBackfillOptions {
  supabase: SupabaseClient
  /** Write the queued runs. Without it nothing is written: the counts say what would be. */
  apply: boolean
  /** Queue at most this many runs in this pass, newest job first. */
  limit?: number
  now?: () => number
}

type JobRow = FinishedJob & { id: string }

const iso = (ms: number) => new Date(ms).toISOString()

/** Queue a run for every company outside the window that has none; see the file header. */
export async function backfillDocumentImportRuns(
  options: DocumentImportBackfillOptions,
): Promise<DocumentImportBackfillResult> {
  const { supabase, apply } = options
  const now = options.now ?? Date.now
  const limit = options.limit ?? Number.POSITIVE_INFINITY
  const finishedBefore = now() - DOCUMENT_IMPORT_SERVER_WINDOW_MS

  // Every finished job, not only the old ones: a company whose latest job
  // finished inside the window is the continuation's, whatever came before.
  const jobs = await fetchAllRows<JobRow>(({ from, to }) =>
    supabase
      .from('migration_jobs')
      .select('id, company_id, user_id, consent_id, provider, created_at, updated_at')
      .eq('phase', 'completed')
      .in('provider', [...UNDERLAG_IMPORT_PROVIDERS])
      .order('updated_at', { ascending: false })
      .order('id', { ascending: true })
      .range(from, to),
  )
  const outside = latestFinishedJobs(jobs).filter((job) => Date.parse(job.updated_at) < finishedBefore)
  const kept = outside.length > 0
    ? await readKeptDocumentImportRuns(supabase, outside.map((job) => job.company_id))
    : new Map()

  const providers: Record<string, DocumentImportBackfillProviderCount> = {}
  let queuedInPass = 0
  for (const job of outside) {
    const count = (providers[job.provider] ??= { companies: 0, queued: 0, skipped: {} })
    count.companies++
    const skip = (reason: DocumentImportBackfillSkip) => {
      count.skipped[reason] = (count.skipped[reason] ?? 0) + 1
    }

    if (kept.has(job.company_id)) {
      skip('run_kept')
      continue
    }
    if (!job.user_id || !job.consent_id) {
      skip('job_without_member_or_connection')
      continue
    }
    if (queuedInPass >= limit) {
      skip('after_limit')
      continue
    }

    try {
      const startable = job as StartableJob
      const queued = queuedDocumentImportRun(job.provider, startable.consent_id, iso(now()))
      const refusal = await documentImportStartRefusal(supabase, startable, queued)
      if (refusal) {
        skip(refusal)
        continue
      }
      if (apply && !(await writeQueuedDocumentImportRun(supabase, startable, null, queued))) {
        skip('written_elsewhere')
        continue
      }
      count.queued++
      queuedInPass++
    } catch (error) {
      skip('failed')
      log.error('underlag run could not be queued by the backfill', error as Error, { companyId: job.company_id })
    }
  }

  return { apply, finishedBefore: iso(finishedBefore), providers }
}
