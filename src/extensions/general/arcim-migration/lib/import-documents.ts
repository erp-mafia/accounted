import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { explainUnmatchedDocument, pageUnmatchedDocuments, type UnmatchedProviderDocument, type ProviderDocumentMatchReview } from '@/lib/providers/document-match-review'
/**
 * Provider document (underlag) import: best-effort, re-runnable.
 *
 * The migration imports the GL via SIE and the entity registers via the
 * provider API, but the receipts/underlag attached to each verifikat are not
 * carried by either. This step closes that gap for Bokio and Fortnox: it
 * resolves each receipt's target Accounted verifikat from the SIE-preserved
 * provider voucher number, and stores it through the document service
 * (storage + document_attachments), linked to the journal entry.
 *
 * Guarantees:
 *  - Idempotent: a receipt already archived for this verifikat (same content
 *    AND same journal entry, keyed on company_id + sha256 + journal_entry_id)
 *    is skipped, so re-runs don't duplicate. The pair matters: the same file
 *    content can legitimately back several verifikat (one arrende contract
 *    attached to each year's arrende verifikat), so content alone must not
 *    dedup across vouchers. This matters because a receipt linked to a posted
 *    verifikat becomes räkenskapsinformation and is undeletable
 *    (BFL 7 kap 2§ / WORM triggers).
 *  - A file an earlier run stored (a Bokio upload by record_bokio_upload, a
 *    Fortnox file by the arrival it was given) is known to be on its verifikat
 *    without a download. It used to be fetched again just to compare its
 *    content, so a re-run of a whole Bokio archive met the rate limit and
 *    named a file that was in place as one that could not be fetched, and a
 *    Fortnox re-run took as long as the first run for a few missing files.
 *  - Never adds to a verifikat that already carries underlag from another
 *    path (the underlag wizard, an API client, a manual upload): those are
 *    skipped without a download. Only this import's own earlier files let a
 *    re-run continue on a verifikat.
 *  - A file links only to the live (posted) copy of its verifikat, never to
 *    a reversed one: the registration linker's rule (isLiveCopy). An SIE
 *    re-sync of a year leaves a reversed copy of every verifikat beside the
 *    live one under the same source ref, and counting that copy left every
 *    file of a re-synced year unmatched. A ref that only reversed copies
 *    carry, or that several live ones carry, stays unmatched with its reason.
 *  - A Bokio receipt links only when Bokio's entry date equals the
 *    verifikat's date; a mismatch is reported as unmatched.
 *  - A receipt whose verifikat sits in a klarmarkerat or locked fiscal year
 *    is reported as locked, without a download: the period-lock trigger
 *    would refuse the link, so it is not a failure a retry could fix. The
 *    exception is a verifikat an earlier run already put files on (the year
 *    was locked after it): there the content tells a file that is already
 *    on it (skipped) from one still missing (locked).
 *  - Best-effort: a per-receipt failure is counted and logged, never thrown,
 *    so one bad download can't abort the sweep. A refusal of the connection
 *    itself is not per-receipt: a Fortnox 401 that a real token refresh
 *    cannot outlive, or a Bokio token it no longer accepts, stops the sweep
 *    once (ProviderConnectionRefusedError) instead of failing every file left.
 *    Nor is a write the database refuses the session in this company
 *    (refusedByCompanyContext): the slice ends before that file instead.
 *    A link an SIE import in the company holds back for a moment (55P03 on
 *    the verifikat's fiscal year row) is tried again after short waits
 *    (retryWhileLocked) before it counts as failed.
 *  - An outage is never the file's failure (isOutage: the provider, the
 *    storage or the database was away or had no room). The slice stops before
 *    the file, and ends in the error when it began with it: the run is tried
 *    again from there, and stays unfinished when the tries run out. Counted as
 *    failed, the file was given up and the run reported complete, so a few
 *    minutes' outage cost every file they met.
 *
 * Driven from its own /import-documents route rather than the migration's
 * critical path: provider document APIs are rate-limited and a full sweep can
 * issue hundreds of download calls. Fortnox's voucher and supplier-invoice
 * files need the archive and connectfile scopes, which a connection made
 * before every login asked for them lacks; without them the customer invoice copies (below) still
 * come, and the files they hold back are reported.
 *
 * Fortnox keeps underlag in two places: on the verifikat (voucher file
 * connections) and on the supplier invoice (supplier-invoice file
 * connections). The second is where a scanned leverantörsfaktura lives, so
 * reading only the first left every supplier-invoice verifikat (the D series
 * by default) without its invoice (crm#1146, PH 176). A supplier-invoice file
 * is linked to the verifikat that booked the invoice, which Fortnox names on
 * the invoice (series, number, financial year) and the SIE import preserved
 * as the source ref: the same resolution as a voucher file. Under
 * kontantmetoden Fortnox books the invoice only when it is paid, so that
 * verifikat is its one payment, taken only in a year Fortnox marks CASH and
 * only once the invoice is paid in full (crm#2112). That source is
 * additive: a refusal on it (scope or licence) is reported in
 * `unreachableSources` and never stops the voucher files.
 *
 * A third Fortnox source is the customer invoice itself (#165): each invoice
 * the migration imported from this Fortnox account gets Fortnox's own PDF of
 * it (the preview action; never print or email), recorded as the invoice's
 * archived copy (an `invoice_deliveries` row with channel 'import') and
 * linked to the verifikat that booked it. That verifikat is the invoice's own
 * link when the migration made one to a live migrated verifikat, otherwise
 * the one Fortnox names on the invoice (VoucherSeries + VoucherNumber +
 * VoucherYear) through the SIE-preserved source ref. When neither singles out
 * one verifikat, or that verifikat already carries underlag from another
 * path, the copy goes on the invoice only: a link to the wrong verifikat
 * could never be undone. The copy is stored unlinked, then held by its
 * delivery, then anchored on the verifikat, so a failed delivery leaves a
 * deletable file that is removed again, never an orphan on a verifikat. A
 * re-render is a new file every time, so idempotency is per invoice, not per
 * content: an invoice that holds its imported copy is skipped before any
 * Fortnox call, and the database keeps one imported copy per invoice.
 * Additive like the supplier-invoice files: a refusal is reported in
 * `unreachableSources` and the other files carry on.
 *
 * From Visma the customer invoice copy is the only source (vismaSource):
 * Visma's own PDF of each invoice the migration imported from that account,
 * stored the same way. Visma names an invoice's booking voucher by number
 * alone, without a year or a date, and the migration already weighed that
 * number against the amount when it linked the invoice: the copy goes on the
 * verifikat of that link, or on the invoice only.
 *
 * Bokio's own PDF of each invoice and credit note the migration imported is
 * the second Bokio source, beside the uploads (bokioSource), placed as from
 * Visma: on the verifikat the migration linked, or on the invoice only. Its
 * uploads are only the files behind each verifikat, so without it an old
 * invoice the customer never uploaded a file for had no copy at all. A
 * refusal of the invoice registers is reported, and the uploads carry on.
 * Bokio renders an invoice only while it is in published status, so a
 * credited invoice's copy is refused (400 operation-not-allowed), and no
 * other endpoint of its company API serves it: that answer is kept like
 * Fortnox's (customer-invoice-copy-refusals.ts) and the invoice is named as
 * one to keep from Bokio.
 *
 * Resumable: one call works through the provider's attachment list (sorted
 * by provider id so the order is stable between calls) until `timeBudgetMs`
 * is spent, then returns `partial: true` with `nextCursor` = the id of the
 * last attachment it handled. The caller loops, passing the cursor back,
 * until `partial` is false. The cursor is an id, not an index, so a file the
 * provider adds or removes mid-sweep shifts nothing: the next slice simply
 * continues after the last handled id in sorted order. A 113-file Fortnox
 * import used to run every file inline inside one request and hit the
 * hosted 300 s function limit after ~17 files (2026-08-21); the UI then
 * showed a generic failure even though the files it did reach were linked.
 *
 * No AI extraction: every file here is linked to a posted verifikat on
 * arrival, so the booking is already known. The upload opts out
 * (`extractionOwner: 'none'`); it was the per-file model pass that made the
 * sweep blow its budget in the first place.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { resolveConsent, type ResolvedConsent } from '@/lib/providers/resolve-consent'
import { BokioApiError, BokioClient } from '@/lib/providers/bokio/client'
import {
  fetchBokioUploads,
  fetchBokioVoucherIndex,
  downloadBokioUpload,
  downloadBokioSalesDocumentPdf,
  type BokioUpload,
} from '@/lib/providers/bokio/attachments'
import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import {
  FortnoxApiError,
  FortnoxClient,
  fortnoxApiErrorCode,
  fortnoxErrorMessage,
  isFortnoxPermissionError,
} from '@/lib/providers/fortnox/client'
import {
  downloadFortnoxArchiveFile,
  fetchFortnoxFileConnections,
  fetchFortnoxFinancialYears,
  fetchFortnoxInvoiceBookingVoucher,
  fetchFortnoxInvoicePreview,
  fetchFortnoxSupplierInvoiceBookings,
  fetchFortnoxSupplierInvoiceBookingVoucher,
  fetchFortnoxSupplierInvoiceFileConnections,
  type FortnoxBookingVoucher,
  type FortnoxFileConnection,
  type FortnoxFinancialYear,
} from '@/lib/providers/fortnox/attachments'
import { VismaApiError, VismaClient } from '@/lib/providers/visma/client'
import { fetchVismaInvoicePdf } from '@/lib/providers/visma/attachments'
import { providerRefusalReason, type ProviderRefusalReason } from '@/lib/providers/with-provider-call'
import {
  uploadDocument,
  computeSHA256,
  deleteDocument,
  detectFileMagic,
  isArchivedForOwnJournalEntry,
  resolveStoredMimeType,
  validateDocumentMagicBytes,
  ALLOWED_DOCUMENT_TYPES,
} from '@/lib/core/documents/document-service'
import { receivedFileType } from '@/lib/core/documents/file-type'
import { declaredDocumentType, extensionForType, typeFromFileName } from '@/lib/documents/upload-types'
import {
  buildCopyIndexes,
  buildVoucherIndex,
  fetchFiscalPeriods,
  fetchSourceRefVouchers,
  isLiveCopy,
  resolveLiveDatedRef,
  type UnresolvedRefReason,
  type VoucherRow,
} from '@/lib/documents/voucher-ref-resolver'
import {
  fetchInvoicesWithImportedCopy,
  recordImportedInvoiceDelivery,
} from '@/lib/invoices/invoice-deliveries'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { dbError } from '@/lib/errors/db-error'
import { isPeriodLockRefusal } from '@/lib/errors/get-structured-error'
import { isOutage } from '@/lib/errors/outage'
import {
  checkExecutionBudget,
  currentExecutionBudget,
  ExecutionBudgetExceeded,
  withExecutionDeadline,
} from '@/lib/http/execution-budget'
import { isLockNotAvailable, retryWhileLocked } from '@/lib/supabase/retry-while-locked'
import { supportsUnderlagImport } from '@/lib/providers/underlag-import'
import { unresolvedUnderlagLabel, type UnmatchedReason } from '@/lib/providers/underlag-unmatched'
import { isPeriodLocked } from '@/lib/documents/underlag-import'
import { createLogger } from '@/lib/logger'
import { linkBasisColumns } from '@/lib/links/stamp'
import { recordDocumentArrival } from '@/lib/intake/arrivals'
import { refusedByCompanyContext } from '@/lib/company/company-context-refusal'
import {
  continuationCursor,
  keptFailedSamples,
  refusedCopyAnswers,
  type DocumentImportRunSummary,
  type FailedUnderlagSample,
  type RefusedCopyAnswer,
} from './document-import-run'
import {
  COPY_REFUSAL_RETRY_AFTER_MS,
  keepCopyRefusals,
  permanentCopyRefusal,
  readCopyRefusals,
  type CopyRefusal,
} from './customer-invoice-copy-refusals'

const log = createLogger('extensions/arcim-migration/import-documents')

/**
 * Fortnox refused the voucher files. Thrown for any refusal
 * (isFortnoxPermissionError): a token without the archive/connectfile scopes,
 * but also a company without the licence or a Fortnox user without the right,
 * which a reconnect does not change. `refusal` keeps what Fortnox answered,
 * for the log line of whoever catches it: without it nothing recorded which
 * of the three it was.
 */
export class FortnoxDocumentScopesRequiredError extends Error {
  readonly code = 'PROVIDER_DOCUMENT_SCOPES_REQUIRED'
  readonly refusal: FortnoxDocumentRefusal | undefined

  constructor(cause?: unknown) {
    super('Fortnox consent lacks archive/connectfile scope: reconnect required', { cause })
    this.name = 'FortnoxDocumentScopesRequiredError'
    this.refusal =
      cause instanceof FortnoxApiError
        ? {
            providerStatus: cause.statusCode,
            providerCode: fortnoxApiErrorCode(cause) ?? null,
            providerMessage: fortnoxErrorMessage(cause),
            reason: providerRefusalReason(cause),
          }
        : undefined
  }
}

