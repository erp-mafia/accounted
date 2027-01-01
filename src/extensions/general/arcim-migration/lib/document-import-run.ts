/**
 * The latest underlag run, kept for the page that started it.
 *
 * The import runs as a chain of time-budgeted slices driven by the browser
 * (import-documents.ts), and its outcome used to live only in that tab: a
 * reload, a closed laptop or a run that stopped part-way left nothing to show,
 * and a byrå could not tell whether every underlag had come in (crm#1410).
 * Each real slice is folded into one summary per company in extension_data,
 * so the connections list can say what the latest run found, linked and left,
 * and whether it reached the end of the provider's list.
 *
 * One summary, not a history: a run that starts from the top replaces it. A
 * slice joins it when it starts where the summary stopped, so no file is
 * counted twice.
 *
 * The server owns that point for the run's own tab: every answer carries the
 * run id (its startedAt), the tab sends it back, and a slice of that run
 * starts at the saved point even when the tab sends an earlier cursor
 * (continuationCursor). The tab sends an earlier cursor when it lost an
 * answer the server had already folded, for example when the laptop slept
 * mid-slice, and retries that slice. The fold used to refuse the retry as a
 * repeat, and every slice after it too, because the tab's cursor stayed one
 * slice behind: the summary froze at 2,740 files while the run went on to
 * link 4,354 (crm#1581).
 *
 * A tab still looping on an older run sends the older run's id: it neither
 * moves nor joins the newer run, which would otherwise skip the files in
 * between.
 *
 * The summary also says who drives the run (crm#1581). A run used to move
 * only while its tab was open and awake: a 17 219-file Fortnox run took six
 * bursts over twenty hours of a laptop's waking time. The server now
 * continues a run its tab left silent (document-import-continuation.ts), one
 * driver at a time: whoever answered the latest slice keeps driving, and the
 * other side takes over only once the run has stalled.
 *
 * The server also starts a run of its own when a register job finished and
 * no run followed it (queuedDocumentImportRun): the first slice used to wait
 * for a tab on the result step, and a closed tab meant no run at all.
 *
 * One slice at a time. A slice holds the run's lease while it runs: a server
 * worker for its whole claim, a tab's slice from its start to its answer
 * (document-import-slice-hold.ts). A second tab on the same company, or a
 * tab's retry of a slice the server is still running, is told the run goes
 * on without it. Two chains used to walk the same files side by side, each
 * downloading and storing every file the other had just stored, until the
 * database refused the second row (document_attachments_pkey).
 */

import type { ExtensionSettings } from '@/lib/extensions/types'
import { UNDERLAG_RUN_MAX_SERVER_FAILURES } from '@/lib/providers/underlag-fetch'
import type { ImportDocumentsResult, UnreachableAttachmentSource } from './import-documents'

/** extension_data key, per company, under the arcim-migration extension. */
export const DOCUMENT_IMPORT_RUN_KEY = 'document_import_run'

const MAX_UNMATCHED_SAMPLES = 20

/** The most failed files a slice, a run or the page names; the count goes on past it. */
export const MAX_FAILED_SAMPLES = 100

/** One file counted in `failed`: what it belongs to, in the provider's own numbering. */
export interface FailedUnderlagSample {
  /** The provider attachment id. */
  uploadId: string
  /**
   * voucher: a file on a verifikat (also a supplier invoice's file, by the
   * verifikat that booked it). supplier_invoice: a supplier invoice's file
   * whose verifikat could not be read. customer_invoice: a customer
   * invoice's own PDF.
   */
  kind: 'voucher' | 'supplier_invoice' | 'customer_invoice'
  /** The verifikat's series and number, or the invoice number, as the provider shows it. */
  label: string
  /** The verifikat's date (YYYY-MM-DD) when known, else ''. */
  date: string
  /** The verifikat here the file was meant for, when known. */
  journalEntryId: string | null
  /**
   * A customer invoice copy the provider will not hand out
   * (customer-invoice-copy-refusals.ts): asking again does not bring it, so
   * the page says to keep it from the provider. Absent on every other file.
   */
  refused?: true
  /** An upload Bokio has no content for (ImportDocumentsResult.empty). Absent on every other file. */
  empty?: true
}

