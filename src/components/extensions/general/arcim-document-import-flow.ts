import { sleep } from '@/lib/utils'
import { noteActiveCompanyChanged } from '@/lib/company/active-company-changed'
import { supportsUnderlagImport, underlagRunAwaitsReconnect, type UnderlagImportProvider } from '@/lib/providers/underlag-import'
import {
  documentImportRunStartedAfter,
  keptFailedSamples,
  refusedCopyAnswers,
  type DocumentImportRunStatus,
  type FailedUnderlagSample,
  type RefusedCopyAnswer,
} from '@/extensions/general/arcim-migration/lib/document-import-run'
import { unmatchedUnderlagFiles, type UnmatchedUnderlagFile } from '@/lib/providers/underlag-unmatched'
import type { CustomerInvoiceCopyCounts } from '@/extensions/general/arcim-migration/lib/import-documents'

export const ARCIM_DOCUMENT_IMPORT_ENDPOINT =
  '/api/extensions/ext/arcim-migration/import-documents'

export const PROVIDER_DOCUMENT_SCOPES_REQUIRED =
  'PROVIDER_DOCUMENT_SCOPES_REQUIRED'

/**
 * The connect request does not ask Fortnox for Arkiv and Koppla fil at all,
 * so no reconnect can grant them: the error offers no action, only the truth.
 */
export const PROVIDER_DOCUMENT_SCOPES_UNAVAILABLE =
  'PROVIDER_DOCUMENT_SCOPES_UNAVAILABLE'

/**
 * The server is carrying the run on by itself (crm#1581): this tab has
 * nothing to drive, and the page says the run goes on without it.
 */
export const PROVIDER_IMPORT_DOCUMENTS_RUNNING_ON_SERVER =
  'PROVIDER_IMPORT_DOCUMENTS_RUNNING_ON_SERVER'

/**
 * The provider refused the connection itself and the run stopped once: a
 * Fortnox token a refresh could not revive, a grant the refresh was refused,
 * or a Bokio token without the right (B11). A reconnect is the way on.
 */
export const PROVIDER_CONNECTION_REFUSED_CODES: readonly string[] = [
  'PROVIDER_AUTH_EXPIRED',
  'PROVIDER_RESOURCE_FORBIDDEN',
]

export const ARCIM_DOCUMENT_OAUTH_RESUME_KEY =
  'arcim-document-oauth-resume'

export type ArcimDocumentOAuthResumeAction = 'discover' | 'import'

export interface ArcimDocumentOAuthResume {
  action: ArcimDocumentOAuthResumeAction
  /**
   * The underlag run was started on its own from an active connection, not
   * as the tail of a migration. Carried across the full-page OAuth fallback so
   * the result page comes back without a migration verdict.
   */
  standalone: boolean
}

const STANDALONE_SUFFIX = ':standalone'

// The stored value is a resume marker ("discover", "import", optionally
// ":standalone"), never a token or credential: it tells the page which step
// to continue after the Fortnox scope popup returns. Named "marker" so
// static analysis does not read it as OAuth material written to storage.
export function serializeArcimDocumentResumeMarker(
  resume: ArcimDocumentOAuthResume,
): string {
  return resume.standalone ? `${resume.action}${STANDALONE_SUFFIX}` : resume.action
}

export function parseArcimDocumentResumeMarker(
  value: string | null,
): ArcimDocumentOAuthResume | null {
  if (value === null) return null
  const standalone = value.endsWith(STANDALONE_SUFFIX)
  const action = standalone ? value.slice(0, -STANDALONE_SUFFIX.length) : value
  if (action !== 'discover' && action !== 'import') return null
  return { action, standalone }
}

/** Poll a provider popup so closing it cannot leave the UI reconnecting forever. */
export function watchArcimOAuthPopup(
  popup: { closed: boolean },
  onClosed: () => void,
  intervalMs: number = 500,
  graceMs: number = 500,
): () => void {
  let active = true
  let graceTimeout: ReturnType<typeof setTimeout> | null = null
  const interval = globalThis.setInterval(() => {
    if (!popup.closed || !active) return
    globalThis.clearInterval(interval)
    graceTimeout = globalThis.setTimeout(() => {
      if (!active) return
      active = false
      onClosed()
    }, graceMs)
  }, intervalMs)

  return () => {
    if (!active) return
    active = false
    globalThis.clearInterval(interval)
    if (graceTimeout) globalThis.clearTimeout(graceTimeout)
  }
}

export interface ArcimDocumentImportResult {
  provider: string
  scanned: number
  linked: number
  skipped: number
  unmatched: number
  failed: number
  /**
   * Underlag whose verifikat sits in a klarmarkerat or locked year: the
   * database refuses those links until the year is reopened, so they are
   * neither failures nor retryable as they stand.
   */
  locked: number
  /** The fiscal years behind `locked` ("2024", "2022/2023"), oldest first. */
  lockedPeriods: string[]
  dryRun: boolean
  /** The first unmatched files, as the run stores them; shown through unmatchedUnderlagFiles. */
  unmatchedSamples: { uploadId: string; voucher: string; date: string; reason?: string; fileName?: string }[]
  /** The files behind `failed`, as keptFailedSamples caps them. Absent from older servers. */
  failedSamples?: FailedUnderlagSample[]
  /** Among `failed`: customer invoices the provider will not hand out as PDF (failedApart). */
  refused?: number
  /** What the provider answered about them. */
  refusedAnswers?: RefusedCopyAnswer[]
  /** Among `failed`: uploads Bokio has no content for (failedApart). Absent from older servers. */
  empty?: number
  /** Attachments in the provider's whole list (not just this call). */
  total: number
  /** The server stopped at its time budget; continue after nextCursor. */
  partial: boolean
  /** Provider id of the last handled attachment, or null when complete. */
  nextCursor: string | null
  /** Customer invoice copies among the counts (Fortnox); absent from other providers and older servers. */
  customerInvoicePdfs?: CustomerInvoiceCopyCounts
  /**
   * The totals hold slices the server counted in no answer this tab got
   * (keptRunTotals), so `customerInvoicePdfs` does not cover them all.
   */
  countedByServer?: true
  /**
   * Of the server's finished run: the customer invoice copies on their invoice
   * only, among linked and skipped (DocumentImportRunStatus.invoiceOnly).
   */
  invoiceOnly?: number
  /**
   * Attachment sources the provider refused, with the scope the refused call
   * needs, so the panel can name it.
   */
  unreachableSources: ArcimUnreachableDocumentSource[]
  /**
   * The run the server counted this slice for. Sent back with the next slice
   * so the server can continue its own run from the point it saved, also
   * after an answer this tab never got (crm#1581). Absent from older servers.
   */
  run?: string | null
}

