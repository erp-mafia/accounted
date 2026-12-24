/**
 * Whether the underlag of a company that moved in are still on their way: the
 * receipts and invoices its previous program is asked for ("Hämta underlag").
 * Every door that closes or locks a year asks this first
 * (lib/bookkeeping/underlag-fetch-hold.ts), and the offer to close the
 * earlier years waits for it (CloseImportedYearsOffer).
 *
 * The fetch goes through thousands of files and takes minutes to hours, and a
 * locked or closed year takes no document (enforce_period_lock_documents): a
 * file that comes after the close stays off its verifikat.
 *
 * Three rows say where it stands. The run itself, which the migration
 * extension keeps in extension_data (document-import-run.ts there). Beside it
 * the latest slice a tab began, since the run is written only when a slice has
 * answered. And the register import before it (migration_jobs): the server
 * starts the run on its own some ten minutes after the registers are in
 * (document-import-continuation.ts), and the onboarding offers to close the
 * earlier years in just those minutes. They are read directly, since core
 * never imports from @/extensions/.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'
import type { ProviderMigrationJob } from '@/lib/providers/migration-contract'
import { supportsUnderlagImport, UNDERLAG_IMPORT_PROVIDERS, type UnderlagImportProvider } from '@/lib/providers/underlag-import'
import { PROVIDER_DISPLAY_NAMES } from '@/lib/providers/unfinished-connect'

/** Failed server attempts in a row after which nobody carries a run on but a person. */
export const UNDERLAG_RUN_MAX_SERVER_FAILURES = 5

/**
 * A fetch that has not written for this long is dead and holds no year open.
 * The longest a living one is silent is the hour a register import waits when
 * the provider asks it to; the run's own waits between attempts end at 40
 * minutes, and its worker writes when it takes the run and after each slice.
 */
export const UNDERLAG_FETCH_SILENT_MS = 2 * 60 * 60_000

/**
 * extension_data key, per company: the program a tab last began a slice from.
 * A slice answers only after the provider's whole listing, minutes for a large
 * company, and until then the kept run tells of the run before it. A row of
 * its own, so a slice that comes to nothing leaves that run as it was.
 */
export const UNDERLAG_SLICE_STARTED_KEY = 'document_import_slice_started'

/** Longer than the function that runs a tab's slice may live (800 s): one without an answer by then has none coming. */
export const UNDERLAG_SLICE_MAX_MS = 15 * 60_000

export interface UnderlagFetch {
  /**
   * running: files are being fetched, or the server tries again shortly.
   * expected: the registers are being imported, or just were, and the server
   * starts the fetch by itself.
   * stopped: a run that did not reach the end and that nobody carries on. It
   * waits for a person (a reconnect, or "Hämta underlag" again).
   */
  state: 'running' | 'expected' | 'stopped'
  provider: UnderlagImportProvider
  /** The program's name, as a person knows it. */
  providerName: string
  /** Files gone through so far, of the provider's whole list. Both 0 until the first slice has answered. */
  scanned: number
  total: number
}

/** The parts of the kept run (DocumentImportRunSummary) that say where it stands. */
interface KeptRun {
  provider: UnderlagImportProvider
  complete: boolean
  startedAt: string
  scanned: number
  total: number
  /** The point the next slice goes on from. */
  nextCursor?: string | null
  /** Who answered the latest slice: a tab, or the server. */
  driver?: string
  needsReconnect?: boolean
  serverFailures?: number
}

export interface UnderlagFetchRows {
  /** updated_at is the row's own: a claim and a failed attempt move it, and leave the summary's updatedAt. */
  run: { value: unknown; updated_at: string } | null
  /** The latest slice a tab began (UNDERLAG_SLICE_STARTED_KEY); updated_at is when. */
  started: { value: unknown; updated_at: string } | null
  /**
   * The company's latest register import that is going on, or that finished:
   * the ones the server starts a run after. One that stopped midway says
   * nothing of the finished one before it.
   */
  job: Pick<ProviderMigrationJob, 'provider' | 'phase' | 'state' | 'consent_id' | 'created_at' | 'updated_at'> | null
  /** Connections a member has accepted: without one the server starts no run. */
  acceptedConsentIds: readonly string[]
}

function keptRun(value: unknown): KeptRun | null {
  const run = value as KeptRun | null | undefined
  return run && supportsUnderlagImport(run.provider) && typeof run.complete === 'boolean' ? run : null
}