/** Fortnox's answer behind a FortnoxDocumentScopesRequiredError, as the log keeps it. */
export interface FortnoxDocumentRefusal {
  providerStatus: number
  providerCode: string | null
  providerMessage: string | null
  /** 'license' when Fortnox names a missing licence, else 'permission'. */
  reason: ProviderRefusalReason
}

/**
 * The provider refused the connection, not one file: a Fortnox token a fresh
 * refresh could not revive (a 401 again, or the grant is gone), or a Bokio
 * integration token it no longer accepts. Every file left would be refused
 * the same way, so the sweep stops at the first one and asks for a reconnect.
 * A run used to try (and log) each remaining file in turn (B11).
 */
export class ProviderConnectionRefusedError extends Error {
  constructor(
    readonly provider: string,
    /** PROVIDER_AUTH_EXPIRED: the token is dead. PROVIDER_RESOURCE_FORBIDDEN: it lacks the right. */
    readonly code: 'PROVIDER_AUTH_EXPIRED' | 'PROVIDER_RESOURCE_FORBIDDEN',
    readonly providerStatus: number,
  ) {
    super(`${provider} refused the connection (${providerStatus}): reconnect required`)
    this.name = 'ProviderConnectionRefusedError'
  }
}

/** The provider answered a file's download with no content at all. */
class ProviderFileEmptyError extends Error {
  constructor() {
    super('PROVIDER_FILE_EMPTY')
    this.name = 'ProviderFileEmptyError'
  }
}

export interface ImportDocumentsOptions {
  supabase: SupabaseClient
  companyId: string
  userId: string
  consentId: string
  /** Resolve + report what would be attached without downloading or writing. */
  dryRun?: boolean
  /** Resume after this provider attachment id (sorted order); omit to start from the top. */
  cursor?: string | null
  /**
   * The unfinished run the server keeps for this company. A continuation
   * starts no earlier than the point that run reached (continuationCursor),
   * so a slice the tab retries after losing its answer is not run twice.
   */
  savedRun?: Pick<DocumentImportRunSummary, 'provider' | 'complete' | 'nextCursor'> | null
  /**
   * Called with the provider before anything is read from it: the listing
   * alone can take minutes.
   */
  onStart?: (provider: string) => Promise<void>
  /**
   * Wall-clock budget for the attachment sweep of this call, counted after
   * the listing. Once spent, the sweep stops after the attachment in flight
   * and reports `nextCursor`. The budget sets how often the UI's "x of y"
   * moves, so it stays short; listing + one slice sits far under the hosted
   * 300 s function limit.
   */
  timeBudgetMs?: number
  /**
   * Also stop the sweep at this moment (on `now`'s clock), whichever comes
   * first. The server's continuation (document-import-continuation.ts) sweeps
   * until its function's deadline instead of 30 s: a large Fortnox listing
   * alone takes about two minutes, paid again by every slice (crm#1581). The
   * listing's supplier-invoice index gets half the time left to it at most
   * (SUPPLIER_INVOICE_INDEX_MAX_MS).
   */
  onProgress?: (result:ImportDocumentsResult)=>void
  review?: {offset:number;limit:number;query?:string}
  sweepDeadline?: number
  /** A server continuation re-checks the run and connection between files. */
  shouldContinue?: () => Promise<boolean>
  /**
   * The server's last try in a row at the file this slice begins with
   * (DOCUMENT_IMPORT_SERVER_MAX_FAILURES, over an hour of tries). When that
   * file gets no answer again it is counted failed and passed, so that one that
   * never gets an answer cannot hold the files after it for good. Only when
   * something shows that it is this file and no outage: the provider answers
   * for another one, or a later file gets through in the slice. Otherwise the
   * slice fails and the run stays unfinished.
   */
  lastTry?: boolean
  /** Clock, injectable for tests. */
  now?: () => number
}

export const DEFAULT_IMPORT_DOCUMENTS_TIME_BUDGET_MS = 30_000

/**
 * The longest a call reads Fortnox's supplier-invoice list as its index of
 * booking vouchers; with a sweep deadline, also no more than half the time
 * left to it. Every slice reads the list again. Without it each invoice is
 * asked on its own detail form, as when the list times out (crm#1642), so its
 * files still link. One company's list outlasted the server's whole slice on
 * most tries (2026-11-22), so the slice ended in its listing.
 */
const SUPPLIER_INVOICE_INDEX_MAX_MS = 60_000

export interface ImportDocumentsResult {
  unmatchedReview?: ProviderDocumentMatchReview
  provider: string
  /** Provider attachments linked to a voucher that were considered. */
  scanned: number
  /**
   * Files newly archived: receipts linked to their verifikat, and customer
   * invoice copies on their invoice (customerInvoicePdfs tells how many of
   * those also reached the verifikat).
   */
  linked: number
  /**
   * Receipts already archived for this verifikat (sha256 + journal entry
   * match: re-run skip), or whose verifikat already carries underlag from
   * another path (left untouched).
   */
  skipped: number
  /** Attachments whose provider voucher resolved to no Accounted verifikat. */
  unmatched: number
  /** Receipts that failed to download/validate/store (counted, not thrown). */
  failed: number
  /**
   * Among `failed`: uploads Bokio lists on a verifikat but has no content for.
   * Bokio has such an upload on verifikat it books itself from the
   * skattekonto, and answers its download with an empty file every time: a new
   * run does not bring it. Only from Bokio, where that is known.
   */
  empty: number
  /**
   * Receipts whose verifikat sits in a closed (klarmarkerat) or locked fiscal
   * year. enforce_period_lock_documents refuses those links, so they are
   * neither downloaded nor written, and never counted as failed: retrying
   * cannot help until the year is reopened.
   */
  locked: number
  /** The fiscal years behind `locked` ("2024", "2022/2023"), oldest first. */
  lockedPeriods: string[]
  dryRun: boolean
  /** The first unmatched files, read back by unmatchedUnderlagFiles (lib/providers/underlag-unmatched.ts). */
  unmatchedSamples: { uploadId: string; voucher: string; date: string; reason: UnmatchedReason; fileName?: string }[]
  /**
   * The files behind `failed`, as keptFailedSamples caps them, so the page
   * can say which verifikat or invoice is still missing its file. A count
   * alone left a byrå unable to find the few among thousands of verifikat
   * without underlag, and so unable to tell that the move was complete.
   */
  failedSamples: FailedUnderlagSample[]
  /** Provider attachments linked to a voucher in total (all calls). */
  total: number
  /** True when the time budget ran out before the end of the list. */
  partial: boolean
  /** Last handled attachment id; pass back as `cursor` to continue. Null when complete. */
  nextCursor: string | null
  /**
   * The slice stopped at a write the database refused the session in this
   * company (refusedByCompanyContext), typically because the active company
   * was switched in another tab. The refused file is neither scanned nor
   * failed, and `nextCursor` stays before it. Absent otherwise.
   */
  companyContextRefused?: boolean
  /**
   * The customer invoice copies among the counts above (Fortnox), so the UI
   * can say where they went. Absent from providers without the source.
   */
  customerInvoicePdfs?: CustomerInvoiceCopyCounts
  /**
   * Attachment sources the provider refused in this call, with the scope the
   * refused call needs, so the UI can name it. Empty when every source answered.
   */
  unreachableSources: UnreachableAttachmentSource[]
}

/**
 * Customer invoice copies (Fortnox's, Visma's or Bokio's PDF of each imported invoice). Each one
 * is also in the general counts: linked and invoiceOnly in `linked`, skipped,
 * locked and failed in theirs.
 */
export interface CustomerInvoiceCopyCounts {
  /** Imported invoices considered. */
  scanned: number
  /** Archived on the invoice and on the verifikat that booked it. */
  linked: number
  /**
   * Archived on the invoice only: no verifikat could be singled out for
   * certain, or it already carries underlag from another path.
   */
  invoiceOnly: number
  /** The invoice already holds its imported copy (an earlier run). */
  skipped: number
  /** The verifikat sits in a closed or locked year: not fetched. */
  locked: number
  /** Could not be fetched or stored (counted, not thrown). */
  failed: number
  /**
   * Among `failed`: the provider (Fortnox, Bokio) answered that it will not
   * hand this invoice out (a client error on the one invoice), in this run
   * or in an earlier one that is still remembered
   * (customer-invoice-copy-refusals.ts). Asking again does not help, so
   * these are not asked on every run, and their failed samples say so.
   */
  refused: number
  /** What the provider answered about the refused ones. Absent when there were none. */
  refusedAnswers?: RefusedCopyAnswer[]
}

/** Fortnox scopes behind the document import (Fortnox's scope table). */
export type FortnoxDocumentScope = 'archive' | 'connectfile' | 'supplierinvoice' | 'invoice'

export interface UnreachableAttachmentSource {
  /**
   * supplier_invoice_files: files Fortnox keeps on supplier invoices (not on
   * the verifikat). customer_invoice_files: the customer invoices' own PDFs.
   * voucher_files: the files on the verifikat themselves; reported only when
   * the customer invoice copies came without them.
   */
  source: 'supplier_invoice_files' | 'customer_invoice_files' | 'voucher_files'
  /** The scope the refused call needs. */
  scope: FortnoxDocumentScope
  /**
   * license: the Fortnox company lacks the module. permission: the connection
   * lacks the right. error: Fortnox failed otherwise (a retry may help).
   */
  reason: ProviderRefusalReason | 'error'
  /** What Fortnox itself answered, when it said anything. */
  providerMessage: string | null
}

type AttachmentRef = { series: string; number: number; date: string; dateTo?: string }

interface ProviderAttachment {
  /** Unique per attachment: the sweep's sort key and resume cursor. */
  id: string
  /** The provider file to download; the id itself when absent. */
  fileId?: string
  /** A Fortnox supplier-invoice file, linked through the invoice's booking voucher. */
  supplierInvoiceNumber?: string
  fileName: string | null
  fileNameIsBaseName: boolean
  declaredContentType: string | null
  ref: AttachmentRef | null
  /** The ref needs one more provider read (resolveRef) before it is known. */
  refPending?: boolean
  /** A document an earlier run stored this very file as (Bokio uploads, Fortnox files). */
  recordedDocumentId?: string
  /** A migrated customer invoice whose own PDF the sweep archives (Fortnox, Visma, Bokio). */
  customerInvoice?: CustomerInvoiceCopy
}

/** A customer invoice the migration imported from Fortnox, Visma or Bokio. */
interface CustomerInvoiceCopy {
  invoiceId: string
  /** The printed invoice number. From Fortnox also the preview's key (DocumentNumber). */
  documentNumber: string
  /** The provider's own key for the invoice when it is not the printed number: Visma's or Bokio's invoice id. */
  providerInvoiceId?: string
  /** Bokio: a credit note, whose PDF its own register renders. */
  creditNote?: boolean
  /** The registration verifikat the migration linked, when it did. */
  journalEntryId: string | null
  /**
   * The verifikat the import tied to the invoice as its payment
   * (attach-migrated-customer-payments.ts), when it did.
   */
  paymentEntryId: string | null
  /** The invoice already holds its imported copy: skipped before any call. */
  archived: boolean
}

/** Why a customer invoice copy went on the invoice only (logged, not shown). */
type InvoiceOnlyReason =
  | 'no_voucher_ref'
  | UnresolvedRefReason
  /** The verifikat already carries underlag from another path (crm#200). */
  | 'other_underlag'
  /** The delivery holds the copy, but the verifikat link was refused. */
  | 'anchor_failed'

interface ProviderAttachmentListing {
  attachments: ProviderAttachment[]
  unreachable: UnreachableAttachmentSource[]
}

interface ProviderAttachmentSource {
  list(): Promise<ProviderAttachmentListing>
  download(attachment: ProviderAttachment): Promise<{ bytes: ArrayBuffer; contentType: string | null }>
  /** Resolve a `refPending` attachment; null when the provider names no verifikat. */
  resolveRef?(attachment: ProviderAttachment): Promise<AttachmentRef | null>
}

/** Visma refuses the register (403): the connection lacks the right, asking again does not help. */
function vismaRefusedRegister(error: unknown): boolean {
  return error instanceof VismaApiError && error.statusCode === 403
}

/**
 * Bokio refused an invoice's or credit note's PDF for lack of rights (403).
 * Not a BokioApiError, so the sweep does not take it for a refused
 * connection: the copies are an addition to the uploads, and a token without
 * the invoice scopes still brings every upload.
 */
class BokioInvoiceCopiesRefusedError extends Error {
  constructor() {
    super('BOKIO_INVOICE_COPIES_REFUSED')
    this.name = 'BokioInvoiceCopiesRefusedError'
  }
}

/** The provider refuses the customer invoice register, not one invoice. */
function customerInvoiceRegisterRefused(error: unknown): boolean {
  return isFortnoxPermissionError(error) || vismaRefusedRegister(error) || error instanceof BokioInvoiceCopiesRefusedError
}