/**
 * The names kept of the files behind `failed`: up to MAX_FAILED_SAMPLES of
 * those a new run can bring, as many of the copies the provider refuses, and
 * as many of the files that are empty there.
 * They used to share one cap, so a run with hundreds of refused copies named
 * no receipt that was still missing.
 */
export function keptFailedSamples(samples: FailedUnderlagSample[]): FailedUnderlagSample[] {
  const kept = { refused: 0, empty: 0, other: 0 }
  return samples.filter(
    (sample) => ++kept[sample.refused ? 'refused' : sample.empty ? 'empty' : 'other'] <= MAX_FAILED_SAMPLES,
  )
}

/** What the provider answered about customer invoices it will not hand out as PDF, and for how many. */
export interface RefusedCopyAnswer {
  status: number
  /** The provider's error code, when its answer names one. */
  code: string | null
  /** The provider's own sentence, when it may be shown (customer-invoice-copy-refusals.ts). */
  message: string | null
  count: number
}

/** The most different answers a slice or a run keeps. */
const MAX_REFUSED_COPY_ANSWERS = 5

/**
 * The different answers, most common first: of refusals, one invoice each, or
 * of answers already counted, so a run adds up its slices'. Names no invoice.
 */
export function refusedCopyAnswers(
  answers: Iterable<Omit<RefusedCopyAnswer, 'count'> & { count?: number }>,
): RefusedCopyAnswer[] {
  const byAnswer = new Map<string, RefusedCopyAnswer>()
  for (const { status, code, message, count = 1 } of answers) {
    const key = `${status}|${code ?? ''}|${message ?? ''}`
    const counted = byAnswer.get(key)
    if (counted) counted.count += count
    else byAnswer.set(key, { status, code, message, count })
  }
  return [...byAnswer.values()].sort((a, b) => b.count - a.count).slice(0, MAX_REFUSED_COPY_ANSWERS)
}

/** Who answered the latest slice: the tab's chain, or the server's continuation. */
export type DocumentImportRunDriver = 'browser' | 'server'

/**
 * Whoever runs a slice of the run: a server worker while it works through
 * slices (owner = the worker's id), or a tab's slice while it runs (owner
 * starts with BROWSER_SLICE_LEASE_PREFIX).
 */
export interface DocumentImportRunLease {
  owner: string
  until: string
}

/** The owner prefix of a lease a tab's slice holds. */
export const BROWSER_SLICE_LEASE_PREFIX = 'browser:'

/** The lease belongs to a tab's slice, not to a server worker. */
export function isBrowserSliceLease(lease: DocumentImportRunLease | undefined): boolean {
  return lease !== undefined && lease.owner.startsWith(BROWSER_SLICE_LEASE_PREFIX)
}