export type ArcimDocumentScope = 'archive' | 'connectfile' | 'supplierinvoice' | 'invoice'

export interface ArcimUnreachableDocumentSource {
  /** voucher_files: the files on the verifikat, held back while the customer invoice copies came. */
  source: 'supplier_invoice_files' | 'customer_invoice_files' | 'voucher_files'
  scope: ArcimDocumentScope
  reason: 'license' | 'permission' | 'error'
  providerMessage: string | null
}

const MAX_UNMATCHED_SAMPLES = 20

/**
 * One entry per scope: the latest answer wins, as the slices run in order.
 * An error (a timeout, a 5xx) belongs to the slice that met it only: every
 * slice lists every source again, so a later slice that got through drops it.
 */
function mergeUnreachableSources(
  accumulated: ArcimUnreachableDocumentSource[],
  next: ArcimUnreachableDocumentSource[],
): ArcimUnreachableDocumentSource[] {
  const byScope = new Map(
    accumulated.filter((entry) => entry.reason !== 'error').map((entry) => [entry.scope, entry]),
  )
  for (const entry of next) byScope.set(entry.scope, entry)
  return [...byScope.values()]
}

/**
 * Fold one server call into the running totals of a multi-call import. The
 * route processes a slice per call (hosted function limit), so the numbers
 * the user sees must be the sum of every slice, not the last one.
 */
export function mergeArcimDocumentImportResults(
  accumulated: ArcimDocumentImportResult | null,
  next: ArcimDocumentImportResult,
): ArcimDocumentImportResult {
  if (!accumulated) return next
  const previousPdfs = accumulated.customerInvoicePdfs
  const nextPdfs = next.customerInvoicePdfs
  return {
    provider: next.provider,
    dryRun: next.dryRun,
    scanned: accumulated.scanned + next.scanned,
    linked: accumulated.linked + next.linked,
    skipped: accumulated.skipped + next.skipped,
    unmatched: accumulated.unmatched + next.unmatched,
    failed: accumulated.failed + next.failed,
    locked: accumulated.locked + next.locked,
    // Labels sort the same way the server sorts them: oldest year first.
    lockedPeriods: [...new Set([...accumulated.lockedPeriods, ...next.lockedPeriods])].sort(),
    unmatchedSamples: [...accumulated.unmatchedSamples, ...next.unmatchedSamples].slice(
      0,
      MAX_UNMATCHED_SAMPLES,
    ),
    failedSamples: keptFailedSamples([...(accumulated.failedSamples ?? []), ...(next.failedSamples ?? [])]),
    refused: (accumulated.refused ?? 0) + (next.refused ?? 0),
    refusedAnswers: refusedCopyAnswers([...(accumulated.refusedAnswers ?? []), ...(next.refusedAnswers ?? [])]),
    empty: (accumulated.empty ?? 0) + (next.empty ?? 0),
    total: next.total,
    partial: next.partial,
    nextCursor: next.nextCursor,
    customerInvoicePdfs: previousPdfs || nextPdfs
      ? {
          scanned: (previousPdfs?.scanned ?? 0) + (nextPdfs?.scanned ?? 0),
          linked: (previousPdfs?.linked ?? 0) + (nextPdfs?.linked ?? 0),
          invoiceOnly: (previousPdfs?.invoiceOnly ?? 0) + (nextPdfs?.invoiceOnly ?? 0),
          skipped: (previousPdfs?.skipped ?? 0) + (nextPdfs?.skipped ?? 0),
          locked: (previousPdfs?.locked ?? 0) + (nextPdfs?.locked ?? 0),
          failed: (previousPdfs?.failed ?? 0) + (nextPdfs?.failed ?? 0),
          // Absent from a server older than the count.
          refused: (previousPdfs?.refused ?? 0) + (nextPdfs?.refused ?? 0),
        }
      : undefined,
    ...(accumulated.countedByServer || next.countedByServer ? { countedByServer: true as const } : {}),
    unreachableSources: mergeUnreachableSources(accumulated.unreachableSources, next.unreachableSources),
    run: next.run ?? accumulated.run ?? undefined,
  }
}

export interface ArcimDocumentImportProblem {
  code: string | null
  requestId: string | null
  reconnectRequired: boolean
  message?: string
  /** What the source system (Fortnox/Bokio) itself answered, when known. */
  providerMessage?: string
}

/**
 * What a provider's OAuth reason names, in its words or ours (Fortnox and
 * Bokio answer in Swedish): a missing scope (invalid_scope, behörighet) or a
 * refused consent (access_denied, nekad, avbröt).
 */
const SCOPE_FAILURE_REASON = /scope|behörighet/
const CONSENT_DENIED_REASON = /denied|nekad|avbröt/

export function documentOAuthProblemFromReason(
  reason: string,
): ArcimDocumentImportProblem {
  const normalized = reason.toLowerCase()
  const scopeFailure = SCOPE_FAILURE_REASON.test(normalized)
  const consentDenied = CONSENT_DENIED_REASON.test(normalized)

  return {
    code: scopeFailure ? PROVIDER_DOCUMENT_SCOPES_REQUIRED : null,
    requestId: null,
    reconnectRequired: scopeFailure || consentDenied,
    message: reason,
  }
}

/**
 * What the underlag panel shows when the Fortnox login of a document
 * reconnect came back refused in the popup: the problem that started the
 * reconnect, now saying why the login failed (a missing licence, a cancelled
 * login, a state the callback rejected). The panel replayed that problem
 * with its own prompt and dropped the reason, so a customer whose Fortnox
 * lacks the licence for the files read "godkänn åtkomsten till Arkiv och
 * Koppla fil" after every attempt (Fortnox answers error_missing_license
 * in that case). The problem stays the prior one: the
 * connection is as it was, so its heading, its reference and the way forward
 * (log in again) still hold. A full-page return has no prior problem and
 * reads the reason alone (documentOAuthProblemFromReason).
 */
export function documentReconnectRefused(
  action: 'discover' | 'import',
  reason: string,
  prior: ArcimDocumentImportProblem | null,
): Extract<ArcimDocumentImportAction, { type: 'discovery-failed' | 'import-failed' }> {
  const problem = { ...(prior ?? { code: null, requestId: null, reconnectRequired: true }), message: reason }
  return action === 'discover' ? { type: 'discovery-failed', problem } : { type: 'import-failed', problem }
}

export type ArcimDocumentImportPhase =
  | 'hidden'
  | 'discovering'
  | 'offered'
  | 'empty'
  | 'dismissed'
  | 'discovery-error'
  | 'importing'
  | 'complete'
  | 'import-error'
  | 'reconnecting'