function unreachableFrom(
  scope: FortnoxDocumentScope,
  error: unknown,
  source: UnreachableAttachmentSource['source'] = 'supplier_invoice_files',
): UnreachableAttachmentSource {
  return {
    source,
    scope,
    reason: isFortnoxPermissionError(error)
      ? providerRefusalReason(error)
      : vismaRefusedRegister(error) || error instanceof BokioInvoiceCopiesRefusedError
        ? 'permission'
        : 'error',
    providerMessage: fortnoxErrorMessage(error),
  }
}

/** Remove path/control characters while retaining a readable archive name. */
function sanitizeProviderFileName(fileName: string): string {
  return (
    fileName
      .trim()
      .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_')
      .replace(/_+/g, '_')
      .replace(/^[._ ]+|[. _]+$/g, '')
      .slice(0, 180) || 'file'
  )
}

/** "2024" for a calendar year, "2022/2023" for a broken or extended one. */
function fiscalYearLabel(period: { period_start: string; period_end: string }): string {
  const startYear = period.period_start.slice(0, 4)
  const endYear = period.period_end.slice(0, 4)
  return startYear === endYear ? startYear : `${startYear}/${endYear}`
}

/**
 * The type a file from the old system is archived under: what its content
 * shows, else what it is called, of the types the archive takes and only when
 * the content is of that type. Undefined for any other file, which the archive
 * then stores as the container it is, or without a type. Only one that the old
 * system calls a PDF or a picture and whose content shows nothing known keeps
 * what it is called: the archive refuses it, and a later run asks for it again.
 */
function archivedTypeFor(attachment: ProviderAttachment, contentType: string | null, bytes: ArrayBuffer): string | undefined {
  const holds = (type: string | null): type is string =>
    type !== null && ALLOWED_DOCUMENT_TYPES.includes(type) && validateDocumentMagicBytes(bytes, type) === null

  const label = attachment.declaredContentType ?? contentType
  const received = receivedFileType(bytes, declaredDocumentType({ name: attachment.fileName, type: label }))
  if (holds(received)) return received
  // An Office file is also called a ZIP archive, or another Office type than
  // it is: its name then says which one, and the container has to agree. Not
  // for CSV, which is text without a signature: nothing would confirm the name.
  const named = typeFromFileName(attachment.fileName)
  if (named !== 'text/csv' && holds(named)) return named
  // An error page can be answered in the place of a receipt. Stored, it would
  // stand on the verifikat for good and the receipt never be fetched.
  const called = receivedFileType(bytes, label)
  const isPdfOrPicture = called === 'application/pdf' || called.startsWith('image/')
  const showsNothing = resolveStoredMimeType(bytes, undefined) === null
  return isPdfOrPicture && showsNothing && ALLOWED_DOCUMENT_TYPES.includes(called) ? called : undefined
}

/** Keep a provider filename when available, otherwise synthesize one. */
function fileNameFor(
  attachment: ProviderAttachment,
  ref: NonNullable<ProviderAttachment['ref']>,
  contentType: string | null,
): string {
  const ext = (contentType && extensionForType(contentType)) || '.bin'
  const providerName = attachment.fileName?.trim()
  if (!providerName) return `${ref.series}${ref.number}${ext}`

  const sanitized = sanitizeProviderFileName(providerName)
  return !attachment.fileNameIsBaseName && /\.[A-Za-z0-9]+$/.test(sanitized)
    ? sanitized
    : `${sanitized}${ext}`
}

/**
 * The document each Bokio upload was archived as by an earlier run, by upload
 * id: what record_bokio_upload keeps, one document per upload for good.
 */
async function recordedBokioUploads(
  supabase: SupabaseClient,
  companyId: string,
  accountKey: string,
): Promise<Map<string, string>> {
  const records = await fetchAllRows<{ id: string; source_id: string; target_id: string }>(({ from, to }) =>
    supabase
      .from('migration_source_records')
      .select('id, source_id, target_id')
      .eq('company_id', companyId)
      .eq('provider', 'bokio')
      .eq('account_key', accountKey)
      .eq('resource', 'uploads')
      .order('id', { ascending: true })
      .range(from, to),
  )
  return new Map(records.map((record) => [record.source_id, record.target_id]))
}

/**
 * Bokio: the uploads behind each verifikat, and the customer invoices' and
 * credit notes' own PDFs (importedCustomerInvoiceCopies). No resolveRef: a
 * copy goes on the verifikat the migration linked the invoice to, or on the
 * invoice only. The copies' listing and the recorded uploads are database
 * reads; a failed one fails the call, which is retried as a whole.
 */
function bokioSource(
  client: BokioClient,
  resolved: ResolvedConsent,
  supabase: SupabaseClient,
  companyId: string,
  /** The migration's account key for this connection (migration_source_records.account_key). */
  accountKey: string,
): ProviderAttachmentSource {
  const { accessToken, providerCompanyId } = resolved
  if (!providerCompanyId) {
    throw new Error('Consent has no provider_company_id: cannot fetch Bokio uploads')
  }

  return {
    async list() {
      const [uploads, voucherIndex, customerInvoiceCopies, recordedUploads] = await Promise.all([
        fetchBokioUploads(client, accessToken, providerCompanyId),
        fetchBokioVoucherIndex(client, accessToken, providerCompanyId),
        importedCustomerInvoiceCopies(supabase, companyId, 'bokio', accountKey),
        recordedBokioUploads(supabase, companyId, accountKey),
      ])

      const attachments = uploads
        .filter((upload) => upload.journalEntryId != null)
        .map((upload: BokioUpload): ProviderAttachment => ({
          id: upload.id,
          // Bokio exposes a description rather than a real filename. Treat it
          // as the preferred basename so the adapter preserves current names.
          fileName: upload.description?.trim() || null,
          fileNameIsBaseName: true,
          declaredContentType: upload.contentType,
          ref: voucherIndex.get(upload.journalEntryId as string) ?? null,
          recordedDocumentId: recordedUploads.get(upload.id),
        }))
      return { attachments: [...attachments, ...customerInvoiceCopies], unreachable: [] }
    },
    async download(attachment) {
      const copy = attachment.customerInvoice
      if (!copy) {
        return downloadBokioUpload(client, accessToken, providerCompanyId, attachment.fileId ?? attachment.id)
      }
      if (!copy.providerInvoiceId) throw new Error('BOKIO_INVOICE_COPY_WITHOUT_ID')
      try {
        return await downloadBokioSalesDocumentPdf(
          client,
          accessToken,
          providerCompanyId,
          copy.providerInvoiceId,
          copy.creditNote === true,
        )
      } catch (error) {
        if (error instanceof BokioApiError && error.statusCode === 403) throw new BokioInvoiceCopiesRefusedError()
        throw error
      }
    },
  }
}

/**
 * A Fortnox voucher pinned to its financial year, as the resolver wants it:
 * the year's window, never a calendar guess. An unknown year id is no ref.
 */
function fortnoxRef(
  voucher: { series: string; number: number; financialYearId: number },
  financialYearById: Map<number, FortnoxFinancialYear>,
): AttachmentRef | null {
  const financialYear = financialYearById.get(voucher.financialYearId)
  return financialYear
    ? {
        series: voucher.series,
        number: voucher.number,
        date: financialYear.fromDate,
        dateTo: financialYear.toDate,
      }
    : null
}

/** Same voucher, same file: the key both Fortnox registers are deduplicated on. */
function fortnoxFileVoucherKey(fileId: string, voucher: FortnoxBookingVoucher): string {
  return `${fileId}|${voucher.financialYearId}|${voucher.series.trim().toUpperCase()}|${voucher.number}`
}

/**
 * Keeps a supplier-invoice attachment's id apart from the bare file id of a
 * voucher attachment, and in practice sorts it after Fortnox's file ids
 * (UUIDs), so voucher files run first. Nothing relies on that order.
 */
const SUPPLIER_INVOICE_ATTACHMENT_PREFIX = 'si:'

/** A customer invoice copy's id: apart from file ids and supplier-invoice files. */
const CUSTOMER_INVOICE_ATTACHMENT_PREFIX = 'ci:'

/**
 * Invoice statuses that were never issued: a draft (Fortnox neither sent nor
 * booked it) and a cancelled one. There is no issued invoice to keep a copy
 * of, and a copy would put a 'sent' delivery on an invoice nobody received.
 */
const NEVER_ISSUED_INVOICE_STATUSES = new Set(['draft', 'cancelled'])

/** PostgREST puts `.in()` lists in the URL, so invoice ids are read in chunks. */
const INVOICE_ID_CHUNK = 200

/** The reference an imported copy's delivery carries: unique per invoice. */
function importedCopyReference(copy: CustomerInvoiceCopy): string {
  return `invoice:${copy.documentNumber}:${copy.invoiceId}`
}

/**
 * The key a provider's refusal of a copy is kept under: the key the copy is
 * fetched by. That is the provider's own id where it has one (Bokio: an
 * invoice and a credit note may share a printed number), else the document
 * number (Fortnox's DocumentNumber).
 */
function copyRefusalKey(copy: CustomerInvoiceCopy): string {
  return copy.providerInvoiceId ?? copy.documentNumber
}

/**
 * One attachment per customer invoice this connection's migration imported:
 * the invoice's own PDF. Read from the migration's source records, so a
 * native invoice, or one from another connection, is never touched. Read from
 * the database alone; the invoices that already hold their imported copy are
 * marked so the sweep skips them without a provider call.
 *
 * Fortnox keys an invoice by its DocumentNumber, the printed number. Visma
 * and Bokio key it by their own invoice id: the printed number is read from
 * the invoice, and the id is kept as the key the PDF is fetched by. Bokio
 * renders a credit note from a register of its own, so its copy says which.
 */
async function importedCustomerInvoiceCopies(
  supabase: SupabaseClient,
  companyId: string,
  provider: 'fortnox' | 'visma' | 'bokio',
  accountKey: string,
): Promise<ProviderAttachment[]> {
  const sourceRecords = await fetchAllRows<{ id: string; source_id: string; target_id: string }>(
    ({ from, to }) =>
      supabase
        .from('migration_source_records')
        .select('id, source_id, target_id')
        .eq('company_id', companyId)
        .eq('provider', provider)
        .eq('account_key', accountKey)
        .eq('resource', 'salesInvoices')
        .order('id', { ascending: true })
        .range(from, to),
  )
  if (sourceRecords.length === 0) return []

  const sourceIdByInvoice = new Map(sourceRecords.map((record) => [record.target_id, String(record.source_id).trim()]))
  const invoiceIds = [...sourceIdByInvoice.keys()]
  type ImportedInvoice = {
    id: string
    status: string | null
    journal_entry_id: string | null
    invoice_number: string | null
    total: number | null
    credited_invoice_id: string | null
  }
  const invoices: ImportedInvoice[] = []
  for (let index = 0; index < invoiceIds.length; index += INVOICE_ID_CHUNK) {
    const chunk = invoiceIds.slice(index, index + INVOICE_ID_CHUNK)
    invoices.push(
      ...(await fetchAllRows<ImportedInvoice>(({ from, to }) =>
        supabase
          .from('invoices')
          .select('id, status, journal_entry_id, invoice_number, total, credited_invoice_id')
          .eq('company_id', companyId)
          .in('id', chunk)
          .order('id', { ascending: true })
          .range(from, to),
      )),
    )
  }
  const archived = await fetchInvoicesWithImportedCopy(companyId)
  const paymentEntryByInvoice = new Map(
    (
      await fetchAllRows<{ id: string; invoice_id: string; journal_entry_id: string }>(({ from, to }) =>
        supabase
          .from('invoice_payments')
          .select('id, invoice_id, journal_entry_id')
          .eq('company_id', companyId)
          .eq('source', 'import')
          .not('journal_entry_id', 'is', null)
          .order('id', { ascending: true })
          .range(from, to),
      )
    ).map((row) => [row.invoice_id, row.journal_entry_id]),
  )

  const attachments: ProviderAttachment[] = []
  for (const invoice of invoices) {
    if (invoice.status && NEVER_ISSUED_INVOICE_STATUSES.has(invoice.status)) continue
    const sourceId = sourceIdByInvoice.get(invoice.id) ?? ''
    const documentNumber = provider === 'fortnox' ? sourceId : String(invoice.invoice_number ?? '').trim()
    if (provider === 'fortnox' ? !/^\d+$/.test(documentNumber) : !documentNumber || !sourceId) continue
    attachments.push({
      // Bokio's id, not the printed number: its credit notes may number
      // apart from its invoices, and the id is the sweep's cursor.
      id: `${CUSTOMER_INVOICE_ATTACHMENT_PREFIX}${provider === 'bokio' ? sourceId : documentNumber}`,
      fileName: `Faktura ${documentNumber}.pdf`,
      fileNameIsBaseName: false,
      declaredContentType: 'application/pdf',
      ref: null,
      customerInvoice: {
        invoiceId: invoice.id,
        documentNumber,
        ...(provider === 'fortnox' ? {} : { providerInvoiceId: sourceId }),
        ...(provider === 'bokio' ? { creditNote: isCreditNoteDocument(invoice) } : {}),
        journalEntryId: invoice.journal_entry_id,
        paymentEntryId: paymentEntryByInvoice.get(invoice.id) ?? null,
        archived: archived.has(invoice.id),
      },
    })
  }
  return attachments
}