export interface DocumentImportRunSummary {
  provider: string
  startedAt: string
  /** When the latest slice of the run answered. */
  updatedAt: string
  /** The run reached the end of the provider's list. */
  complete: boolean
  /** Underlag in the provider's list, as the latest slice counted them. */
  total: number
  scanned: number
  linked: number
  skipped: number
  unmatched: number
  failed: number
  locked: number
  lockedPeriods: string[]
  /** The first unmatched files: the page and the migration tool name them (lib/providers/underlag-unmatched.ts). */
  unmatchedSamples: ImportDocumentsResult['unmatchedSamples']
  /**
   * The files behind `failed`, up to MAX_FAILED_SAMPLES, so the page names
   * which verifikat or invoice still lacks its file. Absent on summaries
   * stored before it existed.
   */
  failedSamples?: FailedUnderlagSample[]
  /**
   * Among `failed`: customer invoices the provider will not hand out as PDF.
   * A new run does not bring them, so the page tells them apart from the files
   * it can bring. Absent on summaries stored before it existed
   * (withRefusedCopies in customer-invoice-copy-refusals.ts fills it in).
   */
  refused?: number
  refusedAnswers?: RefusedCopyAnswer[]
  /**
   * Among `failed`: uploads Bokio has no content for
   * (ImportDocumentsResult.empty). Absent on summaries stored before it existed.
   */
  empty?: number
  unreachableSources: UnreachableAttachmentSource[]
  /** Where the next slice of an unfinished run continues; null once complete. */
  nextCursor: string | null
  /**
   * The run stopped because the provider refused the connection (a dead
   * token, or a permission the files need): a reconnect, then a new run,
   * carries on. Absent on summaries stored before it existed.
   */
  needsReconnect?: boolean
  /** Who answered the latest slice. Absent on summaries stored before it existed: the tab. */
  driver?: DocumentImportRunDriver
  /**
   * The connection (provider_consents id) the run reads, so the server
   * continues it against the same one. Absent on summaries stored before it
   * existed: the company's one accepted connection of the provider is meant.
   */
  consentId?: string
  /**
   * A slice holds the run until then: a server worker
   * (document-import-continuation.ts) or a tab's slice
   * (document-import-slice-hold.ts).
   */
  lease?: DocumentImportRunLease
  /** Server attempts in a row that failed since the latest slice answered. */
  serverFailures?: number
  /** The server tries again no earlier than this after a failed attempt. */
  serverRetryAt?: string
  /**
   * The server gave the run up because the provider refuses it for want of a
   * licence: another try is refused until the customer has one. Absent on runs
   * given up before it was kept.
   */
  licenseMissing?: boolean
  /**
   * Imported verifikat without a file, counted once after a run that finished
   * without access to them (vouchers-without-files.ts); negative when the
   * count failed. A slice's fold leaves it out, so a new run starts without one.
   */
  vouchersWithoutFiles?: number
}

/** Who folds a slice in, against which connection, and for which run. */
export interface DocumentImportSliceSource {
  driver: DocumentImportRunDriver
  consentId?: string
  /** The run id (the run's startedAt) the slice's chain belongs to; absent when the tab sent none. */
  run?: string | null
}

/**
 * The summary without what a server worker keeps on it while it drives: a
 * slice that answered, or a refusal, starts the server's count over.
 */
export function withoutServerHold(summary: DocumentImportRunSummary): DocumentImportRunSummary {
  const { lease: _lease, serverFailures: _failures, serverRetryAt: _retryAt, licenseMissing: _license, ...rest } = summary
  return rest
}

/**
 * Where a continuation slice starts: the cursor the tab sent, or the point
 * the saved run already reached when that is further. Every file before that
 * point was handled and counted, so starting earlier would only run it twice.
 * A new run (no cursor), a finished run, or a run with another provider keeps
 * the tab's cursor.
 *
 * Only for the tab's own run (the route checks the run id it sends back). A
 * tab still looping on an older run that jumped to a newer run's point would
 * make the newer run skip the files in between.
 */
export function continuationCursor(
  saved: Pick<DocumentImportRunSummary, 'provider' | 'complete' | 'nextCursor'> | null,
  provider: string,
  cursor: string | null,
): string | null {
  if (cursor === null || !saved || saved.complete || saved.provider !== provider || saved.nextCursor === null) {
    return cursor
  }
  return saved.nextCursor > cursor ? saved.nextCursor : cursor
}

/**
 * A slice that started after `cursor` belongs to the saved run when the run
 * is unfinished, has the same provider, and the slice starts exactly where
 * the run stopped.
 *
 * The run's own chain (`run` is the run's startedAt, sent back by the tab)
 * may also start past that point: an earlier slice of it answered, but its
 * fold was not stored (a failed write, or a retry that raced the first try).
 * Its files are linked; only their counts are missing.
 *
 * A slice that starts before the point would count files twice. Another
 * run's chain never joins past it.
 */