export interface ArcimDocumentImportState {
  phase: ArcimDocumentImportPhase
  /** The provider this panel runs for: named in the copy, target of a retry. */
  provider: UnderlagImportProvider | null
  found: number
  result: ArcimDocumentImportResult | null
  problem: ArcimDocumentImportProblem | null
  /**
   * The run the server finished on this connection, read with the look that
   * made the offer (finishedDocumentImport): the offer then leads with it.
   * Absent or null when there is none.
   */
  finished?: FinishedDocumentImportNote | null
}

export const INITIAL_ARCIM_DOCUMENT_IMPORT_STATE: ArcimDocumentImportState = {
  phase: 'hidden',
  provider: null,
  found: 0,
  result: null,
  problem: null,
}

export type ArcimDocumentImportAction =
  | { type: 'reset' }
  | {
      type: 'discovery-started'
      provider: string | null
      migrationSucceeded: boolean
    }
  | {
      type: 'discovery-succeeded'
      result: ArcimDocumentImportResult
      /** The run the server finished on this connection (finishedDocumentImport). */
      finished?: FinishedDocumentImportNote | null
    }
  | { type: 'discovery-failed'; problem: ArcimDocumentImportProblem }
  | { type: 'dismissed' }
  /**
   * `resumeFrom`: the running totals of a run that stopped, which the new
   * attempt continues instead of counting from zero.
   */
  | { type: 'import-started'; resumeFrom?: ArcimDocumentImportResult | null }
  | { type: 'import-progress'; result: ArcimDocumentImportResult }
  | { type: 'import-succeeded'; result: ArcimDocumentImportResult }
  | { type: 'import-failed'; problem: ArcimDocumentImportProblem }
  | { type: 'reconnect-started' }
  /** The login closed or was refused: back to the state the reconnect started from. */
  | { type: 'reconnect-cancelled'; phase: ArcimDocumentImportPhase }

/**
 * What "Koppla Fortnox igen" leads to, by where it was pressed. A failed import
 * picks the import up again. Anywhere else (a failed discovery, or the note
 * about supplier-invoice files under an offer, an empty result or a finished
 * import) looks again once Fortnox answers, so the files the permission held
 * back are counted before anything is fetched. From a note nothing has
 * failed, so a closed or refused login returns the panel to where it was
 * instead of showing an error (`returnTo`); from an error state the error
 * stays (`returnTo` null).
 */
export function arcimDocumentReconnectPlan(phase: ArcimDocumentImportPhase): {
  resume: ArcimDocumentOAuthResumeAction
  returnTo: ArcimDocumentImportPhase | null
} {
  return {
    resume: phase === 'import-error' ? 'import' : 'discover',
    returnTo: phase === 'offered' || phase === 'empty' || phase === 'complete' ? phase : null,
  }
}

/**
 * The completed preview is the authoritative provider source. The selected
 * provider is only a fallback for older flows that do not retain preview data.
 */
export function resolveArcimDocumentFollowUpProvider(
  previewProvider: string | null | undefined,
  selectedProvider: string | null | undefined,
): UnderlagImportProvider | null {
  const provider = previewProvider ?? selectedProvider
  return supportsUnderlagImport(provider) ? provider : null
}

/**
 * Keeps the optional document step separate from the completed migration.
 * A discovery or import failure can therefore never replace the migration's
 * own success result with a failure state.
 */
export function arcimDocumentImportReducer(
  state: ArcimDocumentImportState,
  action: ArcimDocumentImportAction,
): ArcimDocumentImportState {
  switch (action.type) {
    case 'reset':
      return INITIAL_ARCIM_DOCUMENT_IMPORT_STATE
    case 'discovery-started':
      if (!supportsUnderlagImport(action.provider) || !action.migrationSucceeded) {
        return INITIAL_ARCIM_DOCUMENT_IMPORT_STATE
      }
      return { phase: 'discovering', provider: action.provider, found: 0, result: null, problem: null }
    case 'discovery-succeeded':
      if (!supportsUnderlagImport(action.result.provider)) {
        return INITIAL_ARCIM_DOCUMENT_IMPORT_STATE
      }
      if (action.result.scanned <= 0 || (
        action.result.linked === 0 && action.result.unmatched === 0 &&
        action.result.locked === 0 && action.result.failed === 0
      )) {
        return {
          phase: 'empty',
          provider: action.result.provider,
          found: 0,
          result: action.result,
          problem: null,
        }
      }
      return {
        phase: 'offered',
        provider: action.result.provider,
        // After a finished run the offer counts every file again; otherwise only those still to link.
        found: action.finished ? action.result.scanned : action.result.linked,
        result: action.result,
        problem: null,
        finished: action.finished ?? null,
      }
    case 'discovery-failed':
      return {
        phase: 'discovery-error',
        provider: state.provider,
        found: 0,
        result: null,
        problem: action.problem,
      }
    case 'dismissed':
      return { ...state, phase: 'dismissed', problem: null }
    case 'import-started':
      // A run counts from zero: drop the dry-run preview and any totals a
      // failed run left behind, so neither is shown as this run's progress.
      // A resumed run continues the totals it stopped at instead.
      return {
        ...state,
        phase: 'importing',
        result: resumableDocumentImport(action.resumeFrom ?? null) ?? (state.result ? { ...state.result, dryRun:false, scanned:0, linked:0, skipped:0, failed:0, unmatched:0, locked:0, partial:false, nextCursor:null } : null),
        problem: null,
      }

    case 'import-progress':
      // Running totals after each server slice; the phase stays 'importing'
      // so the UI keeps its spinner and shows "x av y".
      return { ...state, phase: 'importing', result: action.result, problem: null }
    case 'import-succeeded':
      return {
        phase: 'complete',
        provider: state.provider,
        found: state.found || action.result.total || action.result.scanned,
        result: action.result,
        problem: null,
      }
    case 'import-failed':
      return { ...state, phase: 'import-error', problem: action.problem }
    case 'reconnect-started':
      return { ...state, phase: 'reconnecting' }
    case 'reconnect-cancelled':
      // The reconnect kept the counts it started from, so only the phase
      // comes back. A late success may already have moved on: leave it.
      return state.phase === 'reconnecting' ? { ...state, phase: action.phase } : state
  }
}

/**
 * What the importing panel counts: the running totals once a slice has
 * answered, and before that zero of the total discovery found, so a long
 * first slice is never a bare spinner. Null when there is no honest total.
 */
export function documentImportProgress(
  state: ArcimDocumentImportState,
): { done: number; total: number } | null {
  if (state.phase !== 'importing') return null
  if (state.result) {
    return state.result.total > 0 ? { done: state.result.scanned, total: state.result.total } : null
  }
  return state.found > 0 ? { done: 0, total: state.found } : null
}