/**
 * Visma: the customer invoices' own PDFs and nothing else. No resolveRef:
 * the copy goes on the verifikat the migration linked the invoice to, or on
 * the invoice only (the header above). A failed listing is a database read
 * and fails the call, which is retried as a whole.
 */
function vismaSource(
  client: VismaClient,
  accessToken: () => string,
  supabase: SupabaseClient,
  companyId: string,
  /** The migration's account key for this connection (migration_source_records.account_key). */
  accountKey: string,
): ProviderAttachmentSource {
  return {
    async list() {
      return {
        attachments: await importedCustomerInvoiceCopies(supabase, companyId, 'visma', accountKey),
        unreachable: [],
      }
    },
    async download(attachment) {
      const invoiceId = attachment.customerInvoice?.providerInvoiceId
      if (!invoiceId) throw new Error('VISMA_ATTACHMENT_NOT_A_CUSTOMER_INVOICE')
      return fetchVismaInvoicePdf(client, accessToken(), invoiceId)
    },
  }
}

/**
 * A document each Fortnox file was stored as by an earlier run, by attachment
 * id: every file the sweep stores is given an arrival that names both
 * (recordDocumentArrival). A file on several verifikat has one document on
 * each, and any of them does here: the sweep looks for its content on the
 * verifikat at hand (recordedOn). A file stored before arrivals were recorded
 * is not named, and is told by its content after a download. Read along
 * arrivals_company_source_ref_key.
 */
async function recordedFortnoxFiles(supabase: SupabaseClient, companyId: string): Promise<Map<string, string>> {
  const arrivals = await readInKeyOrder<{ source_ref: string; attachment_id: string | null }>('source_ref', (after) => {
    const query = supabase
      .from('arrivals')
      .select('source_ref, attachment_id:source_meta->>provider_attachment_id')
      .eq('company_id', companyId)
      .eq('source', 'migration')
    return after === null ? query : query.gt('source_ref', after)
  })
  return new Map(
    arrivals.flatMap(({ source_ref, attachment_id }): [string, string][] =>
      attachment_id ? [[attachment_id, source_ref]] : [],
    ),
  )
}

function fortnoxSource(
  client: FortnoxClient,
  accessToken: () => string,
  supabase: SupabaseClient,
  companyId: string,
  /** The migration's account key for this connection (migration_source_records.account_key). */
  accountKey: string,
  /** How long the supplier-invoice index may be read from now (SUPPLIER_INVOICE_INDEX_MAX_MS). */
  indexBudgetMs: () => number,
): ProviderAttachmentSource {
  // Read by resolveRef on later attachments of the same call.
  let financialYearById = new Map<number, FortnoxFinancialYear>()
  /** Fortnox's kontantmetod years: a supplier invoice's payment there booked it. */
  let cashYearIds = new Set<number>()

  /**
   * The register's list form, read as an index of booking vouchers, or null
   * when Fortnox did not answer it. The index only saves calls: an invoice it
   * does not name is asked on its own detail form (resolveRef), which names
   * the booking voucher by definition. So a list that failed for a reason a
   * retry may cure (a timeout, a 5xx) turns every file's booking into that
   * question instead of dropping the files. It used to drop them: a large
   * register's list timed out on 3 of 65 slices over three runs, and each
   * such slice ended its run with its supplier-invoice files unreached
   * (crm#1642). A refusal still propagates: the detail form would be refused
   * the same way, and the caller names the scope. So does the end of the
   * slice's own time; a list that outlasts its share (indexBudgetMs) is
   * given up on like one that timed out.
   */
  const supplierInvoiceBookingIndex = async () => {
    const shareEnd = Date.now() + indexBudgetMs()
    const sliceEnd = currentExecutionBudget()?.deadline ?? Infinity
    try {
      return await withExecutionDeadline(shareEnd, 'fortnox-supplier-invoice-index', () =>
        fetchFortnoxSupplierInvoiceBookings(client, accessToken()),
      )
    } catch (error) {
      if (isFortnoxPermissionError(error)) throw error
      // Cut where the slice itself ends: the slice's time, not the list's share.
      if (error instanceof ExecutionBudgetExceeded && sliceEnd <= shareEnd) throw error
      checkExecutionBudget()
      log.warn('fortnox supplier-invoice list not read: each file asks its invoice instead', {
        providerStatus: error instanceof FortnoxApiError ? error.statusCode : undefined,
        providerMessage: fortnoxErrorMessage(error),
        reason: error instanceof Error ? error.name : 'unknown',
      })
      return null
    }
  }

  /**
   * Files on supplier invoices, linked through each invoice's booking
   * voucher. Additive to the voucher files: any refusal or failure here is
   * reported and the voucher files carry on, because this source must never
   * take away what the voucher sweep already delivers. The end of the
   * slice's time is neither: it ends the slice, as in the voucher listing.
   * Reported as an unreachable source, it let the sweep start past the hard
   * stop, which cut the first file and counted it failed (2026-11-22).
   */
  const supplierInvoiceAttachments = async (
    voucherFileKeys: Set<string>,
  ): Promise<ProviderAttachmentListing> => {
    let scope: FortnoxDocumentScope = 'connectfile'
    try {
      const connections = await fetchFortnoxSupplierInvoiceFileConnections(client, accessToken())
      if (connections.length === 0) return { attachments: [], unreachable: [] }

      scope = 'supplierinvoice'
      const bookings = await supplierInvoiceBookingIndex()

      const attachments: ProviderAttachment[] = []
      for (const connection of connections) {
        const booking = bookings?.get(connection.givenNumber) ?? { state: 'unknown' as const }
        // A file on an unbooked or cancelled invoice has no verifikat to sit
        // on, so it is not an attachment "linked to a voucher" (the listing's
        // definition, as Bokio uploads without a journal entry).
        if (booking.state === 'unbooked') continue
        if (
          booking.state === 'booked' &&
          voucherFileKeys.has(fortnoxFileVoucherKey(connection.fileId, booking.voucher))
        ) {
          continue
        }
        attachments.push({
          id: `${SUPPLIER_INVOICE_ATTACHMENT_PREFIX}${connection.givenNumber}:${connection.fileId}`,
          fileId: connection.fileId,
          supplierInvoiceNumber: connection.givenNumber,
          fileName: connection.name,
          fileNameIsBaseName: false,
          declaredContentType: null,
          ref: booking.state === 'booked' ? fortnoxRef(booking.voucher, financialYearById) : null,
          refPending: booking.state === 'unknown',
        })
      }
      return { attachments, unreachable: [] }
    } catch (error) {
      if (error instanceof ExecutionBudgetExceeded) throw error
      log.error('fortnox supplier-invoice files not listed', error as Error, {
        scope,
        providerStatus: error instanceof FortnoxApiError ? error.statusCode : undefined,
        providerMessage: fortnoxErrorMessage(error),
      })
      return { attachments: [], unreachable: [unreachableFrom(scope, error)] }
    }
  }

  /**
   * The customer invoices this Fortnox account's migration imported
   * (importedCustomerInvoiceCopies). Additive like the supplier-invoice
   * files: a failure is reported and the other files carry on.
   */
  const customerInvoiceAttachments = async (): Promise<ProviderAttachmentListing> => {
    try {
      const attachments = await importedCustomerInvoiceCopies(supabase, companyId, 'fortnox', accountKey)
      return { attachments, unreachable: [] }
    } catch (error) {
      if (error instanceof ExecutionBudgetExceeded) throw error
      log.error('fortnox customer invoices not listed', error as Error, {
        providerStatus: error instanceof FortnoxApiError ? error.statusCode : undefined,
        providerMessage: fortnoxErrorMessage(error),
      })
      return { attachments: [], unreachable: [unreachableFrom('invoice', error, 'customer_invoice_files')] }
    }
  }

  return {
    async list() {
      let voucherAttachments: ProviderAttachment[]
      const voucherFileKeys = new Set<string>()
      // Fortnox's refusal of the voucher files (Koppla fil), kept for the
      // customer invoice copies below instead of thrown at once.
      let voucherFilesRefusal: unknown = undefined
      try {
        const financialYears = await fetchFortnoxFinancialYears(client, accessToken())
        financialYearById = new Map(financialYears.map((year) => [year.id, year]))
        cashYearIds = new Set(financialYears.filter((year) => year.accountingMethod === 'CASH').map((year) => year.id))
        let connections: FortnoxFileConnection[] = []
        try {
          connections = await fetchFortnoxFileConnections(
            client,
            accessToken(),
            financialYears.map((year) => year.id),
          )
        } catch (error) {
          if (!isFortnoxPermissionError(error)) throw error
          voucherFilesRefusal = error
        }

        voucherAttachments = connections.map((connection): ProviderAttachment => {
          voucherFileKeys.add(fortnoxFileVoucherKey(connection.fileId, connection))
          return {
            id: connection.fileId,
            fileName: connection.name,
            fileNameIsBaseName: false,
            declaredContentType: null,
            ref: fortnoxRef(connection, financialYearById),
          }
        })
      } catch (error) {
        if (isFortnoxPermissionError(error)) {
          throw new FortnoxDocumentScopesRequiredError(error)
        }
        throw error
      }

      if (voucherFilesRefusal !== undefined) {
        // The customer invoice copies need only the invoice scope every
        // connection has, so a connection without Arkiv and Koppla fil (every
        // ordinary connect: those two are asked for only by the underlag
        // reconnect) still brings them, and the refusal is reported for the
        // files it holds back. The supplier-invoice files are not asked:
        // their register is Koppla fil too and would be refused the same way.
        // With no copy to bring, the reconnect is the only way on, as before.
        const customerInvoiceCopies = await customerInvoiceAttachments()
        if (customerInvoiceCopies.attachments.length === 0) {
          throw new FortnoxDocumentScopesRequiredError(voucherFilesRefusal)
        }
        log.warn('fortnox refused the voucher files: the customer invoice copies come without them', {
          providerStatus: voucherFilesRefusal instanceof FortnoxApiError ? voucherFilesRefusal.statusCode : undefined,
          providerCode: fortnoxApiErrorCode(voucherFilesRefusal) ?? null,
          providerMessage: fortnoxErrorMessage(voucherFilesRefusal),
        })
        return {
          attachments: customerInvoiceCopies.attachments,
          unreachable: [
            unreachableFrom('connectfile', voucherFilesRefusal, 'voucher_files'),
            ...customerInvoiceCopies.unreachable,
          ],
        }
      }

      const [supplierInvoiceFiles, customerInvoiceCopies, recordedFiles] = await Promise.all([
        supplierInvoiceAttachments(voucherFileKeys),
        customerInvoiceAttachments(),
        recordedFortnoxFiles(supabase, companyId),
      ])
      const files = [...voucherAttachments, ...supplierInvoiceFiles.attachments]
      return {
        attachments: [
          ...files.map((file) => ({ ...file, recordedDocumentId: recordedFiles.get(file.id) })),
          ...customerInvoiceCopies.attachments,
        ],
        unreachable: [...supplierInvoiceFiles.unreachable, ...customerInvoiceCopies.unreachable],
      }
    },
    download(attachment) {
      if (attachment.customerInvoice) {
        return fetchFortnoxInvoicePreview(client, accessToken(), attachment.customerInvoice.documentNumber)
      }
      return downloadFortnoxArchiveFile(client, accessToken(), attachment.fileId ?? attachment.id)
    },
    async resolveRef(attachment) {
      if (attachment.customerInvoice) {
        // The verifikat Fortnox says booked the invoice: series, number and
        // financial year, never the invoice number read as a voucher number.
        const voucher = await fetchFortnoxInvoiceBookingVoucher(
          client,
          accessToken(),
          attachment.customerInvoice.documentNumber,
        )
        return voucher ? fortnoxRef(voucher, financialYearById) : null
      }
      if (!attachment.supplierInvoiceNumber) return null
      const voucher = await fetchFortnoxSupplierInvoiceBookingVoucher(
        client,
        accessToken(),
        attachment.supplierInvoiceNumber,
        cashYearIds,
      )
      return voucher ? fortnoxRef(voucher, financialYearById) : null
    },
  }
}

/** One page of a read in key order: what one PostgREST response carries. */
const KEY_ORDER_PAGE = 1000

/** The part of a query builder readInKeyOrder ends a page with. */
interface OrderedPages {
  order(column: string, options: { ascending: boolean }): {
    limit(count: number): PromiseLike<{ data: unknown; error: { message: string; code?: string } | null }>
  }
}