function continuesRun(
  previous: DocumentImportRunSummary | null,
  provider: string,
  cursor: string | null,
  run: string | null,
): previous is DocumentImportRunSummary {
  if (
    cursor === null ||
    previous === null ||
    previous.complete ||
    previous.provider !== provider ||
    previous.nextCursor === null
  ) {
    return false
  }
  if (cursor === previous.nextCursor) return true
  return run !== null && run === previous.startedAt && cursor > previous.nextCursor
}

/**
 * The summary after one more slice, or null when the slice is not part of
 * the recorded run: a dry run, or a slice that does not continue it
 * (continuesRun). `source.run` is the run id the slice's chain sent with it.
 */
export function foldDocumentImportSlice(
  previous: DocumentImportRunSummary | null,
  slice: ImportDocumentsResult,
  cursor: string | null,
  at: string,
  source: DocumentImportSliceSource = { driver: 'browser' },
): DocumentImportRunSummary | null {
  if (slice.dryRun) return null
  const continues = continuesRun(previous, slice.provider, cursor, source.run ?? null)
  if (cursor !== null && !continues) return null
  const base = continues ? previous : null

  // A refusal holds until a reconnect; an error (a timeout, a 5xx) is the
  // answer of the slice that met it only. Every slice lists every source
  // again, so a later slice that got through must not keep the earlier error.
  const unreachableByScope = new Map(
    (base?.unreachableSources ?? [])
      .filter((entry) => entry.reason !== 'error')
      .map((entry) => [entry.scope, entry]),
  )
  for (const entry of slice.unreachableSources) unreachableByScope.set(entry.scope, entry)
  const consentId = source.consentId ?? base?.consentId

  return {
    provider: slice.provider,
    startedAt: base?.startedAt ?? at,
    updatedAt: at,
    complete: !slice.partial,
    total: slice.total,
    scanned: (base?.scanned ?? 0) + slice.scanned,
    linked: (base?.linked ?? 0) + slice.linked,
    skipped: (base?.skipped ?? 0) + slice.skipped,
    unmatched: (base?.unmatched ?? 0) + slice.unmatched,
    failed: (base?.failed ?? 0) + slice.failed,
    empty: (base?.empty ?? 0) + slice.empty,
    locked: (base?.locked ?? 0) + slice.locked,
    lockedPeriods: [...new Set([...(base?.lockedPeriods ?? []), ...slice.lockedPeriods])].sort(),
    unmatchedSamples: [...(base?.unmatchedSamples ?? []), ...slice.unmatchedSamples].slice(
      0,
      MAX_UNMATCHED_SAMPLES,
    ),
    failedSamples: keptFailedSamples([...(base?.failedSamples ?? []), ...slice.failedSamples]),
    // A run with failures from before they were told apart stays without the
    // count: withRefusedCopies reads it back whole once the run is done.
    ...(base?.failed && base.refused === undefined
      ? {}
      : {
          refused: (base?.refused ?? 0) + (slice.customerInvoicePdfs?.refused ?? 0),
          refusedAnswers: refusedCopyAnswers([
            ...(base?.refusedAnswers ?? []),
            ...(slice.customerInvoicePdfs?.refusedAnswers ?? []),
          ]),
        }),
    unreachableSources: [...unreachableByScope.values()],
    nextCursor: slice.partial ? slice.nextCursor : null,
    // A slice that answered got through: the connection works again.
    needsReconnect: false,
    driver: source.driver,
    ...(consentId ? { consentId } : {}),
  }
}

/**
 * The summary after a slice the provider refused outright, or null when that
 * slice is not part of the recorded run. A run it continues keeps its counts
 * and resume point and waits for a reconnect; a run that could not even start
 * (no cursor) replaces the summary with an empty one that says so.
 */