/**
 * The totals of a run that stopped part-way, when it can be continued: the
 * server handed back a cursor past the files it already handled. Null for a
 * finished run or one that never got a slice back, which start from the top.
 */
export function resumableDocumentImport(
  result: ArcimDocumentImportResult | null,
): ArcimDocumentImportResult | null {
  return result && !result.dryRun && result.partial && result.nextCursor ? result : null
}

/**
 * The run the server kept (crm#1410) as the totals a new attempt continues,
 * when it is this provider's and stopped part-way with a cursor to continue
 * after. A reload, a closed laptop or a tab that gave up used to send the
 * next "Hämta underlag" back to the first file, downloading every file the
 * stopped run had already linked again (crm#1581). A run the provider
 * refused keeps its cursor too: it is only fetched again once the connection
 * answers, which is what the reconnect copy promises.
 *
 * The sweep skips every file up to the cursor, so a run is continued only
 * while what it read is still what there is: not when it started before
 * `notBefore` (this connection was made, so it may read another database; or
 * a ledger import landed, so files it left unmatched may match now). Null
 * then, and for a finished run, another provider's, or one that never got a
 * slice back: those start from the top.
 */
export function resumableDocumentImportRun(
  run: DocumentImportRunStatus | null | undefined,
  provider: string | null,
  notBefore: readonly (string | null | undefined)[] = [],
): ArcimDocumentImportResult | null {
  if (!run || run.complete || run.provider !== provider) return null
  if (typeof run.nextCursor !== 'string' || run.nextCursor.length === 0) return null
  // The server's continuation judges a run by the same rule (crm#1581).
  if (!documentImportRunStartedAfter(run, notBefore)) return null
  return keptRunTotals(run)
}

/** A kept run as the totals of an import: where it stands, and its run id. */
function keptRunTotals(run: DocumentImportRunStatus): ArcimDocumentImportResult {
  return {
    provider: run.provider,
    scanned: run.scanned,
    linked: run.linked,
    skipped: run.skipped,
    unmatched: run.unmatched,
    failed: run.failed,
    locked: run.locked,
    lockedPeriods: run.lockedPeriods,
    dryRun: false,
    unmatchedSamples: run.unmatchedSamples,
    failedSamples: run.failedSamples ?? [],
    refused: run.refused ?? 0,
    refusedAnswers: run.refusedAnswers ?? [],
    empty: run.empty ?? 0,
    total: run.total,
    partial: !run.complete,
    nextCursor: run.complete ? null : run.nextCursor,
    unreachableSources: run.unreachableSources,
    countedByServer: true,
    ...(run.complete && run.invoiceOnly !== undefined ? { invoiceOnly: run.invoiceOnly } : {}),
    // Its run id: the next slice continues that run where the server got to.
    run: run.startedAt,
  }
}

/** A finished run's files in place, apart: on their verifikat, and copies on their invoice only. */
function splitInPlace(run: { linked: number; skipped: number; invoiceOnly?: number }) {
  const inPlace = run.linked + run.skipped
  const invoiceOnly = Math.min(run.invoiceOnly ?? 0, inPlace)
  return { onVerifikat: inPlace - invoiceOnly, invoiceOnly }
}

/**
 * Where the files of a finished import are, as the panel says it: on their
 * verifikat, already there before it, and customer invoice copies on their
 * invoice only. The server's run counts those copies over the whole run, not
 * apart for the new and the skipped, so with any the two are said as one.
 */
export function placedUnderlag(result: ArcimDocumentImportResult): {
  onVerifikat: number
  alreadyThere: number
  invoiceOnly: number
} {
  if (result.invoiceOnly) return { ...splitInPlace(result), alreadyThere: 0 }
  const invoiceOnly = result.customerInvoicePdfs?.invoiceOnly ?? 0
  return { onVerifikat: result.linked - invoiceOnly, alreadyThere: result.skipped, invoiceOnly }
}

/** The parts of the migration status route the resume reads. */
interface ArcimMigrationStatusForResume {
  consents?: { id: string; provider: string; createdAt?: string }[]
  latestCompletedSieImport?: { imported_at: string | null; created_at: string } | null
  latestDocumentImport?: DocumentImportRunStatus | null
}

export const ARCIM_MIGRATION_STATUS_ENDPOINT = '/api/extensions/ext/arcim-migration/status'

/** The run the server keeps, read for one connection. */
export interface KeptDocumentImport {
  /** The company's latest underlag run; null when none was recorded. */
  run: DocumentImportRunStatus | null
  /** The connection's provider. */
  provider: string
  /** What a run must have started after to be continued (resumableDocumentImportRun). */
  notBefore: (string | null | undefined)[]
}

/**
 * The run the server keeps, as the status route has it now, for this
 * connection. Null when the server cannot say: the read failed, or the
 * connection is not listed (gone, or another company's).
 */
export async function fetchKeptDocumentImport(
  consentId: string,
  fetcher: typeof fetch = fetch,
): Promise<KeptDocumentImport | null> {
  try {
    const response = await fetcher(ARCIM_MIGRATION_STATUS_ENDPOINT)
    if (!response.ok) return null
    const status = (await response.json()) as ArcimMigrationStatusForResume | null
    const consent = status?.consents?.find((entry) => entry.id === consentId)
    if (!consent) return null
    const ledger = status?.latestCompletedSieImport
    return {
      run: status?.latestDocumentImport ?? null,
      provider: consent.provider,
      notBefore: [consent.createdAt, ledger ? (ledger.imported_at ?? ledger.created_at) : null],
    }
  } catch {
    // Safe to ignore: without the kept run the import goes on from what this
    // tab knows, as it did before, and the files already linked are skipped.
    return null
  }
}

/**
 * Where the kept run for this connection stands now, read from the server
 * when the import starts rather than from the page's earlier copy: a run
 * this tab finished since then must not be continued from where it stood
 * before. Null when there is nothing to continue or the server cannot say:
 * the import then starts from the top, which is always safe.
 */
export async function fetchResumableDocumentImport(
  consentId: string,
  fetcher: typeof fetch = fetch,
): Promise<ArcimDocumentImportResult | null> {
  const kept = await fetchKeptDocumentImport(consentId, fetcher)
  return kept ? resumableDocumentImportRun(kept.run, kept.provider, kept.notBefore) : null
}