/**
 * Every row `rowsAfter` selects, in the order of `key`, a unique column the
 * selection's index ends on. Keyset pages: each page is the next thousand keys
 * after the last one read, a range of that index. The offset pages this
 * replaced for the existing attachments made every page fetch and sort all of
 * the company's rows again (27 pages of 26 000 rows in 7 300 heap blocks for
 * the largest archive), and a page that met a cold cache passed the 8 s
 * statement timeout at the start of every slice.
 */
async function readInKeyOrder<Row>(
  key: keyof Row & string,
  rowsAfter: (after: string | null) => OrderedPages,
): Promise<Row[]> {
  const rows: Row[] = []
  let after: string | null = null
  while (true) {
    const { data, error } = await rowsAfter(after).order(key, { ascending: true }).limit(KEY_ORDER_PAGE)
    // dbError keeps the SQLSTATE, as fetchAllRows does: a statement timeout
    // stays a 57014 for the continuation's retry.
    if (error) throw dbError(error, null)
    const page = (data ?? []) as Row[]
    rows.push(...page)
    if (page.length < KEY_ORDER_PAGE) return rows
    const last = page[page.length - 1][key] as string
    // A full page that does not move past the last key would ask for the same
    // page for ever.
    if (!last || last === after) throw new Error(`read by ${key}: a full page gave no id to continue after`)
    after = last
  }
}

interface ExistingAttachmentRow {
  id: string
  sha256_hash: string
  journal_entry_id: string | null
  upload_source: string | null
}

/**
 * Every document_attachments row of the company, for the dedup sets each slice
 * builds, along document_attachments_company_id_id_key.
 */
function fetchExistingAttachments(supabase: SupabaseClient, companyId: string): Promise<ExistingAttachmentRow[]> {
  return readInKeyOrder<ExistingAttachmentRow>('id', (after) => {
    const query = supabase
      .from('document_attachments')
      .select('id, sha256_hash, journal_entry_id, upload_source')
      .eq('company_id', companyId)
    return after === null ? query : query.gt('id', after)
  })
}