/**
 * Whether anybody can carry an unfinished run on: from the point it reached,
 * or from the top when the server queued it itself (serverMayContinue in the
 * extension's document-import-run.ts). A slice that could not read the
 * program's list leaves neither, and the page that drove it stops there.
 */
const canGoOn = (run: KeptRun) => Boolean(run.nextCursor) || (run.driver === 'server' && run.scanned === 0)

const GOING_ON: readonly ProviderMigrationJob['state'][] = ['queued', 'running', 'retry_wait']

/** Where the fetch stands by those rows, or null when there is none to wait for. */
export function underlagFetchNow({ run: row, started, job, acceptedConsentIds }: UnderlagFetchRows, now: number): UnderlagFetch | null {
  const alive = (at: string) => now - Date.parse(at) <= UNDERLAG_FETCH_SILENT_MS
  const from = (provider: UnderlagImportProvider) => ({ provider, providerName: PROVIDER_DISPLAY_NAMES[provider] })
  const run = keptRun(row?.value)
  const unfinished = run && !run.complete ? { ...from(run.provider), scanned: run.scanned, total: run.total } : null
  const waitsForReconnect = run?.needsReconnect === true

  if (
    row && run && unfinished && canGoOn(run) && !waitsForReconnect && alive(row.updated_at) &&
    (run.serverFailures ?? 0) < UNDERLAG_RUN_MAX_SERVER_FAILURES
  ) {
    return { state: 'running', ...unfinished }
  }

  // A slice begun since the run was last written: its answer is on the way.
  // One run is kept per company, so another program's is no answer to it.
  const begunFrom = (started?.value as { provider?: string } | null | undefined)?.provider
  if (
    started && supportsUnderlagImport(begunFrom) && now - Date.parse(started.updated_at) <= UNDERLAG_SLICE_MAX_MS &&
    (!row || run?.provider !== begunFrom || Date.parse(row.updated_at) < Date.parse(started.updated_at))
  ) {
    return { state: 'running', ...from(begunFrom), scanned: 0, total: 0 }
  }

  // The server's own rule for starting a run (documentImportServerMayStart):
  // none kept since the register import began, and none that waits for a reconnect.
  if (
    job && supportsUnderlagImport(job.provider) && alive(job.updated_at) &&
    (GOING_ON.includes(job.state) || (job.phase === 'completed' && acceptedConsentIds.includes(job.consent_id ?? ''))) &&
    (!run || (!waitsForReconnect && Date.parse(run.startedAt) < Date.parse(job.created_at)))
  ) {
    return { state: 'expected', ...from(job.provider), scanned: 0, total: 0 }
  }

  return unfinished ? { state: 'stopped', ...unfinished } : null
}

/** underlagFetchNow for the company, from the database. Throws when it could not be read. */
export async function readUnderlagFetch(
  supabase: SupabaseClient,
  companyId: string,
  now: number = Date.now(),
): Promise<UnderlagFetch | null> {
  const kept = (key: string) =>
    supabase
      .from('extension_data')
      .select('value, updated_at')
      .eq('company_id', companyId)
      .eq('extension_id', 'arcim-migration')
      .eq('key', key)
      .maybeSingle()
  const [run, started, jobs, consents] = await Promise.all([
    kept('document_import_run'),
    kept(UNDERLAG_SLICE_STARTED_KEY),
    // Two are enough: a company has at most one register import that is not
    // completed (migration_jobs_one_active_company), so the one behind an
    // import that stopped midway is the latest that finished.
    supabase
      .from('migration_jobs')
      .select('provider, phase, state, consent_id, created_at, updated_at')
      .eq('company_id', companyId)
      .in('provider', [...UNDERLAG_IMPORT_PROVIDERS])
      .order('created_at', { ascending: false })
      .limit(2),
    supabase.from('provider_consents').select('id').eq('company_id', companyId).eq('status', 1),
  ])
  const failed = run.error ?? started.error ?? jobs.error ?? consents.error
  if (failed) throw dbError(failed, 'Failed to read whether the underlag are still being fetched')
  const latestJobs = (jobs.data ?? []) as NonNullable<UnderlagFetchRows['job']>[]
  return underlagFetchNow(
    {
      run: run.data as UnderlagFetchRows['run'],
      started: started.data as UnderlagFetchRows['started'],
      job: latestJobs.find((job) => job.phase === 'completed' || GOING_ON.includes(job.state)) ?? null,
      acceptedConsentIds: ((consents.data ?? []) as { id: string }[]).map((consent) => consent.id),
    },
    now,
  )
}