/**
 * The run the server finished on this connection, as the offer after a look
 * at the source leads with it: the files are on their verifikat, so that is
 * the news, and fetching again (for files added in the source since) is the
 * quiet way on. The offer used to lead with "Hämta N underlag" whatever the
 * server kept: a customer whose every file had come in fetched them all again
 * and again, each run downloading every file to find it in place.
 *
 * The run counts when it reached the end of a provider's list that held
 * files (a run over an empty list says nothing about the files there now),
 * is this provider's and this connection's (a run recorded before runs named
 * their connection is taken as this one's), and started after the connection
 * was made and after the latest ledger import, the rule a resume follows: a
 * ledger import since may have replaced the verifikat the files went on, so
 * the offer leads with the count again. Null otherwise, and when the server
 * cannot say.
 */
export function finishedDocumentImport(
  kept: KeptDocumentImport | null,
  consentId: string,
): FinishedDocumentImportNote | null {
  const run = kept?.run
  if (!kept || !run || !run.complete || run.provider !== kept.provider) return null
  if (run.consentId !== undefined && run.consentId !== consentId) return null
  if (!documentImportRunStartedAfter(run, kept.notBefore)) return null
  const note = documentImportRunNote(run)
  return note?.kind === 'complete' && note.total > 0 ? note : null
}

/**
 * Where an import goes on after a slice whose answer this tab never got: a
 * phone that slept or lost its connection while the slice ran. The server
 * keeps every slice it runs, answered or not, and its continuation
 * (document-import-continuation.ts) finishes a run its tab left silent, but
 * the page counted only the answers it got: it stood at "0 av N" while the
 * run moved on and finished. A retried first slice, with no run id to send
 * yet, also started the run over from the top.
 *
 * The kept run is this import's when it is the run the import holds the id
 * of (`at.run`), or one that started after the import began: its startedAt
 * is not that of the run the server kept then (`keptBefore`: null when none
 * was, undefined when that read failed, which leaves only `at.run`). A
 * finished one ends the import with its totals. An unfinished one past the
 * tab's cursor is continued from its cursor, with its totals; one behind it
 * (a slice whose summary the server could not store) is not, or files would
 * run twice. Null leaves the retry as it was.
 *
 * The status route also answers "no run" when it could not read the run, so
 * a null `keptBefore` may hide an older one. An unfinished run is continued
 * on it all the same: the resume at the import's start would have continued
 * it too. A finished one is taken on a run id or a start read that saw a
 * run only, or an older finished run would end the import before it
 * fetched anything.
 */
export function documentImportAfterLostAnswer(
  kept: KeptDocumentImport | null,
  at: { cursor: string | undefined; run: string | undefined },
  keptBefore: string | null | undefined,
): ArcimDocumentImportResult | null {
  const run = kept?.run
  if (!kept || !run || run.provider !== kept.provider) return null
  const startedLater =
    keptBefore !== undefined && run.startedAt !== keptBefore && (keptBefore !== null || !run.complete)
  const thisImports = run.startedAt === at.run || startedLater
  if (!thisImports || !documentImportRunStartedAfter(run, kept.notBefore)) return null
  if (run.complete) return keptRunTotals(run)
  const resumable = resumableDocumentImportRun(run, kept.provider, kept.notBefore)
  if (!resumable?.nextCursor) return null
  return at.cursor === undefined || resumable.nextCursor > at.cursor ? resumable : null
}

/**
 * The import's totals after a slice that answered on a retry. A retry can go
 * on behind the try whose answer was lost: the server lets that one finish
 * first and starts the retry where it ended, so its files are in no answer
 * this tab got. The kept run counts every slice; it is taken when it stands
 * exactly where this answer left the import and counts more than the tab.
 */
function countLostSlices(
  merged: ArcimDocumentImportResult,
  slice: ArcimDocumentImportResult,
  kept: KeptDocumentImport | null,
): ArcimDocumentImportResult {
  const run = kept?.run
  if (!run || run.startedAt !== slice.run || run.scanned <= merged.scanned) return merged
  const standsAtAnswer = slice.partial
    ? !run.complete && run.nextCursor === slice.nextCursor
    : run.complete
  return standsAtAnswer ? keptRunTotals(run) : merged
}

/**
 * A finished import's totals as the server's run has them, when the tab went
 * on from slices it never saw: only the run can say where their customer
 * invoice copies went. The tab's own totals when the run cannot be read.
 */
function finishedRunTotals(
  merged: ArcimDocumentImportResult,
  run: string | undefined,
  kept: KeptDocumentImport | null,
): ArcimDocumentImportResult {
  return kept?.run?.complete && kept.run.startedAt === run ? keptRunTotals(kept.run) : merged
}

export class ArcimDocumentImportRequestError extends Error {
  constructor(
    readonly problem: ArcimDocumentImportProblem,
    /** The route's HTTP status; null when it answered 200 with an unusable body. */
    readonly status: number | null = null,
  ) {
    super(problem.code ?? 'ARCIM_DOCUMENT_IMPORT_FAILED')
    this.name = 'ArcimDocumentImportRequestError'
  }
}

/**
 * A slice that failed for a reason a later attempt can outlive: the network
 * dropped, the server or the database blinked (a 5xx), or a rate limit. A
 * refusal (4xx: scopes, validation) is an answer, not a blink, and is never
 * retried. Retrying a slice is safe: the files it already archived are
 * skipped by hash on the next pass.
 */
function isTransientImportFailure(error: unknown): boolean {
  if (error instanceof ArcimDocumentImportRequestError) {
    return error.status !== null && (error.status >= 500 || error.status === 429)
  }
  // fetch rejects with a TypeError when the request never got an answer.
  return error instanceof TypeError
}

function problemFromPayload(payload: unknown): ArcimDocumentImportProblem {
  const error = (payload as { error?: unknown } | null)?.error
  const structured =
    error && typeof error === 'object'
      ? (error as { code?: unknown; requestId?: unknown; details?: unknown })
      : null
  const code = typeof structured?.code === 'string' ? structured.code : null
  const requestId =
    typeof structured?.requestId === 'string' ? structured.requestId : null
  const details =
    structured?.details && typeof structured.details === 'object'
      ? (structured.details as { providerMessage?: unknown })
      : null
  const providerMessage =
    typeof details?.providerMessage === 'string' && details.providerMessage.trim()
      ? details.providerMessage.trim()
      : null

  return {
    code,
    requestId,
    reconnectRequired:
      code === PROVIDER_DOCUMENT_SCOPES_REQUIRED ||
      (code !== null && PROVIDER_CONNECTION_REFUSED_CODES.includes(code)),
    ...(providerMessage ? { providerMessage } : {}),
  }
}

type WireDocumentImportResult = Omit<
  ArcimDocumentImportResult,
  'total' | 'partial' | 'nextCursor' | 'locked' | 'lockedPeriods' | 'unreachableSources'