export async function importProviderDocuments(
  opts: ImportDocumentsOptions,
): Promise<ImportDocumentsResult> {
  const {
    supabase,
    companyId,
    userId,
    consentId,
    dryRun = false,
    cursor = null,
    savedRun = null,
    onStart,
    timeBudgetMs = DEFAULT_IMPORT_DOCUMENTS_TIME_BUDGET_MS,
    sweepDeadline,
    shouldContinue,
    lastTry = false,
    now = Date.now,
  } = opts
  const startedAt = now()

  let resolved = await resolveConsent(companyId, consentId)
  const provider = resolved.consent.provider as string
  const startCursor = continuationCursor(savedRun, provider, cursor)

  const result: ImportDocumentsResult = {
    provider,
    scanned: 0,
    linked: 0,
    skipped: 0,
    unmatched: 0,
    failed: 0,
    empty: 0,
    locked: 0,
    lockedPeriods: [],
    dryRun,
    unmatchedSamples: [],
    failedSamples: [],
    total: 0,
    partial: false,
    nextCursor: null,
    unreachableSources: [],
  }
  const copyCounts: CustomerInvoiceCopyCounts = {
    scanned: 0,
    linked: 0,
    invoiceOnly: 0,
    skipped: 0,
    locked: 0,
    failed: 0,
    refused: 0,
  }
  if (provider === 'fortnox' || provider === 'visma' || provider === 'bokio') result.customerInvoicePdfs = copyCounts

  // Unsupported providers are a no-op rather than an error
  // so a mixed-provider caller can invoke this unconditionally. The migration
  // UI offers the import from the same definition.
  if (!supportsUnderlagImport(provider)) {
    log.info('document import skipped: provider not supported', { provider })
    return result
  }
  await onStart?.(provider)

  const bokioClient = provider === 'bokio' ? new BokioClient() : null
  // One Fortnox source per call: it keeps the financial years its listing read
  // for resolveRef, and reads the token on every request, so a refresh after
  // a 401 reaches it.
  // The account key the migration recorded its source records under: the
  // connection's organisation number, else the provider's company id (as the
  // migration job worker derives it).
  const migrationAccountKey =
    String(resolved.consent.org_number ?? '').replace(/[^a-z0-9]/gi, '') || resolved.providerCompanyId || ''
  const fortnox =
    provider === 'fortnox'
      ? fortnoxSource(
          new FortnoxClient(),
          () => resolved.accessToken,
          supabase,
          companyId,
          migrationAccountKey,
          () =>
            sweepDeadline === undefined
              ? SUPPLIER_INVOICE_INDEX_MAX_MS
              : Math.min(SUPPLIER_INVOICE_INDEX_MAX_MS, (sweepDeadline - now()) / 2),
        )
      : null
  // Like Fortnox's, Visma's source reads the token on every request.
  const visma =
    provider === 'visma'
      ? vismaSource(new VismaClient(), () => resolved.accessToken, supabase, companyId, migrationAccountKey)
      : null
  const source = (): ProviderAttachmentSource =>
    provider === 'bokio'
      ? bokioSource(bokioClient as BokioClient, resolved, supabase, companyId, migrationAccountKey)
      : provider === 'visma'
        ? (visma as ProviderAttachmentSource)
        : (fortnox as ProviderAttachmentSource)

  // The token a refresh after a Fortnox 401 handed out. A 401 on that very
  // token means the grant itself is gone, not that the token aged out.
  let tokenFromRefresh: string | null = null
  // Whatever stopped that refresh: a dead grant (PROVIDER_AUTH_EXPIRED), a
  // provider blink, a timeout. Every file left would meet the same dead token.
  let refreshFailure: unknown = undefined
  /**
   * Errors that end the sweep instead of counting one file as failed: a
   * refused connection, or a refresh that failed (the route answers it, and
   * the page retries a blink as a whole slice).
   */
  const stopsTheSweep = (error: unknown): boolean =>
    error instanceof ProviderConnectionRefusedError || (refreshFailure !== undefined && error === refreshFailure)
  const refusal = (error: unknown): ProviderConnectionRefusedError | null => {
    if (provider === 'fortnox' && error instanceof FortnoxApiError && error.statusCode === 401) {
      return new ProviderConnectionRefusedError(provider, 'PROVIDER_AUTH_EXPIRED', 401)
    }
    if (provider === 'visma' && error instanceof VismaApiError && error.statusCode === 401) {
      return new ProviderConnectionRefusedError(provider, 'PROVIDER_AUTH_EXPIRED', 401)
    }
    // Bokio tokens never expire and cannot be refreshed: a refusal is final.
    if (provider === 'bokio' && error instanceof BokioApiError && (error.statusCode === 401 || error.statusCode === 403)) {
      return new ProviderConnectionRefusedError(
        provider,
        error.statusCode === 401 ? 'PROVIDER_AUTH_EXPIRED' : 'PROVIDER_RESOURCE_FORBIDDEN',
        error.statusCode,
      )
    }
    return null
  }
  /**
   * Runs a provider call; after a Fortnox 401 it refreshes the token for real
   * and runs the call once more. The refresh used to re-read the consent, which
   * refreshes only once our clock says the token expired: Fortnox retires it a
   * moment earlier, so the re-read handed the same dead token back and every
   * file left in the slice failed (one 401 burst per hour of a long run, B11).
   * A 401 that a fresh token cannot outlive is a refused connection.
   */
  const withUnauthorizedRefresh = async <T,>(call: () => Promise<T>): Promise<T> => {
    try {
      return await call()
    } catch (error) {
      const refused = refusal(error)
      if (!refused) throw error
      if ((provider !== 'fortnox' && provider !== 'visma') || tokenFromRefresh === resolved.accessToken) throw refused
      try {
        resolved = await resolveConsent(companyId, consentId, { rejectedAccessToken: resolved.accessToken })
      } catch (refreshError) {
        refreshFailure = refreshError
        throw refreshError
      }
      tokenFromRefresh = resolved.accessToken
      try {
        return await call()
      } catch (retryError) {
        throw refusal(retryError) ?? retryError
      }
    }
  }

  // ── Bulk reads (one round of paged requests each, no per-item N+1) ──
  const [listing, periods, vouchers, existingAttachments] = await Promise.all([
    withUnauthorizedRefresh(() => source().list()),
    fetchFiscalPeriods(supabase, companyId),
    fetchSourceRefVouchers(supabase, companyId),
    fetchExistingAttachments(supabase, companyId),
  ])

  const retiredImports = await fetchAllRows<{id:string}>(({from,to})=>supabase.from('sie_imports').select('id').eq('company_id',companyId).in('status',['undone','replaced']).order('id').range(from,to))
  const retiredIds = new Set(retiredImports.map(row=>row.id))
  const currentVouchers = vouchers.filter(row=>!row.import_batch_id || !retiredIds.has(row.import_batch_id))

  // Stable order across calls: a provider may page its listing differently
  // from one call to the next, and the cursor is "continue after this id".
  const attachments = [...listing.attachments].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  )
  result.total = attachments.length
  result.unreachableSources = [...listing.unreachable]
  const firstAfterCursor = startCursor ? attachments.findIndex((a) => a.id > startCursor) : 0
  const startIndex = firstAfterCursor === -1 ? attachments.length : firstAfterCursor

  // Index Accounted verifikat by (period, series, number) for in-memory
  // resolution, the live copies apart from the reversed ones (isLiveCopy).
  const voucherCopies = buildCopyIndexes(currentVouchers)
  const entryDateById = new Map(vouchers.map((v) => [v.id, v.entry_date]))
  const periodIdByEntry = new Map(vouchers.map((v) => [v.id, v.fiscal_period_id]))
  const periodById = new Map(periods.map((p) => [p.id, p]))
  const lockedPeriodIds = new Set<string>()
  /**
   * Whether the verifikat's year is locked or closed at this moment. The years
   * above are read once, and a slice on the server runs for minutes: a year
   * closed in the middle of it refuses every file that is left, and those wait
   * for the year to be opened, unlike a file that could not be fetched. The
   * answer stays in periodById, so the files after this one are not downloaded
   * in vain. A read that fails leaves the years as they were.
   */
  const yearIsLockedNow = async (periodId: string): Promise<boolean> => {
    try {
      for (const period of await fetchFiscalPeriods(supabase, companyId)) periodById.set(period.id, period)
    } catch (error) {
      log.warn('could not read the fiscal years again', {
        companyId,
        reason: error instanceof Error ? error.message : 'unknown',
      })
    }
    return isPeriodLocked(periodById.get(periodId))
  }

  if (opts.review) {
    result.dryRun = true
    const index = buildVoucherIndex(currentVouchers)
    const rows: UnmatchedProviderDocument[] = []
    for (const attachment of attachments) {
      const ref = attachment.ref
      const match = ref ? resolveLiveDatedRef(voucherCopies,periods,ref) : null
      const disagrees = !!(ref && match?.resolved && !ref.dateTo && entryDateById.get(match.entryId)?.slice(0,10) !== ref.date.slice(0,10))
      if (match?.resolved && !disagrees) continue
      const {reason,candidates} = explainUnmatchedDocument(index,periods,ref,disagrees)
      rows.push({uploadId:attachment.id,fileName:attachment.fileName,voucher:ref ? `${ref.series}${ref.number}` : null,
        date:ref?.date ?? null,dateTo:ref?.dateTo ?? null,reason,candidateCount:candidates.length,
        candidates:candidates.slice().sort((a,b)=>a.entry_date.localeCompare(b.entry_date)||a.id.localeCompare(b.id)).slice(0,5).map(row=>({
          id:row.id,label:row.voucher_series && row.voucher_number!=null ? formatVoucher(row) : ref ? `${ref.series}${ref.number}` : '',
          date:row.entry_date,reversed:row.status==='reversed'||!!row.reversed_by_id}))})
    }
    result.unmatchedSamples = rows.slice(0,20).map(row=>({uploadId:row.uploadId,voucher:row.voucher ?? unresolvedUnderlagLabel(undefined),date:row.date ?? "",reason:row.reason === "date_mismatch" ? "date_mismatch" as const : "no_voucher_ref" as const}))
    result.unmatched = rows.length
    result.scanned = attachments.length
    result.unmatchedReview = pageUnmatchedDocuments(provider,rows,opts.review)
    return result
  }

  // Verifikat that already carry underlag from another path: the underlag
  // wizard, an API client, a manual upload. The import never adds to them. A
  // linked file is permanent (BFL 7 kap 2§), so the provider's copy of a
  // receipt the user already attached in other bytes could never be removed
  // again (crm#200). This import's own earlier files do not count: they are
  // upload_source 'api' with the verifikat-keyed id, and a re-run must still
  // reach the rest of a verifikat that has several provider files.
  const verifikatWithOtherUnderlag = new Set<string>()
  // Verifikat this import's earlier runs already put files on.
  const verifikatWithOwnUnderlag = new Set<string>()
  for (const row of existingAttachments) {
    if (!row.journal_entry_id || verifikatWithOtherUnderlag.has(row.journal_entry_id)) continue
    const archivedByThisImport =
      row.upload_source === 'api' && (await isArchivedForOwnJournalEntry(companyId, row))
    if (archivedByThisImport) verifikatWithOwnUnderlag.add(row.journal_entry_id)
    else verifikatWithOtherUnderlag.add(row.journal_entry_id)
  }

  // (content, verifikat) pairs already archived → idempotent skip set. Keyed
  // on hash + journal entry, NOT hash alone: the same content may back
  // several verifikat and each deserves its own attachment.
  const attachmentKey = (sha256: string, journalEntryId: string) => `${sha256}|${journalEntryId}`
  const seenAttachments = new Map(
    existingAttachments
      .filter((r) => r.journal_entry_id != null)
      .map((r) => [attachmentKey(r.sha256_hash, r.journal_entry_id as string), r.id]),
  )
  const existingById = new Map(existingAttachments.map((row) => [row.id, row]))
  /**
   * The content hash of an empty file. Before an answer without content was
   * refused, a run stored it. Such a document is no copy of the upload: a new
   * run asks for the file again, and what comes is put beside it.
   */
  const emptySha256 = await computeSHA256(new ArrayBuffer(0))
  /**
   * The document that holds this attachment on that verifikat, known from what
   * an earlier run recorded and not from a download. By the recorded file's
   * content: after a re-sync the record keeps naming the document on the
   * reversed copy, while the live copy holds the same content in its own.
   */
  const recordedOn = (
    attachment: ProviderAttachment,
    journalEntryId: string,
  ): { documentId: string; sha256: string } | null => {
    const row = attachment.recordedDocumentId ? existingById.get(attachment.recordedDocumentId) : undefined
    if (!row) return null
    const documentId =
      row.journal_entry_id === journalEntryId
        ? row.id
        : seenAttachments.get(attachmentKey(row.sha256_hash, journalEntryId))
    return documentId ? { documentId, sha256: row.sha256_hash } : null
  }
  /**
   * Tells the database which document holds this Bokio upload, `documentId`
   * being the file on the verifikat at hand. record_bokio_upload keeps the
   * first document an upload was recorded against, for good
   * (supplier-invoice completion takes it), and refuses any other. The same
   * upload comes back on another verifikat when Bokio lists it under another
   * verifikat than before (one that corrects the first), when a re-run
   * migration reversed the first copy (#51), or when a storno correction
   * carried the first file onto its correction. This verifikat then holds
   * its own copy (the same content may back several verifikat), and the
   * upload is recorded as its first document again, which holds the same
   * file. A record this run does not know, or other content under the same
   * upload id, is still refused and counts as failed.
   */
  const recordUpload = async (attachment: ProviderAttachment, documentId: string, sha256: string) => {
    if (provider !== 'bokio') return
    const recorded = attachment.recordedDocumentId ? existingById.get(attachment.recordedDocumentId) : undefined
    const sameFile = recorded?.sha256_hash === sha256
    // The database accepts the first document again while it is on a verifikat.
    const firstDocument = sameFile && recorded?.journal_entry_id ? recorded.id : null
    const { error } = await supabase.rpc('record_bokio_upload', {
      p_company_id: companyId,
      p_consent_id: consentId,
      p_upload_id: attachment.id,
      p_document_id: firstDocument ?? documentId,
    })
    if (!error) return
    // The first document is an empty file and stays the recorded one; the file
    // itself is on the verifikat beside it.
    if (recorded?.sha256_hash === emptySha256 && error.message?.includes('BOKIO_UPLOAD_IDENTITY_CONFLICT')) return
    // The first document has left its verifikat (a reset or undone year, a
    // duplicate taken off): the database accepts no document for the upload
    // any more, and this verifikat holds the same file.
    if (sameFile && !firstDocument && error.message?.includes('BOKIO_UPLOAD_IDENTITY_CONFLICT')) return
    throw new Error('BOKIO_UPLOAD_MAPPING_FAILED', { cause: dbError(error, null) })
  }

  let lastProgressAt = 0
  const publishProgress = (force=false) => {
    if (!opts.onProgress || (!force && result.scanned % 10 !== 0 && Date.now()-lastProgressAt < 500)) return
    lastProgressAt=Date.now()
    opts.onProgress({...result,unmatchedSamples:result.unmatchedSamples.slice(),lockedPeriods:result.lockedPeriods.slice()})
  }
  publishProgress(true)

  const unmatchedByReason: Partial<Record<UnmatchedReason, number>> = {}
  const recordUnmatched = (
    { id: uploadId, fileName }: ProviderAttachment,
    voucher: string,
    date: string,
    reason: UnmatchedReason,
  ) => {
    result.unmatched++
    unmatchedByReason[reason] = (unmatchedByReason[reason] ?? 0) + 1
    if (result.unmatchedSamples.length < 20) {
      result.unmatchedSamples.push({ uploadId, voucher, date, reason, ...(fileName ? { fileName } : {}) })
    }
  }
  // Every file counted failed is also named (keptFailedSamples caps the names
  // at the end), with the date of the verifikat it was meant for when known.
  const recordFailed = (
    uploadId: string,
    kind: FailedUnderlagSample['kind'],
    label: string,
    journalEntryId: string | null,
    noNewRunBrings?: 'refused' | 'empty',
  ) => {
    result.failed++
    if (noNewRunBrings === 'empty') result.empty++
    const date = journalEntryId ? (entryDateById.get(journalEntryId) ?? '').slice(0, 10) : ''
    result.failedSamples.push({ uploadId, kind, label, date, journalEntryId, ...(noNewRunBrings ? { [noNewRunBrings]: true } : {}) })
  }

  // Scopes Fortnox refused for supplier-invoice files in this call: the rest
  // of those files are not tried again (each would be refused the same way),
  // and the refusal is reported once instead of failing the whole sweep.
  const refusedSupplierInvoiceScopes = new Set<FortnoxDocumentScope>()
  const refuseSupplierInvoiceScope = (scope: FortnoxDocumentScope, error: unknown) => {
    if (refusedSupplierInvoiceScopes.has(scope)) return
    refusedSupplierInvoiceScopes.add(scope)
    result.unreachableSources.push(unreachableFrom(scope, error))
    log.warn('fortnox refused supplier-invoice files', {
      scope,
      providerStatus: error instanceof FortnoxApiError ? error.statusCode : undefined,
      providerMessage: fortnoxErrorMessage(error),
    })
  }

  /** What the provider was last asked for a file, and gave no answer to. */
  let unanswered: { error: unknown; ask: (file: ProviderAttachment) => Promise<unknown> } | null = null
  const askProvider = async <T,>(
    file: ProviderAttachment,
    ask: (file: ProviderAttachment) => Promise<T>,
  ): Promise<T> => {
    try {
      return await ask(file)
    } catch (error) {
      unanswered = { error, ask }
      throw error
    }
  }
  /**
   * Whether a failure is this file's own at the provider: asked the same about
   * another file of its kind (up to three), the provider hands it out or
   * refuses that one file. No for a failure that was not the provider's.
   */
  const providerAnswersForAnother = async (file: ProviderAttachment, error: unknown): Promise<boolean> => {
    if (!unanswered || unanswered.error !== error) return false
    const { ask } = unanswered
    const others = attachments.filter(
      (other) => other !== file && !other.customerInvoice === !file.customerInvoice && !other.refPending === !file.refPending,
    )
    const refusedOne = (answer: unknown) =>
      permanentCopyRefusal(answer, now()) !== null && !customerInvoiceRegisterRefused(answer) && !refusal(answer)
    for (const other of others.slice(0, 3)) {
      if (await ask(other).then(() => true, refusedOne)) return true
    }
    return false
  }

  /**
   * Whether this file already sits on its verifikat in a locked year, by its
   * content (the same dedup a re-run does in an open year). A failed download
   * answers no: the year refuses the link either way, so the file stays
   * reported as locked. An outage is thrown: it answers for no file.
   */
  const isArchivedOnLockedVerifikat = async (
    attachment: ProviderAttachment,
    journalEntryId: string,
  ): Promise<boolean> => {
    try {
      const recorded = recordedOn(attachment, journalEntryId)
      if (recorded) {
        await recordUpload(attachment, recorded.documentId, recorded.sha256)
        return true
      }
      const { bytes } = await withUnauthorizedRefresh(() =>
        askProvider(attachment, (file) => source().download(file)),
      )
      const sha256 = await computeSHA256(bytes)
      const archivedId = seenAttachments.get(attachmentKey(sha256, journalEntryId))
      if (!archivedId) return false
      await recordUpload(attachment, archivedId, sha256)
      return true
    } catch (error) {
      if (stopsTheSweep(error) || isOutage(error)) throw error
      log.warn('could not check a file on a locked verifikat', {
        uploadId: attachment.id,
        reason: error instanceof Error ? error.message : 'unknown',
      })
      return false
    }
  }

  // ── Customer invoice copies (Fortnox, Visma, Bokio) ──
  // Live migrated verifikat: the only ones an invoice's own link may hand its
  // copy to (isLiveCopy: never a reversed copy left by an SIE re-sync).
  const liveEntryIds = new Set(vouchers.filter(isLiveCopy).map((voucher) => voucher.id))
  const invoiceOnlyByReason: Partial<Record<InvoiceOnlyReason, number>> = {}
  // A refusal (scope or licence) of the invoice register in this call: the
  // rest of the copies are not tried, and it is reported once.
  let customerInvoiceCopiesRefused = false
  const refuseCustomerInvoiceCopies = (error: unknown) => {
    if (customerInvoiceCopiesRefused) return
    customerInvoiceCopiesRefused = true
    result.unreachableSources.push(unreachableFrom('invoice', error, 'customer_invoice_files'))
    log.warn('provider refused customer invoice copies', {
      provider,
      providerStatus:
        error instanceof FortnoxApiError || error instanceof VismaApiError ? error.statusCode : undefined,
      providerMessage: fortnoxErrorMessage(error),
    })
  }

  // Copies the provider would not hand out (customer-invoice-copy-refusals.ts,
  // which decides what counts as such an answer): the ones an earlier run
  // was told about are counted without a call, the ones this call is told
  // about are kept for the next run. Best effort both ways: without the
  // memory every copy is simply asked, as before.
  const copyRefusalScope = { companyId, userId, accountKey: migrationAccountKey }
  let knownCopyRefusals = new Map<string, CopyRefusal>()
  if (attachments.some((a) => a.customerInvoice && !a.customerInvoice.archived)) {
    try {
      knownCopyRefusals = await readCopyRefusals(supabase, companyId, migrationAccountKey, now())
    } catch (error) {
      log.warn('customer invoice copy refusals not read: every copy is asked', {
        reason: error instanceof Error ? error.message : 'unknown',
      })
    }
  }
  const newCopyRefusals = new Map<string, CopyRefusal>()
  // Every refusal counted in this call, known or new: the page says what the
  // provider answered.
  const refusedCopies: CopyRefusal[] = []
  // Invoices that hold their copy by now: a refusal kept for one is dropped.
  const settledCopies = new Set<string>()
  let copyRefusalsUnkept = 0
  const keepNewCopyRefusals = async () => {
    if (dryRun || newCopyRefusals.size === copyRefusalsUnkept) return
    try {
      await keepCopyRefusals(supabase, copyRefusalScope, newCopyRefusals, settledCopies, now())
      copyRefusalsUnkept = newCopyRefusals.size
    } catch (error) {
      log.warn('customer invoice copy refusals not kept: the next run asks them again', {
        reason: error instanceof Error ? error.message : 'unknown',
      })
    }
  }
  /**
   * A failed copy: counted, and when the provider's answer is about this one
   * invoice and final, remembered instead of logged, and named as refused. One
   * line per call names the answers (below the sweep); an error per invoice
   * per run said nothing new 297 times in two days.
   */
  const copyFailed = async (
    copy: CustomerInvoiceCopy,
    error: unknown,
    what: string,
    uploadId: string,
    journalEntryId: string | null,
  ) => {
    const refused = permanentCopyRefusal(error, now())
    recordFailed(uploadId, 'customer_invoice', copy.documentNumber, journalEntryId, refused ? 'refused' : undefined)
    copyCounts.failed++
    if (!refused) {
      log.error(what, error as Error, {
        uploadId,
        providerStatus: error instanceof FortnoxApiError ? error.statusCode : undefined,
        providerCode: fortnoxApiErrorCode(error),
        providerMessage: fortnoxErrorMessage(error),
      })
      return
    }
    copyCounts.refused++
    refusedCopies.push(refused)
    newCopyRefusals.set(copyRefusalKey(copy), refused)
    // Kept in batches too, so a sweep that ends on a refused connection
    // still leaves most of what it learned.
    if (newCopyRefusals.size - copyRefusalsUnkept >= 50) await keepNewCopyRefusals()
  }

  /**
   * Remove a copy this call stored before any delivery held it. It is
   * unlinked, so deletable; best effort, because one left behind is only a
   * stray file in the archive's unlinked documents, never on a verifikat.
   */
  const discardUnheldCopy = async (documentId: string) => {
    try {
      const outcome = await deleteDocument(supabase, companyId, documentId)
      if (!outcome.ok) {
        log.warn('unheld invoice copy not discarded', { documentId, reason: outcome.reason })
      }
    } catch (error) {
      log.warn('unheld invoice copy not discarded', {
        documentId,
        reason: error instanceof Error ? error.message : 'unknown',
      })
    }
  }

  /**
   * Whether a verifikat is still the live copy, read again after a wait for
   * its held year or for a service that was away (retryWhileLocked): the SIE
   * import that held it may have been a re-sync that reversed it, and a file
   * can never be moved off the reversed copy to the live one. While the
   * database is away the read throws it, and is waited out as the write is.
   * Any other answer that cannot be read is a no, so the first error stands,
   * as before any wait.
   */
  const stillLiveCopy = (journalEntryId: string) => async (): Promise<boolean> => {
    const { data, error } = await supabase
      .from('journal_entries')
      .select('status')
      .eq('id', journalEntryId)
      .eq('company_id', companyId)
      .maybeSingle()
    if (isOutage(error)) throw dbError(error, null)
    return !error && data != null && isLiveCopy(data as VoucherRow)
  }

  /**
   * Link a held copy to its verifikat (NULL to the entry, which the
   * document immutability trigger allows). False when the database refused:
   * the copy then stays on the invoice only.
   */
  const anchorCopyOnVerifikat = async (documentId: string, journalEntryId: string): Promise<boolean> => {
    try {
      // The same moment's lock or outage as a voucher file's (retryWhileLocked).
      // Left on the invoice only, the copy would stay off its verifikat: a
      // later run skips an invoice that holds its copy.
      const { data, error } = await retryWhileLocked(async () => {
        const answer = await supabase
          .from('document_attachments')
          .update({
            journal_entry_id: journalEntryId,
            // The old system's own copy of the invoice this verifikat booked.
            ...linkBasisColumns('import_carried_over', { source_system: 'provider_migration' }),
          })
          .eq('id', documentId)
          .eq('company_id', companyId)
          .is('journal_entry_id', null)
          .select('id')
        if (isLockNotAvailable(answer.error) || isOutage(answer.error)) throw dbError(answer.error, null)
        return answer
      }, stillLiveCopy(journalEntryId), undefined, isOutage)
      if (error || !data || data.length === 0) {
        log.warn('invoice copy left on the invoice only: verifikat link refused', {
          documentId,
          journalEntryId,
          reason: error?.message ?? 'no row updated',
        })
        return false
      }
      return true
    } catch (error) {
      log.warn('invoice copy left on the invoice only: verifikat link failed', {
        documentId,
        journalEntryId,
        reason: error instanceof Error ? error.message : 'unknown',
      })
      return false
    }
  }

  const archiveOnInvoiceOnly = (reason: InvoiceOnlyReason) => {
    result.linked++
    copyCounts.invoiceOnly++
    invoiceOnlyByReason[reason] = (invoiceOnlyByReason[reason] ?? 0) + 1
  }

  /** The payment verifikat an imported copy may go on right now, or null. */
  const openPaymentEntry = (copy: CustomerInvoiceCopy): string | null => {
    const entryId = copy.paymentEntryId
    if (!entryId || !liveEntryIds.has(entryId) || verifikatWithOtherUnderlag.has(entryId)) return null
    const periodId = periodIdByEntry.get(entryId)
    return periodId && isPeriodLocked(periodById.get(periodId)) ? null : entryId
  }

  /**
   * One customer invoice's own PDF: onto the invoice as its archived copy,
   * and onto the verifikat that booked it when exactly one can be named.
   */
  // 'cut' when the slice stops before this copy (stopsBefore in the loop
  // below: the hard stop cut it in flight, the database refused the session's
  // write in this company, or a service was away): the next slice retries it.
  const importCustomerInvoiceCopy = async (
    attachment: ProviderAttachment,
    copy: CustomerInvoiceCopy,
    stopsBefore: (error: unknown) => Promise<boolean>,
  ): Promise<'cut' | void> => {
    copyCounts.scanned++
    const cut = async (error: unknown): Promise<boolean> => {
      if (!(await stopsBefore(error))) return false
      copyCounts.scanned--
      return true
    }
    // Idempotent per invoice, not per content: a new preview is a new
    // rendering, so a re-run would otherwise add a second copy that could
    // never be removed. Decided before any Fortnox call.
    if (copy.archived) {
      result.skipped++
      copyCounts.skipped++
      if (knownCopyRefusals.has(copyRefusalKey(copy))) settledCopies.add(copyRefusalKey(copy))
      return
    }
    if (customerInvoiceCopiesRefused) return
    // The provider refused this very invoice lately: counted, not asked again.
    const knownRefusal = knownCopyRefusals.get(copyRefusalKey(copy))
    if (knownRefusal) {
      recordFailed(
        attachment.id,
        'customer_invoice',
        copy.documentNumber,
        copy.journalEntryId && liveEntryIds.has(copy.journalEntryId) ? copy.journalEntryId : null,
        'refused',
      )
      copyCounts.failed++
      copyCounts.refused++
      refusedCopies.push(knownRefusal)
      return
    }

    // Which verifikat the copy may go on: the invoice's own link when the
    // migration made it to a live migrated verifikat (it corroborated the
    // ref with the amount), else the one Fortnox names on the invoice by
    // series, number and financial year, or the payment verifikat the import
    // tied to the invoice. Nothing else, and no guess.
    let journalEntryId: string | null = null
    let invoiceOnlyReason: InvoiceOnlyReason | null = null
    if (copy.journalEntryId && liveEntryIds.has(copy.journalEntryId)) {
      journalEntryId = copy.journalEntryId
    } else if (!source().resolveRef) {
      // The provider names no verifikat the import may trust on its own
      // (Visma, Bokio): without the migration's link the copy goes on the
      // verifikat the import tied as the invoice's payment when that one can
      // take it now, else on the invoice. It never waits for a locked year,
      // as a copy for the invoice's own verifikat does: the payment verifikat
      // names the invoice, so the copy is found from there.
      journalEntryId = openPaymentEntry(copy)
      if (!journalEntryId) invoiceOnlyReason = 'no_voucher_ref'
    } else {
      // The dry run spends no provider calls past the listing.
      if (dryRun) return
      let ref: AttachmentRef | null
      try {
        ref = await withUnauthorizedRefresh(() => askProvider(attachment, (file) => source().resolveRef!(file)))
      } catch (error) {
        if (await cut(error)) return 'cut'
        if (stopsTheSweep(error)) throw error
        if (customerInvoiceRegisterRefused(error)) {
          refuseCustomerInvoiceCopies(error)
          return
        }
        await copyFailed(copy, error, 'failed to read a customer invoice voucher', attachment.id, null)
        return
      }
      const resolution = ref
        ? resolveLiveDatedRef(voucherCopies, periods, ref)
        : { resolved: false as const, reason: 'no_voucher_ref' as const }
      if (resolution.resolved) journalEntryId = resolution.entryId
      else invoiceOnlyReason = resolution.reason
    }

    if (journalEntryId) {
      // The underlag rule: a klarmarkerat or locked year refuses the link,
      // so the copy waits, undownloaded, until the year is reopened (a copy
      // on the invoice alone now would be skipped by every later run).
      const periodId = periodIdByEntry.get(journalEntryId)
      if (periodId && isPeriodLocked(periodById.get(periodId))) {
        result.locked++
        copyCounts.locked++
        lockedPeriodIds.add(periodId)
        return
      }
      // Never add to a verifikat that carries underlag from another path
      // (crm#200): the copy goes on the invoice only.
    if (verifikatWithOtherUnderlag.has(journalEntryId)) {
        journalEntryId = null
        invoiceOnlyReason = 'other_underlag'
      }
    }

    if (dryRun) {
      result.linked++
      if (journalEntryId) copyCounts.linked++
      else copyCounts.invoiceOnly++
      return
    }

    // A copy this call stored that no delivery holds yet: discarded on any
    // failure before the delivery is recorded.
    let unheldCopyId: string | null = null
    try {
      const { bytes } = await withUnauthorizedRefresh(() => askProvider(attachment, (file) => source().download(file)))
      // Only a PDF is the invoice's copy: an error page or an empty body is not.
      if (detectFileMagic(new Uint8Array(bytes)) !== 'application/pdf') {
        throw new Error('CUSTOMER_INVOICE_PREVIEW_NOT_PDF')
      }
      const sha256 = await computeSHA256(bytes)
      // The same bytes already on that verifikat (this import's or another
      // file) are the copy: the delivery points at them, nothing is stored.
      const alreadyOnVerifikat = journalEntryId
        ? seenAttachments.get(attachmentKey(sha256, journalEntryId))
        : undefined
      let documentId = alreadyOnVerifikat
      if (!documentId) {
        // Asked again right before the copy is stored: once its delivery holds
        // it the copy can only go on the invoice, and every later run skips it.
        const periodId = journalEntryId ? periodIdByEntry.get(journalEntryId) : null
        if (periodId && (await yearIsLockedNow(periodId))) {
          result.locked++
          copyCounts.locked++
          lockedPeriodIds.add(periodId)
          return
        }
        const document = await uploadDocument(
          supabase,
          userId,
          companyId,
          { name: `Faktura ${copy.documentNumber}.pdf`, buffer: bytes, type: 'application/pdf' },
          {
            upload_source: 'api',
            // Unlinked until its delivery holds it. Keyed to the verifikat it
            // is meant for, as this import keys every file, so a later run
            // knows it as its own once it is anchored there.
            ...(journalEntryId ? { idempotency_key: journalEntryId } : {}),
            extractionOwner: 'none',
          },
        )
        documentId = document.id
        unheldCopyId = document.id
      }

      const deliveryId = await recordImportedInvoiceDelivery({
        companyId,
        userId,
        invoiceId: copy.invoiceId,
        provider,
        providerMessageId: importedCopyReference(copy),
        documentId,
      })
      if (!deliveryId) {
        // Another run archived this invoice's copy in the meantime.
        if (unheldCopyId) await discardUnheldCopy(unheldCopyId)
        unheldCopyId = null
        result.skipped++
        copyCounts.skipped++
        return
      }
      const storedHere = unheldCopyId !== null
      // Held by its delivery now (block_sent_invoice_document_deletion).
      unheldCopyId = null

      let onEntry: string | null = null
      if (!journalEntryId) {
        archiveOnInvoiceOnly(invoiceOnlyReason ?? 'no_voucher_ref')
      } else if (!storedHere || (await anchorCopyOnVerifikat(documentId, journalEntryId))) {
        onEntry = journalEntryId
        seenAttachments.set(attachmentKey(sha256, journalEntryId), documentId)
        result.linked++
        copyCounts.linked++
      } else {
        archiveOnInvoiceOnly('anchor_failed')
      }

      if (storedHere) {
        // How it came in: Fortnox's rendering, fetched by the migration.
        await recordDocumentArrival(supabase, {
          companyId,
          source: 'migration',
          documentId,
          fetchedBy: { type: 'user', user_id: userId, label: `${provider}-migration` },
          sourceMeta: {
            provider,
            provider_attachment_id: attachment.id,
            invoice_id: copy.invoiceId,
            ...(onEntry ? { journal_entry_id: onEntry } : {}),
          },
        })
      }
    } catch (error) {
      if (unheldCopyId) await discardUnheldCopy(unheldCopyId)
      if (await cut(error)) return 'cut'
      if (stopsTheSweep(error)) throw error
      if (customerInvoiceRegisterRefused(error)) {
        refuseCustomerInvoiceCopies(error)
        return
      }
      await copyFailed(copy, error, 'failed to import a customer invoice copy', attachment.id, journalEntryId)
    }
  }

  // The listing above is paid again by every slice; it must not eat the
  // slice itself (or cut the in-memory dry run short).
  const sweepStartedAt = now()
  // The listing ran up to the sweep deadline: the first file gets only the
  // time to the hard stop, no sweep of its own.
  const sweepStartedLate = sweepDeadline !== undefined && sweepStartedAt >= sweepDeadline
  // What the first file of this slice met, once it was passed on the last try
  // with nothing to show yet that the service is back (lastTry).
  let passedOver: unknown = null

  for (let index = startIndex; index < attachments.length; index++) {
    try {
    if (shouldContinue && !(await shouldContinue())) {
      result.partial = true
      result.nextCursor = index > startIndex ? attachments[index - 1].id : startCursor
      // The run is no longer this worker's: nothing of the slice is stored.
      passedOver = null
      break
    }
    // Always make progress: at least one attachment per call, then stop at
    // the budget so the caller can report progress and resume after the
    // last handled id.
    if (
      index > startIndex &&
      (now() - sweepStartedAt >= timeBudgetMs || (sweepDeadline !== undefined && now() >= sweepDeadline))
    ) {
      result.partial = true
      result.nextCursor = attachments[index - 1].id
      break
    }
    const attachment = attachments[index]
    result.scanned++
    /** The slice ends before this file, and the next one begins with it. */
    const endSliceHere = () => {
      result.scanned--
      result.partial = true
      result.nextCursor = index > startIndex ? attachments[index - 1].id : startCursor
    }
    // The hard stop cut this file in flight (crm#1581): that is not a failure
    // of the file. When this slice already moved past other files, stop before
    // it, so the next slice retries it with a full budget. A file that a fresh
    // slice could not finish either is counted failed and passed, as before,
    // so one slow file never holds the run (the server refuses a slice that
    // does not advance). Not one whose slice began past its sweep deadline:
    // it never had a sweep to fail in, so the slice ends out of time and the
    // file stays next in line. Counting it failed skipped 11 receipts on
    // 2026-11-22, one per slice whose listing had eaten the slice. Nor one cut
    // while a service that was away was tried again: that is serviceAway's.
    const cutInFlight = (error: unknown): boolean => {
      if (!(error instanceof ExecutionBudgetExceeded) || isOutage(error)) return false
      if (index === startIndex && sweepStartedLate) throw error
      if (index === startIndex) return false
      endSliceHere()
      return true
    }
    // The database refused the session's write in this company
    // (refusedByCompanyContext): not this file's failure, and every file
    // after it would be refused alike. The slice stops before it, the first
    // of its slice too, and the route answers the page as the tab guard does.
    const companyContextRefused = (error: unknown): boolean => {
      if (!refusedByCompanyContext(error)) return false
      endSliceHere()
      result.companyContextRefused = true
      log.warn('document import stopped: the database refused the session a write in this company', {
        companyId,
        uploadId: attachment.id,
        reason: error instanceof Error ? error.message : 'unknown',
      })
      return true
    }
    // The provider, the storage or the database was away (isOutage): nothing is
    // known of this file, and the ones after it would meet the same. The slice
    // stops before it, or ends in the error when it began with it. Both drivers
    // try that slice again and, out of tries, leave the run unfinished. Only
    // the last of the server's tries passes the file (lastTry).
    const serviceAway = async (error: unknown): Promise<boolean> => {
      if (stopsTheSweep(error) || !isOutage(error)) return false
      if (index === startIndex) {
        if (!lastTry) throw error
        if (!(await providerAnswersForAnother(attachment, error))) passedOver = error
        return false
      }
      endSliceHere()
      log.warn('document import stopped before a file: a service did not answer', {
        companyId,
        uploadId: attachment.id,
        reason: error instanceof Error ? error.message : 'unknown',
      })
      return true
    }
    const stopsBefore = async (error: unknown): Promise<boolean> =>
      cutInFlight(error) || companyContextRefused(error) || (await serviceAway(error))
    if (attachment.customerInvoice) {
      if ((await importCustomerInvoiceCopy(attachment, attachment.customerInvoice, stopsBefore)) === 'cut') break
      continue
    }
    const isSupplierInvoiceFile = attachment.supplierInvoiceNumber != null
    if (isSupplierInvoiceFile && refusedSupplierInvoiceScopes.has('archive')) continue

    let ref = attachment.ref
    if (attachment.refPending) {
      // The dry run spends no provider calls past the listing: it counts the
      // file as found, and the real run resolves it.
      if (dryRun || refusedSupplierInvoiceScopes.has('supplierinvoice')) continue
      try {
        ref = (await withUnauthorizedRefresh(() => askProvider(attachment, (file) => source().resolveRef!(file)))) ?? null
      } catch (error) {
        if (cutInFlight(error)) break
        if (stopsTheSweep(error)) throw error
        if (await serviceAway(error)) break
        if (provider === 'fortnox' && isFortnoxPermissionError(error)) {
          refuseSupplierInvoiceScope('supplierinvoice', error)
          continue
        }
        recordFailed(attachment.id, 'supplier_invoice', attachment.supplierInvoiceNumber ?? '', null)
        log.error('failed to resolve a supplier invoice voucher', error as Error, {
          uploadId: attachment.id,
        })
        continue
      }
    }

    if (!ref) {
      recordUnmatched(attachment, unresolvedUnderlagLabel(attachment.supplierInvoiceNumber), '', 'no_voucher_ref')
      continue
    }

    const target: AttachmentRef = ref
    const resolution = resolveLiveDatedRef(voucherCopies, periods, target)
    if (!resolution.resolved) {
      recordUnmatched(attachment, `${target.series}${target.number}`, target.date, resolution.reason)
      continue
    }
    const journalEntryId = resolution.entryId

    // A source that dates the entry itself (Bokio) must agree with the
    // verifikat on that date: the number alone is unique only within a
    // fiscal year, and a wrong link can never be undone.
    if (!target.dateTo && entryDateById.get(journalEntryId)?.slice(0, 10) !== target.date.slice(0, 10)) {
      recordUnmatched(attachment, `${target.series}${target.number}`, target.date, 'date_mismatch')
      continue
    }

    if (verifikatWithOtherUnderlag.has(journalEntryId)) {
      result.skipped++
      continue
    }

    // A klarmarkerat or locked year refuses every link (the trigger's own
    // predicate, shared with the filename underlag plan). Checked before the
    // download: a migration whose earlier years were closed first used to
    // spend its whole time budget downloading files the database then refused,
    // and reported them as retryable failures (crm#251).
    const periodId = periodIdByEntry.get(journalEntryId)
    if (periodId && isPeriodLocked(periodById.get(periodId))) {
      // A year locked after an earlier run reached it: the files that run
      // put there are on their verifikat, and a re-run counted every one of
      // them as locked, so a byrå read 154 missing where 5 were (crm#1410).
      // Only such verifikat cost a download, to tell an archived file from a
      // missing one by its hash; the dry run, which downloads nothing, takes
      // them as already there.
      if (verifikatWithOwnUnderlag.has(journalEntryId)) {
        let alreadyArchived = dryRun
        try {
          alreadyArchived ||= await isArchivedOnLockedVerifikat(attachment, journalEntryId)
        } catch (error) {
          if (stopsTheSweep(error)) throw error
          if (await serviceAway(error)) break
        }
        if (alreadyArchived) {
          result.skipped++
          continue
        }
      }
      result.locked++
      lockedPeriodIds.add(periodId)
      continue
    }

    const recorded = recordedOn(attachment, journalEntryId)
    if (dryRun) {
      // We can resolve the target without spending a download: count it as a
      // would-link so the preview reflects the real plan.
      if (recorded) result.skipped++
      else result.linked++
      continue
    }

    const importAttachment = async () => {
      if (recorded && recorded.sha256 !== emptySha256) {
        // Recorded again all the same: a supplier invoice that came in since
        // gets its document from this record.
        await recordUpload(attachment, recorded.documentId, recorded.sha256)
        result.skipped++
        return
      }
      const { bytes, contentType } = await askProvider(attachment, (file) => source().download(file))
      // No file at all: an answer without content would stay on the verifikat for good.
      if (bytes.byteLength === 0) throw new ProviderFileEmptyError()

      const sha256 = await computeSHA256(bytes)
      if (seenAttachments.has(attachmentKey(sha256, journalEntryId))) {
        await recordUpload(attachment, seenAttachments.get(attachmentKey(sha256, journalEntryId))!, sha256)
        result.skipped++
        return
      }

      const type = archivedTypeFor(attachment, contentType, bytes)

      // An SIE import in this company may hold the verifikat's year for a
      // moment, or the storage or the database be away for one
      // (retryWhileLocked): the same write goes through after it. A wait that
      // does not fit the slice's hard stop is a cut in flight (cutInFlight),
      // so the next slice tries the file again.
      const document = await retryWhileLocked(() =>
        uploadDocument(
          supabase,
          userId,
          companyId,
          {
            name: fileNameFor(attachment, target, resolveStoredMimeType(bytes, type)),
            buffer: bytes,
            type,
          },
          {
            upload_source: 'api',
            journal_entry_id: journalEntryId,
            // The old system attached this file to the verifikat migrated here.
            linkBasis: linkBasisColumns('import_carried_over', { source_system: 'provider_migration' }),
            idempotency_key: journalEntryId,
            // Already booked: the verifikat is the booking. No model pass.
            extractionOwner: 'none',
          },
        ),
        stillLiveCopy(journalEntryId),
        undefined,
        isOutage,
      )

      seenAttachments.set(attachmentKey(sha256, journalEntryId), document.id)
      await recordUpload(attachment, document.id, sha256)
      // How it came in: the provider's file, fetched by the migration. The
      // document is its own original; best effort, never fails the sweep.
      await recordDocumentArrival(supabase, {
        companyId,
        source: 'migration',
        documentId: document.id,
        fetchedBy: { type: 'user', user_id: userId, label: `${provider}-migration` },
        sourceMeta: { provider, provider_attachment_id: attachment.id, journal_entry_id: journalEntryId },
      })
      result.linked++
    }

    try {
      await withUnauthorizedRefresh(importAttachment)
    } catch (error) {
      if (await stopsBefore(error)) break
      if (stopsTheSweep(error)) throw error
      if (provider === 'fortnox' && isFortnoxPermissionError(error)) {
        // A supplier-invoice file is an addition to the voucher files: a
        // refused download stops those files only, and says which scope.
        if (isSupplierInvoiceFile) {
          refuseSupplierInvoiceScope('archive', error)
          continue
        }
        throw new FortnoxDocumentScopesRequiredError(error)
      }

      // The year was closed under the run, and refused the file: it waits for
      // the year to be opened, as the ones the check above stops, and is no
      // failed fetch.
      if (periodId && isPeriodLockRefusal(error) && (await yearIsLockedNow(periodId))) {
        result.locked++
        lockedPeriodIds.add(periodId)
        continue
      }

      const emptyInBokio = provider === 'bokio' && error instanceof ProviderFileEmptyError
      recordFailed(
        attachment.id,
        'voucher',
        `${target.series}${target.number}`,
        journalEntryId,
        emptyInBokio ? 'empty' : undefined,
      )
      if (emptyInBokio) continue
      log.error('failed to import a receipt', error as Error, {
        uploadId: attachment.id,
        voucher: `${target.series}${target.number}`,
      })
    }
    } finally { publishProgress() }
  }

  // The slice ended with nothing to show that the service is back (lastTry).
  if (passedOver !== null && result.linked === 0) throw passedOver

  // A source that failed for now (not refused: a timeout, a 5xx) left its
  // files out of this listing, so the end of the listing is not the end of
  // the provider's list. The run stays open at the last handled file and the
  // next slice lists again. It used to report the run complete, so a run past
  // its voucher files ended on a failed listing with the supplier-invoice
  // files it had not reached, and the user started over from the top
  // (crm#1642). A slice that moved nothing reads as stalled to both drivers,
  // which retry it from the saved point (bounded), never as a finished run.
  if (!dryRun && !result.partial && result.unreachableSources.some((entry) => entry.reason === 'error')) {
    result.partial = true
    result.nextCursor =
      startIndex < attachments.length ? attachments[attachments.length - 1].id : startCursor
  }

  await keepNewCopyRefusals()
  if (newCopyRefusals.size > 0) {
    // Once per call, with the provider's own code (and Fortnox's sentence):
    // what is needed to know the cause. No invoice is named.
    log.warn('provider would not hand out customer invoice copies: kept, not asked again for a while', {
      companyId,
      provider,
      refused: newCopyRefusals.size,
      retryAfterDays: COPY_REFUSAL_RETRY_AFTER_MS / 86_400_000,
      causes: refusedCopyAnswers(newCopyRefusals.values()),
    })
  }
  if (refusedCopies.length > 0) copyCounts.refusedAnswers = refusedCopyAnswers(refusedCopies)
  result.failedSamples = keptFailedSamples(result.failedSamples)

  result.lockedPeriods = [...lockedPeriodIds]
    .map((id) => periodById.get(id))
    .filter((period): period is NonNullable<typeof period> => period != null)
    .sort((a, b) => (a.period_start < b.period_start ? -1 : a.period_start > b.period_start ? 1 : 0))
    .map(fiscalYearLabel)

  log.info('document import complete', {
    companyId,
    dryRun,
    cursor,
    startCursor,
    total: result.total,
    scanned: result.scanned,
    linked: result.linked,
    skipped: result.skipped,
    unmatched: result.unmatched,
    unmatchedByReason,
    failed: result.failed,
    empty: result.empty,
    locked: result.locked,
    customerInvoicePdfs: result.customerInvoicePdfs,
    invoiceOnlyByReason,
    partial: result.partial,
    nextCursor: result.nextCursor,
    unreachableScopes: result.unreachableSources.map((s) => `${s.scope}:${s.reason}`),
    elapsedMs: now() - startedAt,
  })

  publishProgress(true)
  return result
}