export function markDocumentImportNeedsReconnect(
  previous: DocumentImportRunSummary | null,
  provider: string,
  cursor: string | null,
  at: string,
  run: string | null = null,
): DocumentImportRunSummary | null {
  const continues = continuesRun(previous, provider, cursor, run)
  if (continues) return { ...withoutServerHold(previous), updatedAt: at, needsReconnect: true }
  if (cursor !== null) return null
  return {
    provider,
    startedAt: at,
    updatedAt: at,
    complete: false,
    total: 0,
    scanned: 0,
    linked: 0,
    skipped: 0,
    unmatched: 0,
    failed: 0,
    locked: 0,
    lockedPeriods: [],
    unmatchedSamples: [],
    failedSamples: [],
    unreachableSources: [],
    nextCursor: null,
    needsReconnect: true,
  }
}

const COUNT_FIELDS = ['total', 'scanned', 'linked', 'skipped', 'unmatched', 'failed', 'locked'] as const

const optional = (value: unknown, type: 'string' | 'number' | 'boolean') =>
  value === undefined || typeof value === type

function isLease(value: unknown): value is DocumentImportRunLease {
  if (!value || typeof value !== 'object') return false
  const lease = value as Record<string, unknown>
  return typeof lease.owner === 'string' && typeof lease.until === 'string'
}

function isDocumentImportRunSummary(value: unknown): value is DocumentImportRunSummary {
  if (!value || typeof value !== 'object') return false
  const summary = value as Record<string, unknown>
  return (
    typeof summary.provider === 'string' &&
    typeof summary.startedAt === 'string' &&
    typeof summary.updatedAt === 'string' &&
    typeof summary.complete === 'boolean' &&
    COUNT_FIELDS.every((field) => typeof summary[field] === 'number') &&
    Array.isArray(summary.lockedPeriods) &&
    Array.isArray(summary.unmatchedSamples) &&
    (summary.failedSamples === undefined || Array.isArray(summary.failedSamples)) &&
    optional(summary.refused, 'number') &&
    optional(summary.empty, 'number') &&
    (summary.refusedAnswers === undefined || Array.isArray(summary.refusedAnswers)) &&
    Array.isArray(summary.unreachableSources) &&
    (summary.nextCursor === null || typeof summary.nextCursor === 'string') &&
    optional(summary.needsReconnect, 'boolean') &&
    (summary.driver === undefined || summary.driver === 'browser' || summary.driver === 'server') &&
    optional(summary.consentId, 'string') &&
    (summary.lease === undefined || isLease(summary.lease)) &&
    optional(summary.serverFailures, 'number') &&
    optional(summary.licenseMissing, 'boolean') &&
    optional(summary.serverRetryAt, 'string') &&
    optional(summary.vouchersWithoutFiles, 'number')
  )
}

/** A stored value as a summary, or null when it is not one. */
export function parseDocumentImportRun(value: unknown): DocumentImportRunSummary | null {
  return isDocumentImportRunSummary(value) ? value : null
}

/**
 * An unfinished run whose latest slice answered longer ago than this is no
 * longer moving: the tab that drove it closed or gave up. A slice answers
 * within about a minute and a half, retries included well under ten.
 */
export const DOCUMENT_IMPORT_RUN_STALL_MS = 10 * 60_000

/**
 * The server continues a run only this long after its latest slice
 * answered. A run silent for longer was left, not interrupted: whoever
 * starts it again decides.
 */
export const DOCUMENT_IMPORT_SERVER_WINDOW_MS = 14 * 24 * 60 * 60_000

/** Failed server attempts in a row after which the run waits for a person. */
export const DOCUMENT_IMPORT_SERVER_MAX_FAILURES = UNDERLAG_RUN_MAX_SERVER_FAILURES