> &
  Partial<
    Pick<
      ArcimDocumentImportResult,
      'total' | 'partial' | 'nextCursor' | 'locked' | 'lockedPeriods' | 'unreachableSources'
    >
  >

const DOCUMENT_SCOPES: readonly ArcimDocumentScope[] = ['archive', 'connectfile', 'supplierinvoice', 'invoice']
const UNREACHABLE_SOURCES: readonly ArcimUnreachableDocumentSource['source'][] = [
  'supplier_invoice_files',
  'customer_invoice_files',
  'voucher_files',
]
const UNREACHABLE_REASONS: readonly ArcimUnreachableDocumentSource['reason'][] = [
  'license',
  'permission',
  'error',
]

function isUnreachableSource(value: unknown): value is ArcimUnreachableDocumentSource {
  if (!value || typeof value !== 'object') return false
  const entry = value as Partial<ArcimUnreachableDocumentSource>
  return (
    UNREACHABLE_SOURCES.includes(entry.source as ArcimUnreachableDocumentSource['source']) &&
    DOCUMENT_SCOPES.includes(entry.scope as ArcimDocumentScope) &&
    UNREACHABLE_REASONS.includes(entry.reason as ArcimUnreachableDocumentSource['reason'])
  )
}

function isCustomerInvoicePdfCounts(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const counts = value as Record<string, unknown>
  return ['scanned', 'linked', 'invoiceOnly', 'skipped', 'locked', 'failed']
    .every((key) => typeof counts[key] === 'number')
}

function isDocumentImportResult(value: unknown): value is WireDocumentImportResult {
  if (!value || typeof value !== 'object') return false
  const result = value as Partial<ArcimDocumentImportResult>
  return (
    typeof result.provider === 'string' &&
    typeof result.scanned === 'number' &&
    typeof result.linked === 'number' &&
    typeof result.skipped === 'number' &&
    typeof result.unmatched === 'number' &&
    typeof result.failed === 'number' &&
    typeof result.dryRun === 'boolean' &&
    Array.isArray(result.unmatchedSamples) &&
    (result.customerInvoicePdfs === undefined || isCustomerInvoicePdfCounts(result.customerInvoicePdfs))
  )
}

/**
 * Older servers answer without the resume fields (a single complete slice),
 * without the locked-year count (nothing was told apart as locked) and
 * without unreachable sources (supplier-invoice files were not read).
 */
function normalizeDocumentImportResult(
  result: WireDocumentImportResult,
): ArcimDocumentImportResult {
  return {
    ...result,
    unreachableSources: Array.isArray(result.unreachableSources)
      ? result.unreachableSources.filter(isUnreachableSource).map((entry) => ({
          source: entry.source,
          scope: entry.scope,
          reason: entry.reason,
          providerMessage:
            typeof entry.providerMessage === 'string' && entry.providerMessage.trim()
              ? entry.providerMessage.trim()
              : null,
        }))
      : [],
    locked: typeof result.locked === 'number' ? result.locked : 0,
    lockedPeriods: Array.isArray(result.lockedPeriods)
      ? result.lockedPeriods.filter((label): label is string => typeof label === 'string')
      : [],
    total: typeof result.total === 'number' ? result.total : result.scanned,
    partial: result.partial === true,
    nextCursor:
      typeof result.nextCursor === 'string' && result.nextCursor.length > 0 && result.partial === true
        ? result.nextCursor
        : null,
    run: typeof result.run === 'string' && result.run.length > 0 ? result.run : undefined,
    failedSamples: Array.isArray(result.failedSamples) ? result.failedSamples.filter(isFailedSample) : [],
    refused: result.customerInvoicePdfs?.refused ?? 0,
    refusedAnswers: result.customerInvoicePdfs?.refusedAnswers ?? [],
    empty: typeof result.empty === 'number' ? result.empty : 0,
  }
}

/**
 * What `failed` counts, told apart: files a new run can bring, and the ones no
 * new run brings: customer invoices the provider will not hand out as PDF, and
 * uploads Bokio has no content for.
 * They used to be one number under "Försök igen", so a person was sent to
 * fetch the same invoices again, every one refused again.
 */
export function failedApart({ failed, failedSamples = [], refused = 0, refusedAnswers = [], empty = 0 }: {
  failed: number
  failedSamples?: FailedUnderlagSample[]
  refused?: number
  refusedAnswers?: RefusedCopyAnswer[]
  empty?: number
}) {
  return {
    failed: failed - refused - empty,
    failedSamples: failedSamples.filter((sample) => !sample.refused && !sample.empty),
    refused,
    refusedSamples: failedSamples.filter((sample) => sample.refused),
    refusedAnswers,
    empty,
    emptySamples: failedSamples.filter((sample) => sample.empty),
  }
}

const FAILED_SAMPLE_KINDS: readonly FailedUnderlagSample['kind'][] = ['voucher', 'supplier_invoice', 'customer_invoice']

function isFailedSample(value: unknown): value is FailedUnderlagSample {
  if (!value || typeof value !== 'object') return false
  const sample = value as Record<string, unknown>
  return (
    typeof sample.uploadId === 'string' &&
    FAILED_SAMPLE_KINDS.includes(sample.kind as FailedUnderlagSample['kind']) &&
    typeof sample.label === 'string' &&
    typeof sample.date === 'string' &&
    (sample.journalEntryId === null || typeof sample.journalEntryId === 'string')
  )
}

/**
 * Call the existing POST route for both discovery and the actual import.
 * `cursor` resumes a partial import; omit it for discovery and the first slice.
 * `run` is the run id an earlier answer of this import carried.
 */
export async function requestArcimDocumentImport(
  consentId: string,
  dryRun: boolean,
  fetcher: typeof fetch = fetch,
  cursor?: string,
  run?: string,
  onProgress?: (result:ArcimDocumentImportResult)=>void,
): Promise<ArcimDocumentImportResult> {
  const response = await fetcher(ARCIM_DOCUMENT_IMPORT_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      consentId,
      dryRun,
      ...(cursor === undefined ? {} : { cursor }),
      ...(run === undefined ? {} : { run }),
      ...(!dryRun && onProgress ? { progress: true } : {}),
    }),
  })
  if (response.ok && response.headers.get('Content-Type')?.includes('text/event-stream')) {
    return readDocumentImportProgress(response, onProgress)
  }
  const payload = await response.json().catch(() => null)

  if (!response.ok) {
    const problem = problemFromPayload(payload)
    // The dispatcher refused the slice, or the import stopped part-way at a
    // write the database refused (import-documents.ts).
    noteActiveCompanyChanged(problem.code)
    throw new ArcimDocumentImportRequestError(problem, response.status)
  }

  const result = (payload as { result?: unknown } | null)?.result
  if (!isDocumentImportResult(result)) {
    throw new ArcimDocumentImportRequestError({
      code: null,
      requestId: null,
      reconnectRequired: false,
    })
  }

  return normalizeDocumentImportResult(result)
}

