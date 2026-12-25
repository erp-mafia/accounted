/**
 * One underlag slice at a time per company, from a tab.
 *
 * The run is a chain of slices a tab drives (import-documents.ts). Nothing
 * stopped a second chain on the same company: a second tab, or the button
 * pressed again on a page whose first loop still ran. Both chains carried the
 * same run id, so the route moved the one behind to the point the other had
 * reached (continuationCursor) and the two walked the same files side by
 * side. Each file was then downloaded from the provider and stored twice, and
 * the database refused the second row (document_attachments_pkey): about
 * 2 000 refused inserts in an evening from one company's import.
 *
 * A tab's slice now holds the run's lease while it runs, the lease a server
 * worker already holds for its claim (document-import-run.ts). It is taken by
 * compare-and-set on the row's updated_at, which every write moves, so two
 * slices that arrive together cannot both take it. The slice lets go when it
 * ends: its fold writes the summary without a lease, and release() drops one
 * still there. A slice the platform ends lets go when the lease lapses.
 *
 * A slice that finds another tab's slice running waits its turn: most often
 * that is this tab's own earlier try, whose answer the network lost, and it
 * goes on from the point that try reached. When the turn does not come, the
 * route decides: the member is turned away only from a run the server carries
 * on by itself, and every other slice runs unheld, as all of them used to.
 *
 * Works on the service-role client with the company named explicitly: the
 * route already checked the member may run the import in this company, and
 * the release must still work after the member switched the active company
 * in another tab (row-level security reads the active company).
 */

import { randomUUID } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import {
  BROWSER_SLICE_LEASE_PREFIX,
  DOCUMENT_IMPORT_RUN_KEY,
  isBrowserSliceLease,
  parseDocumentImportRun,
  type DocumentImportRunSummary,
} from './document-import-run'

const EXTENSION_ID = 'arcim-migration'

/**
 * Longer than the import route's whole invocation (maxDuration 800 s), so a
 * slice is never caught still running after its lease lapsed.
 */
export const BROWSER_SLICE_LEASE_MS = 15 * 60_000

/** Reads and writes that lose to a concurrent write are tried this many times. */
const ATTEMPTS = 3

/**
 * How long a slice waits for another tab's slice to end. A slice answers
 * within about a minute and a half; with its own slice after the wait the
 * request still answers well before a browser gives up on it (five minutes).
 */
export const SLICE_TURN_WAIT_MS = 90_000

const SLICE_TURN_POLL_MS = 2_000

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export type DocumentImportSliceHold =
  /**
   * The slice may run. `owner` names the lease to release, null when nothing
   * was held. `run` is the run as it stands now, null when none is kept: the
   * slice waited for may have moved it since the route read it.
   */
  | { ok: true; owner: string | null; run: DocumentImportRunSummary | null }
  /** Another slice holds `run`: another tab's past the wait, or a server worker's. */
  | { ok: false; run: DocumentImportRunSummary }

interface RunRow {
  id: string
  value: unknown
  updated_at: string
}

async function readRunRow(supabase: SupabaseClient, companyId: string): Promise<RunRow | null> {
  const { data, error } = await supabase
    .from('extension_data')
    .select('id, value, updated_at')
    .eq('company_id', companyId)
    .eq('extension_id', EXTENSION_ID)
    .eq('key', DOCUMENT_IMPORT_RUN_KEY)
    .maybeSingle()
  if (error) throw new Error(`underlag run read failed: ${error.message}`)
  return (data as RunRow | null) ?? null
}

/** Write the summary only if the row is still the version read; false when another write came first. */
async function compareAndSet(
  supabase: SupabaseClient,
  row: RunRow,
  value: DocumentImportRunSummary,
  /** The member the run now acts as. Absent keeps the row's (undefined is not sent). */
  userId?: string,
): Promise<boolean> {
  const { data, error } = await supabase
    .from('extension_data')
    .update({ value, user_id: userId })
    .eq('id', row.id)
    .eq('updated_at', row.updated_at)
    .select('id')
  if (error) throw new Error(`underlag run write failed: ${error.message}`)
  return ((data ?? []) as unknown[]).length > 0
}

/**
 * Take the run's lease for one slice of a tab, after the slice of another tab
 * that holds it now, or learn that it stays held. `letGoOf` names the worker
 * lease the route decided this request may replace (a request that starts a
 * run of its own: another connection, or a ledger import after the run
 * began); the worker's next compare-and-set then finds the row moved and
 * stops. Any other worker's lease is not waited for: a worker that claimed
 * the run after the route looked drives it for minutes. Nor is a slice of
 * another connection's run: this one reads other files.
 *
 * The run is held as `userId`, the member whose tab drives the slice: if the
 * platform ends it, the server carries the run on as that member.
 *
 * A company that keeps no run yet has nothing to hold: its first slice
 * creates the summary.
 */
export async function holdDocumentImportSlice(
  companyId: string,
  slice: { consentId: string; userId: string },
  options: {
    letGoOf?: string | null
    now?: () => number
    wait?: (ms: number) => Promise<void>
    supabase?: SupabaseClient
  } = {},
): Promise<DocumentImportSliceHold> {
  const supabase = options.supabase ?? createServiceClientNoCookies()
  const now = options.now ?? Date.now
  const wait = options.wait ?? sleep
  const owner = `${BROWSER_SLICE_LEASE_PREFIX}${randomUUID()}`
  const waitUntil = now() + SLICE_TURN_WAIT_MS
  let lostWrites = 0
  for (;;) {
    const row = await readRunRow(supabase, companyId)
    const summary = row ? parseDocumentImportRun(row.value) : null
    if (!row || !summary) return { ok: true, owner: null, run: null }
    const holder = summary.lease && Date.parse(summary.lease.until) > now() ? summary.lease : undefined
    if (isBrowserSliceLease(holder)) {
      const othersRun = summary.consentId !== undefined && summary.consentId !== slice.consentId
      if (othersRun || now() >= waitUntil) return { ok: false, run: summary }
      await wait(SLICE_TURN_POLL_MS)
      continue
    }
    if (holder && holder.owner !== options.letGoOf) return { ok: false, run: summary }
    const lease = { owner, until: new Date(now() + BROWSER_SLICE_LEASE_MS).toISOString() }
    if (await compareAndSet(supabase, row, { ...summary, lease }, slice.userId)) return { ok: true, owner, run: summary }
    // Every write lost to another one in the moment between read and write:
    // let the slice run unheld rather than turn the member away on a guess.
    if (++lostWrites >= ATTEMPTS) return { ok: true, owner: null, run: summary }
  }
}

/**
 * Drop the slice's lease if it is still on the run. Its fold usually dropped
 * it already: a stored fold writes the summary without one.
 */
export async function releaseDocumentImportSlice(
  companyId: string,
  owner: string,
  options: { supabase?: SupabaseClient } = {},
): Promise<void> {
  const supabase = options.supabase ?? createServiceClientNoCookies()
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const row = await readRunRow(supabase, companyId)
    const summary = row ? parseDocumentImportRun(row.value) : null
    if (!row || !summary || summary.lease?.owner !== owner) return
    const { lease: _lease, ...released } = summary
    if (await compareAndSet(supabase, row, released)) return
  }
}