/** What the run reads besides its own summary, looked up where it is judged. */
export interface DocumentImportRunFacts {
  /**
   * The accepted connection the run reads, or null when it has none or
   * several could be meant (documentImportRunConnection).
   */
  connection: { id: string; createdAt: string | null } | null
  /** When the company's latest completed ledger (SIE) import landed; null when none did. */
  ledgerImportedAt: string | null
}

/**
 * The accepted connection a run reads: the one it recorded, or, for a run
 * recorded before it said, the company's only accepted connection of its
 * provider. Null when there is none, or several could be meant.
 */
export function documentImportRunConnection<T extends { id: string; provider: string }>(
  summary: DocumentImportRunSummary,
  acceptedConsents: readonly T[],
): T | null {
  if (summary.consentId) {
    return acceptedConsents.find((c) => c.id === summary.consentId && c.provider === summary.provider) ?? null
  }
  const sameProvider = acceptedConsents.filter((c) => c.provider === summary.provider)
  return sameProvider.length === 1 ? sameProvider[0] : null
}

/**
 * The facts a run is judged on, from the company's accepted connections and
 * its latest completed ledger import. One reading for the worker, the
 * import route and /status.
 */
export function documentImportRunFacts(
  summary: DocumentImportRunSummary,
  acceptedConsents: readonly { id: string; provider: string; createdAt: string | null }[],
  latestLedgerImport: { imported_at: string | null; created_at: string | null } | null,
): DocumentImportRunFacts {
  const connection = documentImportRunConnection(summary, acceptedConsents)
  return {
    connection: connection ? { id: connection.id, createdAt: connection.createdAt } : null,
    // Rows from before imported_at existed landed when they were created.
    ledgerImportedAt: latestLedgerImport ? (latestLedgerImport.imported_at ?? latestLedgerImport.created_at) : null,
  }
}

/**
 * The run started after every moment in `notBefore`: the sweep skips every
 * file up to the cursor, so a run is continued only while those files are
 * the ones it saw. Not when the connection was made after it started (it may
 * read another Fortnox database), nor when a ledger import landed after it
 * started (files it left unmatched may match now): those start from the top.
 * One rule for the page's resume (arcim-document-import-flow.ts) and the
 * server's continuation (documentImportRunStillCurrent). A missing or
 * unreadable moment holds nothing back.
 */
export function documentImportRunStartedAfter(
  run: Pick<DocumentImportRunSummary, 'startedAt'>,
  notBefore: readonly (string | null | undefined)[],
): boolean {
  const startedAt = Date.parse(run.startedAt)
  return notBefore.every((at) => typeof at !== 'string' || !(Date.parse(at) > startedAt))
}

/** The run's connection is known, and it and the latest ledger import are older than the run. */
export function documentImportRunStillCurrent(
  summary: DocumentImportRunSummary,
  facts: DocumentImportRunFacts,
): boolean {
  return (
    facts.connection !== null &&
    documentImportRunStartedAfter(summary, [facts.connection.createdAt, facts.ledgerImportedAt])
  )
}

/**
 * A run the server queued after a register job (queuedDocumentImportRun) and
 * no slice has answered yet: it starts at the top. Only the server's own
 * queued run has neither a cursor nor a count while unfinished: a slice that
 * answered stores its count, and its cursor unless it reached the end.
 */
function awaitingFirstSlice(summary: DocumentImportRunSummary): boolean {
  return summary.driver === 'server' && !summary.complete && summary.nextCursor === null && summary.scanned === 0
}

/**
 * The run the server starts on its own for a register job that finished with
 * no underlag run after it (document-import-continuation.ts): nothing counted
 * yet, no cursor, driven by the server, on the job's connection. The
 * server's continuation takes it like any run it drives.
 */
export function queuedDocumentImportRun(provider: string, consentId: string, at: string): DocumentImportRunSummary {
  return {
    provider,
    startedAt: at,
    updatedAt: at,
    complete: false,
    total: 0,
    scanned: 0,
    linked: 0,
    skipped: 0,
    unmatched: 0,
    failed: 0,
    locked: 0,
    lockedPeriods: [],
    unmatchedSamples: [],
    unreachableSources: [],
    nextCursor: null,
    needsReconnect: false,
    driver: 'server',
    consentId,
  }
}