/**
 * A look at the source before an import: the dry run counts what is there,
 * and the run the server keeps says whether a finished one already put the
 * files on their verifikat (finishedDocumentImport). Both are read at once;
 * a status read that fails leaves the offer as it was. Throws as the dry run
 * does.
 */
export async function discoverArcimDocuments(
  consentId: string,
  fetcher: typeof fetch = fetch,
): Promise<Extract<ArcimDocumentImportAction, { type: 'discovery-succeeded' }>> {
  const [result, kept] = await Promise.all([
    runArcimDocumentDiscoveryToCompletion(consentId, fetcher),
    fetchKeptDocumentImport(consentId, fetcher),
  ])
  return { type: 'discovery-succeeded', result, finished: finishedDocumentImport(kept, consentId) }
}

/** Read incrementally, including UTF-8 text and events split across chunks. */
async function readDocumentImportProgress(response:Response,onProgress?: (result:ArcimDocumentImportResult)=>void):Promise<ArcimDocumentImportResult> {
  if(!response.body)throw new ArcimDocumentImportRequestError({code:null,requestId:null,reconnectRequired:false})
  const reader=response.body.getReader(), decoder=new TextDecoder()
  let buffer=''
  try {
    while(true){
      const {done,value}=await reader.read()
      buffer+=decoder.decode(value,{stream:!done})
      let separator:RegExpExecArray|null
      while((separator=/\r?\n\r?\n/.exec(buffer))){
        const frame=buffer.slice(0,separator.index);buffer=buffer.slice(separator.index+separator[0].length)
        const data=frame.split(/\r?\n/).filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trimStart()).join('\n')
        if(!data)continue
        const event=JSON.parse(data) as {type:string;result?:unknown;payload?:unknown}
        if(event.type==='error')throw new ArcimDocumentImportRequestError(problemFromPayload(event.payload))
        if(!isDocumentImportResult(event.result))throw new Error('Invalid document progress')
        const result=normalizeDocumentImportResult(event.result)
        if(event.type==='complete')return result
        if(event.type!=='progress')throw new Error('Unknown document progress event')
        onProgress?.(result)
      }
      if(buffer.length>1_000_000 || done)throw new Error('Document progress ended without a result')
    }
  } catch(error) {
    if(error instanceof ArcimDocumentImportRequestError)throw error
    throw new ArcimDocumentImportRequestError({code:null,requestId:null,reconnectRequired:false})
  } finally {await reader.cancel().catch(()=>{ /* Cancellation is cleanup after the result or failure was already delivered. */ });reader.releaseLock()}
}

/** Far above any real list: a guard against a server that never completes. */
const MAX_IMPORT_ROUNDS = 500

/**
 * The dry run over every slice: a first slice that finds nothing new does not
 * mean the rest of the source holds nothing (the offer counts what would be
 * linked, not what was scanned).
 */
export async function runArcimDocumentDiscoveryToCompletion(
  consentId: string,
  fetcher: typeof fetch = fetch,
): Promise<ArcimDocumentImportResult> {
  let accumulated: ArcimDocumentImportResult | null = null
  let cursor: string | undefined
  for (let round = 0; round < MAX_IMPORT_ROUNDS; round++) {
    const slice = await requestArcimDocumentImport(consentId, true, fetcher, cursor)
    accumulated = mergeArcimDocumentImportResults(accumulated, slice)
    if (!slice.partial) return { ...accumulated, partial: false, nextCursor: null }
    if (slice.nextCursor === null || (cursor !== undefined && slice.nextCursor <= cursor)) break
    cursor = slice.nextCursor
  }
  throw new ArcimDocumentImportRequestError({ code: ARCIM_DOCUMENT_IMPORT_STALLED, requestId: null, reconnectRequired: false })
}

export const ARCIM_DOCUMENT_IMPORT_STALLED = 'ARCIM_DOCUMENT_IMPORT_STALLED'

/**
 * Waits before each new attempt at a slice that failed transiently. A deploy
 * that reloads the database schema answered every request with a 5xx for a
 * few seconds and stopped a 3 475-file sweep at 1 897 (crm#1409); a minute of
 * patience outlives that without hiding a real outage for long.
 */
export const DOCUMENT_IMPORT_RETRY_DELAYS_MS: readonly number[] = [2_000, 10_000, 30_000]

/**
 * Run the real import to completion: the route works through one time-budgeted
 * slice per call and hands back a cursor, so this loops until the server says
 * it reached the end, reporting running totals after every slice. A slice that
 * fails transiently (network, 5xx, 429) is tried again after each of
 * `retryDelaysMs`; any other request error, or a transient one that outlasts
 * them, aborts the loop. The slices already archived stay linked, and
 * `resumeFrom` (the totals the stopped run reported) continues after the last
 * handled file instead of starting over. A server that keeps answering
 * "partial" without advancing (or past the round guard) is reported as a
 * failure, never as a completed import: the retry button resumes safely.
 *
 * With `keptRun`, a slice whose answer never came reads the run the server
 * kept before it is tried again, and goes on from there or ends with it
 * (documentImportAfterLostAnswer). A slice the server got further than is a
 * new slice, so its tries start over. A retry that answers is counted with
 * the slices whose answers were lost before it (countLostSlices).
 */
export async function runArcimDocumentImportToCompletion(
  consentId: string,
  options: {
    fetcher?: typeof fetch
    onProgress?: (accumulated: ArcimDocumentImportResult) => void
    resumeFrom?: ArcimDocumentImportResult | null
    retryDelaysMs?: readonly number[]
    wait?: (ms: number) => Promise<void>
    /** Reads the run the server keeps for this connection (fetchKeptDocumentImport). */
    keptRun?: () => Promise<KeptDocumentImport | null>
  } = {},
): Promise<ArcimDocumentImportResult> {
  const fetcher = options.fetcher ?? fetch
  const retryDelaysMs = options.retryDelaysMs ?? DOCUMENT_IMPORT_RETRY_DELAYS_MS
  const wait = options.wait ?? sleep
  const keptRun = options.keptRun
  const resumeFrom = resumableDocumentImport(options.resumeFrom ?? null)
  let accumulated: ArcimDocumentImportResult | null = resumeFrom
  let cursor: string | undefined = resumeFrom?.nextCursor ?? undefined
  // The server's id for this run, from its latest answer: a retried slice
  // whose answer was lost then continues where the server got to (crm#1581).
  let run: string | undefined = resumeFrom?.run ?? undefined
  // Without an id yet, the run the server keeps as this import begins: one it
  // keeps later under another startedAt began after it.
  const keptBefore = keptRun && run === undefined
    ? await keptRun().then((kept) => (kept ? (kept.run?.startedAt ?? null) : undefined))
    : undefined

  /** The next slice's answer, or the server's finished run when its answer never came. */
  const requestSlice = async (): Promise<
    { slice: ArcimDocumentImportResult; retried: boolean } | { finished: ArcimDocumentImportResult }
  > => {
    let failures = 0
    let retried = false
    for (;;) {
      try {
        return { slice: await requestArcimDocumentImport(consentId, false, fetcher, cursor, run, options.onProgress ? (slice) => options.onProgress?.(mergeArcimDocumentImportResults(accumulated, slice)) : undefined), retried }
      } catch (error) {
        if (failures >= retryDelaysMs.length || !isTransientImportFailure(error)) throw error
        retried = true
        await wait(retryDelaysMs[failures])
        failures++
        const kept = keptRun ? documentImportAfterLostAnswer(await keptRun(), { cursor, run }, keptBefore) : null
        if (!kept) continue
        accumulated = kept
        run = kept.run ?? run
        if (!kept.partial) return { finished: kept }
        cursor = kept.nextCursor ?? cursor
        options.onProgress?.(kept)
        failures = 0
      }
    }
  }

  for (let round = 0; round < MAX_IMPORT_ROUNDS; round++) {
    const answer = await requestSlice()
    if ('finished' in answer) return answer.finished
    const slice = answer.slice
    run = slice.run ?? run
    accumulated = mergeArcimDocumentImportResults(accumulated, slice)
    if (answer.retried && keptRun) accumulated = countLostSlices(accumulated, slice, await keptRun())
    if (!slice.partial) {
      if (accumulated.countedByServer && accumulated.invoiceOnly === undefined && keptRun) {
        accumulated = finishedRunTotals(accumulated, run, await keptRun())
      }
      return { ...accumulated, partial: false, nextCursor: null }
    }
    if (slice.nextCursor === null || (cursor !== undefined && slice.nextCursor <= cursor)) {
      break
    }
    cursor = slice.nextCursor
    options.onProgress?.(accumulated)
  }

  throw new ArcimDocumentImportRequestError({
    code: ARCIM_DOCUMENT_IMPORT_STALLED,
    requestId: null,
    reconnectRequired: false,
  })
}

/**
 * The latest run goes no further until the connection is made again: the
 * provider refused it (B11), or the run finished without the files on the
 * verifikat, which only the reconnect asks for access to. Fetching again
 * would meet the same refusal.
 */
export function documentRunNeedsReconnect(run: DocumentImportRunStatus): boolean {
  return underlagRunAwaitsReconnect(run) || run.voucherFilesNeedReconnect === true
}

/**
 * What the reconnect on the connection's row goes on to once Fortnox answers,
 * and the problem it shows if the login fails. After a run that finished
 * without the files on the verifikat the files are fetched at once, as the
 * row says: the person asked for exactly those, and a look would lead with
 * the finished run. After a refused connection it looks for underlag first.
 */
export function documentRunReconnectPlan(run: DocumentImportRunStatus | null | undefined): {
  resume: ArcimDocumentOAuthResumeAction
  problem: ArcimDocumentImportProblem
} {
  const filesNeedAccess = run?.voucherFilesNeedReconnect === true
  return {
    resume: filesNeedAccess ? 'import' : 'discover',
    problem: {
      code: filesNeedAccess ? PROVIDER_DOCUMENT_SCOPES_REQUIRED : 'PROVIDER_AUTH_EXPIRED',
      requestId: null,
      reconnectRequired: true,
    },
  }
}

/**
 * What the connections list says about the latest underlag run, from the
 * summary the server keeps (crm#1410): the outcome of a finished run, or how
 * far an unfinished one got and whether it is still moving. Null when no run
 * was recorded.
 */
export type DocumentImportRunNote =
  | {
      kind: 'complete'
      date: string
      /** On their verifikat: linked by this run or already there. */
      present: number
      /** Customer invoice copies on their invoice only, so not in `present`. */
      invoiceOnly: number
      total: number
      unmatched: number
      /** The first files behind `unmatched`. */
      unmatchedFiles: UnmatchedUnderlagFile[]
      locked: number
      lockedYears: string
      /** The sources the provider held back, each named once. */
      unreachable: ArcimUnreachableDocumentSource['source'][]
    } & ReturnType<typeof failedApart>
  /**
   * running: a slice answered moments ago. resuming: silent, and the server
   * picks it up again on its own (crm#1581). stopped: silent, and only
   * "Hämta underlag" moves it. license: stopped because the provider refuses
   * it for want of a licence, which comes before another try.
   */
  | { kind: 'running' | 'resuming' | 'stopped' | 'license'; date: string; scanned: number; total: number }
  /**
   * A run the server started on its own after a register job, moving or
   * about to, before its first slice counted anything: there is no "x of y"
   * to show yet.
   */
  | { kind: 'queued'; date: string }
  /** The provider refused the connection: nothing moves until it is reconnected (B11). */
  | { kind: 'reconnect'; date: string; provider: string }

/** A run that reached the end of the provider's list, as the page shows it. */
export type FinishedDocumentImportNote = Extract<DocumentImportRunNote, { kind: 'complete' }>

export function documentImportRunNote(
  run: DocumentImportRunStatus | null | undefined,
): DocumentImportRunNote | null {
  if (!run) return null
  if (!run.complete && run.needsReconnect) {
    return { kind: 'reconnect', date: run.updatedAt, provider: run.provider }
  }
  if (!run.complete) {
    // An older server sends no continuesOnServer: such a run only moves again
    // when someone starts it.
    const at = { date: run.updatedAt, scanned: run.scanned, total: run.total }
    if (run.stalled && run.continuesOnServer !== true) return { kind: run.licenseMissing ? 'license' : 'stopped', ...at }
    if (run.scanned === 0 && run.total === 0) return { kind: 'queued', date: run.updatedAt }
    return { kind: run.stalled ? 'resuming' : 'running', ...at }
  }
  const { onVerifikat, invoiceOnly } = splitInPlace(run)
  return {
    kind: 'complete',
    date: run.updatedAt,
    present: onVerifikat,
    invoiceOnly,
    total: run.total,
    unmatched: run.unmatched,
    unmatchedFiles: unmatchedUnderlagFiles(run.provider, run.unmatchedSamples),
    locked: run.locked,
    lockedYears: run.lockedPeriods.join(', '),
    ...failedApart(run),
    unreachable: [...new Set(run.unreachableSources.map((entry) => entry.source))],
  }
}