const leaseHeld = (summary: DocumentImportRunSummary, now: number) =>
  summary.lease !== undefined && Date.parse(summary.lease.until) > now

const silentFor = (summary: DocumentImportRunSummary, now: number) => now - Date.parse(summary.updatedAt)

/** Unfinished, not waiting on a person, and recent enough for the server to carry on. */
function serverMayContinue(summary: DocumentImportRunSummary, now: number): boolean {
  return (
    !summary.complete &&
    summary.needsReconnect !== true &&
    ((typeof summary.nextCursor === 'string' && summary.nextCursor.length > 0) || awaitingFirstSlice(summary)) &&
    silentFor(summary, now) <= DOCUMENT_IMPORT_SERVER_WINDOW_MS &&
    (summary.serverFailures ?? 0) < DOCUMENT_IMPORT_SERVER_MAX_FAILURES
  )
}

/**
 * Whether the server starts a run for a register job that finished, given the
 * run the company keeps: none was ever kept, or the kept one started before
 * the job did, so it could not see what the job brought in, and nobody
 * carries it on. That is a finished run, and an unfinished one the server let
 * go of for good: a ledger import after it started made it outdated, its
 * connection was replaced, its attempts kept failing, or it was left past the
 * window. Such a run used to hold every later start back, so a company that
 * imported its years in several rounds kept the first round's few files.
 *
 * An unfinished run the server still carries on belongs to its driver or the
 * continuation, and one that waits for a reconnect to a person. A run a slice
 * holds right now is being replaced or carried on by that slice: a tab that
 * starts over after the job holds the old run while its first slice runs.
 */
export function documentImportServerMayStart(
  kept: DocumentImportRunSummary | null,
  job: { created_at: string },
  now: number,
): boolean {
  if (!kept) return true
  if (kept.needsReconnect === true || leaseHeld(kept, now) || serverMayContinue(kept, now)) return false
  return Date.parse(kept.startedAt) < Date.parse(job.created_at)
}

/** The server carries the run on if it stops moving: the page can say so. */
export function documentImportContinuesOnServer(
  summary: DocumentImportRunSummary,
  now: number,
  facts: DocumentImportRunFacts,
): boolean {
  return serverMayContinue(summary, now) && documentImportRunStillCurrent(summary, facts)
}

/**
 * The server may take the run now, before the facts are looked up: it drove
 * the latest slice, or the tab left the run silent past the stall mark. Not
 * while another worker holds it, nor before a failed attempt's retry time.
 */
export function documentImportServerMayClaim(summary: DocumentImportRunSummary, now: number): boolean {
  if (!serverMayContinue(summary, now) || leaseHeld(summary, now)) return false
  if (summary.serverRetryAt && Date.parse(summary.serverRetryAt) > now) return false
  return summary.driver === 'server' || silentFor(summary, now) > DOCUMENT_IMPORT_RUN_STALL_MS
}

/**
 * The server is driving the run, so a tab must not start a second chain on
 * it: a worker holds it, or the server answered its latest slice moments ago
 * and will take the next one. A run the server stopped trying, or one it
 * waits to retry, is the tab's again. A tab's slice in flight is not the
 * server driving: document-import-slice-hold.ts turns a second slice away.
 */
export function documentImportDrivenByServer(summary: DocumentImportRunSummary, now: number): boolean {
  if (summary.complete || summary.needsReconnect === true) return false
  if (leaseHeld(summary, now) && !isBrowserSliceLease(summary.lease)) return true
  if (summary.serverRetryAt && Date.parse(summary.serverRetryAt) > now) return false
  return (
    summary.driver === 'server' &&
    (summary.serverFailures ?? 0) < DOCUMENT_IMPORT_SERVER_MAX_FAILURES &&
    silentFor(summary, now) <= DOCUMENT_IMPORT_RUN_STALL_MS
  )
}

export interface DocumentImportRunStatus extends DocumentImportRunSummary {
  /**
   * Unfinished, silent past DOCUMENT_IMPORT_RUN_STALL_MS or given up by the
   * server, and no worker holds it: a held run is moving, and the server folds
   * its slice only at the end.
   */
  stalled: boolean
  /**
   * Left silent, the server picks the run up again on its own (crm#1581).
   * Always set by this server; a page served by an older one reads it absent.
   */
  continuesOnServer?: boolean
  /**
   * The run finished without the files on the verifikat, and a reconnect that
   * asks for access to them brings them (underlagRunLacksVoucherFiles). Set by
   * the status route only where the connect request can ask for that access.
   */
  voucherFilesNeedReconnect?: true
  /**
   * Among linked and skipped: customer invoice copies on their invoice only,
   * on no verifikat (countImportedCopiesOnInvoiceOnly). Set by the status
   * route on a finished run; a page served by an older one reads it absent.
   */
  invoiceOnly?: number
}

/**
 * The summary as the page shows it, judged against the server's clock.
 * Without facts nothing is known about the run's connection, so the server
 * is not said to continue it.
 */
export function documentImportRunStatus(
  summary: DocumentImportRunSummary,
  now: number = Date.now(),
  facts: DocumentImportRunFacts | null = null,
): DocumentImportRunStatus {
  const givenUp = (summary.serverFailures ?? 0) >= DOCUMENT_IMPORT_SERVER_MAX_FAILURES
  return {
    ...summary,
    stalled:
      !summary.complete &&
      !leaseHeld(summary, now) &&
      (givenUp || silentFor(summary, now) > DOCUMENT_IMPORT_RUN_STALL_MS),
    continuesOnServer: facts !== null && documentImportContinuesOnServer(summary, now, facts),
  }
}

/**
 * A run that stopped before it had the provider's list, and that nobody
 * carries on: it brought no file. One that waits for a reconnect is not meant,
 * its line and its button say what to do.
 */
export function documentImportRunCameToNothing(run: DocumentImportRunStatus): boolean {
  return run.stalled && run.continuesOnServer !== true && run.needsReconnect !== true && run.total === 0
}

/** The stored summary, or null when there is none (or it is not one). */
export async function readDocumentImportRun(
  settings: ExtensionSettings,
): Promise<DocumentImportRunSummary | null> {
  const stored = await settings.get<unknown>(DOCUMENT_IMPORT_RUN_KEY)
  return isDocumentImportRunSummary(stored) ? stored : null
}

/**
 * Fold one answered slice into the stored summary. Returns the summary it
 * stored, or null when the slice was not part of the recorded run.
 */
export async function recordDocumentImportSlice(
  settings: ExtensionSettings,
  slice: ImportDocumentsResult,
  cursor: string | null,
  at: string = new Date().toISOString(),
  source: DocumentImportSliceSource = { driver: 'browser' },
): Promise<DocumentImportRunSummary | null> {
  const next = foldDocumentImportSlice(await readDocumentImportRun(settings), slice, cursor, at, source)
  if (next) await settings.set(DOCUMENT_IMPORT_RUN_KEY, next)
  return next
}

/** Mark the stored run as waiting for a reconnect (see markDocumentImportNeedsReconnect). */
export async function recordDocumentImportNeedsReconnect(
  settings: ExtensionSettings,
  provider: string,
  cursor: string | null,
  at: string = new Date().toISOString(),
  run: string | null = null,
): Promise<void> {
  const next = markDocumentImportNeedsReconnect(await readDocumentImportRun(settings), provider, cursor, at, run)
  if (next) await settings.set(DOCUMENT_IMPORT_RUN_KEY, next)
}
