import type { Extension, ExtensionContext } from '@/lib/extensions/types'
import { routeClassifiedDocument } from './lib/route-from-arkiv'
import { isArkivSectionEnabled } from '@/lib/arkiv/flag'
import { isInflowSorterEnabled } from '@/lib/env/inflow-sorter-switch'
import { INBOX_ITEM_SORTED_PLACE } from '@/lib/intake/sorted-place'
import { sortInboxItem } from '@/lib/operations/inbox-sort'
import type { EventPayload } from '@/lib/events/types'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
const extensionLog = createLogger('invoice-inbox')
import { resolveCompanyEntityType } from '@/lib/company/entity-type'
import { NextResponse, after } from 'next/server'
import { createServiceRoleClient } from '@/lib/supabase/service-client'
import { z } from 'zod'
import {
  createPendingDocumentUpload,
  completePendingDocumentUpload,
} from '@/lib/core/documents/document-service'
import { createServiceClient } from '@/lib/supabase/server'
import { downloadDocumentObject, isDocumentKeyOfCompany } from '@/lib/core/documents/storage-key'
import { validateBody } from '@/lib/api/validate'
import { hasErrorEntry } from '@/lib/errors/structured-errors'
import { dbError } from '@/lib/errors/db-error'
import { matchSupplierId } from '@/lib/suppliers/match-supplier'
import { fetchOwnCompanyIdentity } from '@/lib/documents/inbox-extraction/extract-invoice-fields'
import { extractAndMirror } from '@/lib/documents/inbox-extraction/extract-and-mirror'
import { loadDocumentReading } from '@/lib/documents/reading/load'
import { peppolReader } from '@/lib/invoices/peppol-reading'
import { checkNeverCheckedInboxItems, neverChecked, neverCheckedToCheck, proposeBankMatchForInboxItem } from '@/lib/operations/inbox-bank-match'
import type { InboxPairing } from '@/lib/inkorg/pairs'
import { nothingRead } from '@/lib/inkorg/decision'
import { INBOX_ITEM_DOCUMENT_HOLD, itemStage, withDocumentHold, type DocumentHoldRow, type StageFields } from '@/lib/documents/inbox-item-state'
import { inboxScope, type InkorgItem, type ReadingRetry } from '@/lib/inkorg/items'
import { readingRetryOf } from './lib/provider-retry'
import { readInboxPairings, type ListedItem } from '@/lib/operations/inbox-pairings'
import { sameInvoiceItems, type SameInvoiceItem } from '@/lib/inkorg/same-invoice'
import { samePurchaseItems, type SamePurchaseItem } from '@/lib/inkorg/same-purchase'
import type { BookedPayment, BookedPaymentItem } from '@/lib/inkorg/booked-payment'
import { readInboxBookedPayments } from '@/lib/operations/inbox-booked-payments'
import { readInboxCardPayments } from '@/lib/operations/inbox-card-payments'
import { readInkorgPaymentAccounts } from '@/lib/inkorg/payment-accounts-read'
import type { CardPayment } from '@/lib/inkorg/card-payment'
import type { PurchaseOnEntry } from '@/lib/inkorg/purchase-on-entry'
import { readSameFileOnEntry, type SameFileOnEntry } from '@/lib/inkorg/same-file'
import { readPurchaseOnEntry } from '@/lib/operations/inbox-purchase-on-entry'
import { readInboxBankMatch, readInboxBankMatches, storedNoMatchReason, type BankMatch, type BankMatchItemRow } from '@/lib/documents/inbox-bank-match'
import { readCardKnown, readCardOf, readKnownCards } from '@/lib/documents/bank-match/known-cards'
import type { ReadingItemRow } from '@/lib/documents/reading/resolve'
import type { DocumentReading } from '@/lib/documents/reading/types'
import {
  uploadAndExtract,
  processArchivedDocument,
  isSandboxCompany,
  MAX_FILE_SIZE,
  UPLOAD_ALLOWED_MIME_TYPES,
} from './lib/upload-and-extract'
import { fileInboxDelivery } from './lib/inbox-delivery'
import { fileReceivedMail } from './lib/file-received-mail'
import { answerSavedMailFromStorage, answerSavedMailUpload, receivedMailFromEml, savedMailTooLargeResponse } from './lib/saved-mail'
import { MAX_RAW_EMAIL_BYTES } from './lib/inbound-arrival'
import { uploadRateLimitedResponse } from './lib/upload-rate-limited'
import { receivedFileType } from '@/lib/core/documents/file-type'
import { declaredDocumentType, isSavedMailFile, SAVED_MAIL_TYPE } from '@/lib/documents/upload-types'
import { RESEND_INBOUND_DOOR, receivedMailFromResend } from './lib/resend-received-mail'
import { recordDocumentArrival } from '@/lib/intake/arrivals'
import { withUploadPlace } from '@/lib/inkorg/underlag-place-read'
import {
  FILE_RECEIVED_MAIL_SERVICE,
  RECEIVED_MAIL_FROM_EML_SERVICE,
  type ReceivedMailRouting,
} from '@/lib/intake/received-mail'
import {
  verifyInboundWebhook,
  fetchReceivingEmail,
  inboundRecipients,
  extractSharedRecipientsForDomain,
  groupSharedRecipientsByInbox,
  resolveKindHintForTags,
  splitKnownInboxTags,
  isEmailReceivedEvent,
  mayRedeliverOverMinuteCap,
  ResendSignatureError,
} from './lib/resend-inbound'
import { findAddressedInbox, type AddressedInbox } from './lib/addressed-inbox'
import {
  rotateCompanyInbox,
  renameCompanyInbox,
  InboxRenameRefused,
  getActiveInbox,
  listPreviousInboxes,
  stopPreviousInbox,
  inboxReceivesMail,
  composeInboxAddress,
} from './lib/inbox-provisioning'
import { inboxAddressCarriesName } from '@/lib/documents/inbox-address'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { toError } from '@/lib/errors/to-error'
import { roundOre } from '@/lib/money'
import { CreateSupplierInvoiceSchema, BookInboxItemDirectlySchema, DashboardBulkBookInboxSchema } from '@/lib/api/schemas'
import { bulkBookMatchedInboxItems } from '@/lib/transactions/categorize-core'
import { filedPeriodCategorizeWarning } from '@/lib/transactions/filed-vat-categorize'
import { recordVoucherWarningsAcknowledged } from '@/lib/bookkeeping/voucher-warnings-guard'
import { hasCapability, capabilityBlockedResponse } from '@/lib/entitlements/has-capability'
import { CAPABILITY } from '@/lib/entitlements/keys'
import { evaluateMappingRules } from '@/lib/bookkeeping/mapping-engine'
import { resolveSekAmountOrNull } from '@/lib/bookkeeping/currency-utils'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { buildFallbackKonteringLines } from './lib/fallback-kontering'
import { buildTransactionEntryLines } from '@/lib/bookkeeping/transaction-entries'
import { resolveSettlementAccount } from '@/lib/bookkeeping/settlement-account'
import type { Transaction, EntityType } from '@/types'
import { createLogger } from '@/lib/logger'
import { fetchPurchasesWithoutUnderlag } from '@/lib/receipt-hunt/purchases-without-underlag'
import { vendorLogoUrls } from '@/lib/vendor-logos/read'
import { sessionFailureResponse } from '@/lib/operations/session'
import { matchInboxItemTransaction } from '@/lib/documents/inbox-match'
import { documentFitGate } from '@/lib/documents/bank-match/fit'
import { bookInboxItemDirectly } from '@/lib/operations/inbox-book-direct'
import { vouchersOfCopies } from '@/lib/operations/booked-item-vouchers'
import type { OperationContext } from '@/lib/operations/types'
import {
  deleteInboxItem,
  resolveInboxBookedState,
  unmatchInboxItemTransaction,
  updateInboxItemFields,
  UpdateInboxItemFieldsSchema,
  type UpdateInboxItemFieldsInput,
} from '@/lib/documents/inbox-item-actions'
import { convertInboxItemToSupplierInvoice } from '@/lib/operations/inbox-convert'
import { setInboxItemPurchaseCategory, SetInboxPurchaseCategorySchema } from '@/lib/documents/inbox-purchase-category'
import { resolveInboxPurchaseCategoryChoices } from '@/lib/categories/inbox-purchase-category'
import { accountsMovedByInvoiceWords, readingLinesForWords } from '@/lib/categories/invoice-words-account'
import { carriedPersonFields, keepPersonChoices } from '@/lib/documents/person-corrections'
import { mirrorCorrectedReadingToDocument } from '@/lib/documents/reading-correction'
import { resolveInboxKind, type InboxKindSource } from '@/lib/documents/inbox-kind'
import { mayStandOnItsOwn } from '@/lib/supplier-invoices/credit-reading'
import { resolveInboxCreditTarget } from '@/lib/supplier-invoices/credit-target'
import { findRegisteredCredits } from '@/lib/supplier-invoices/registered-credits'
import { canRegisterOwnCredit } from '@/lib/invoices/supplier-credit-setoff/book'
import { releasedEntries } from '@/lib/supplier-invoices/released-underlag'
import { resolvePortal } from '@/lib/receipt-hunt/company-portals'
import { readCompanyPortals } from '@/lib/receipt-hunt/company-portals-read'
import { appendProcessingHistory } from '@/lib/processing-history/append'
import {
  INBOUND_MAIL_HISTORY_DEFAULT_DAYS,
  INBOUND_MAIL_HISTORY_MAX_DAYS,
  readInboundMailHistory,
} from '@/lib/inkorg/inbound-mail-history'
import { checkInboxUploadRateLimit } from '@/lib/rate-limits/inbox'
import type { InvoiceExtractionResult } from '@/types'

/** The columns the inbox list reads of each item. */
const INBOX_LIST_COLUMNS = `
  id, status, source, created_at, extracted_data,
  matched_supplier_id, document_id, email_from, email_subject,
  email_received_at, email_body_text, error_message,
  created_supplier_invoice_id,
  matched_transaction_id, created_journal_entry_id,
  resend_email_id, extraction_skipped, channel_context, kind_hint,
  routed_to_arkiv_at, routed_doc_type,
  bank_match_transaction_id, bank_match_basis, bank_match_evidence_level, bank_match_source_key,
  bank_match_checked_at`
const INBOX_LIST_SELECT = `${INBOX_LIST_COLUMNS}, ${INBOX_ITEM_DOCUMENT_HOLD}`
/** The same, with the inflow sorter's decision (lib/intake/sorter.ts), for a company it is on for. */
const INBOX_LIST_SORTED_SELECT = `${INBOX_LIST_COLUMNS}, ${INBOX_ITEM_SORTED_PLACE}, ${INBOX_ITEM_DOCUMENT_HOLD}`

/** POST /inbox/rotate: an empty body rotates; keep_previous renames. */
const RotateInboxSchema = z.object({ keep_previous: z.boolean().optional() }).strict()
/** POST /inbox/previous/stop: one earlier address, as GET /inbox/address lists it. */
const StopPreviousInboxSchema = z.object({ address: z.string().trim().min(1).max(320) }).strict()
// One mail can name several inboxes (#2181), but the recipient list is
// sender-controlled and every target costs a full download-and-extract
// pass: cap the fan-out so a mail addressed to fifty known inboxes cannot
// multiply the work fifty times. A consultant forwarding to a handful of
// clients fits. Every addressed inbox is still resolved (one cheap lookup
// each) and the ones past the cap get a history record saying the mail
// arrived and was not processed, so no company is left without a trace.
const MAX_INBOUND_TARGETS_PER_EMAIL = 5

// The partial-update schema for PATCH /items/:id/fields lives with its rules
// in lib/documents/inbox-item-actions.ts (UpdateInboxItemFieldsSchema).

/** The operation context the shared inbox services take, from the extension's. */
function operationContext(ctx: ExtensionContext): OperationContext {
  return { supabase: ctx.supabase, companyId: ctx.companyId, userId: ctx.userId, log: extensionLog }
}

// Direct-to-storage upload (signed URL, see the /upload/create route).
// size_bytes is the browser's own report: the server re-measures the object
// on completion, so this only refuses the obviously oversized before a URL
// is handed out. file_name must be sent identically to both steps: it is
// part of the reserved storage key.
// mime_type is empty for a file the browser gave none (a HEIC on most
// computers): its name then says (declaredDocumentType).
const CreateSignedUploadSchema = z.object({
  file_name: z.string().trim().min(1).max(255),
  mime_type: z.string().trim().max(120),
  size_bytes: z.number().int().min(1),
})

const CompleteSignedUploadSchema = z.object({
  upload_id: z.string().uuid(),
  file_name: z.string().trim().min(1).max(255),
  mime_type: z.string().trim().max(120),
})

/**
 * The inbox item already filed for an archived document, in the /upload
 * response shape. Lets /upload/complete be retried after a lost response:
 * completePendingDocumentUpload converges on the same document row, and
 * this keeps the pipeline from filing a second item for it.
 */
async function findInboxItemForDocument(
  supabase: import('@supabase/supabase-js').SupabaseClient,
  companyId: string,
  documentId: string,
) {
  const { data, error } = await supabase
    .from('invoice_inbox_items')
    .select('id, status, extracted_data, matched_supplier_id, matched_transaction_id, extraction_skipped')
    .eq('company_id', companyId)
    .eq('document_id', documentId)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle()
  if (error) throw dbError(error, 'Completed-upload lookup failed')
  if (!data) return null
  return {
    document_id: documentId,
    inbox_item_id: data.id as string,
    status: data.status as string,
    extracted_data: data.extracted_data,
    matched_supplier_id: data.matched_supplier_id as string | null,
    matched_transaction_id: data.matched_transaction_id as string | null,
    extraction_skipped: data.extraction_skipped === true,
    skip_reason: null,
    page_count: null,
    already_completed: true as const,
  }
}

/**
 * Map a failed upload to the error envelope: the multipart upload and both
 * signed-upload steps. Coded failures get their own status and copy: a
 * viewer-role member's 42501 on the document insert (the storage policy
 * admits the bytes on membership alone), an expired or never-written
 * reservation, and the document service's content verdicts (empty object,
 * over the cap, content that is no PDF and no picture).
 * Everything else lands on INBOX_UPLOAD_FAILED with the registry copy: the
 * raw message goes to the log only. Only a fault of ours (a 5xx) is logged
 * as an error; a refusal of the person's own file or role is a 4xx, which
 * errorResponseFromCode logs as a warning.
 */
function uploadFailureResponse(
  error: unknown,
  ctx: ExtensionContext,
  step: 'upload' | 'upload/create' | 'upload/complete',
): NextResponse {
  const reason = error instanceof Error ? error.message : String(error)
  const coded = (typeof error === 'object' && error !== null ? error : {}) as { code?: unknown }
  const code = typeof coded.code === 'string' ? coded.code : null
  const response =
    code === '42501'
      ? errorResponseFromCode('INBOX_UPLOAD_NOT_PERMITTED', ctx.log, { requestId: ctx.requestId, reason })
      : code && hasErrorEntry(code)
        ? errorResponseFromCode(code, ctx.log, { requestId: ctx.requestId, reason })
        : errorResponseFromCode('INBOX_UPLOAD_FAILED', ctx.log, { requestId: ctx.requestId, reason })
  if (response.status >= 500) ctx.log.error(`[invoice-inbox/${step}] Failed`, error)
  return response
}

// ── Admin/owner check helper ──────────────────────────────────

async function isCompanyAdmin(
  supabase: import('@supabase/supabase-js').SupabaseClient,
  userId: string,
  companyId: string
): Promise<boolean> {
  const { data } = await supabase
    .from('company_members')
    .select('role')
    .eq('company_id', companyId)
    .eq('user_id', userId)
    .maybeSingle()
  return !!data && ['owner', 'admin'].includes(data.role)
}

// ── Extension definition ─────────────────────────────────────

export const invoiceInboxExtension: Extension = {
  id: 'invoice-inbox',
  name: 'Dokumentinkorg',
  version: '3.0.0',

  // Registry-resolved services for core callers (core cannot import
  // @/extensions). Contract: lib/intake/partner-delivery.ts.
  services: {
    // The v1 partner door, POST /api/v1/companies/{id}/inbox-items.
    fileInboxDelivery,
    // Every mail door: one received mail becomes documents
    // (lib/intake/received-mail.ts).
    [FILE_RECEIVED_MAIL_SERVICE]: fileReceivedMail,
    // A whole message (.eml) read into the mail a door hands on: a saved
    // mail's upload, and a connected mailbox's reader (extensions/general/mail).
    [RECEIVED_MAIL_FROM_EML_SERVICE]: receivedMailFromEml,
  },

  eventHandlers: [
    {
      // Arkiv said what a document is: queue a receipt or invoice that came in another way, release what is not booked
      // from here, and carry a person's type onto the item already queued.
      eventType: 'document.classified',
      // A failure throws to the event bus, which logs it as an error with the
      // event type and this consumer's name and keeps it from the classifier (lib/events/bus.ts).
      handler: async (payload: EventPayload<'document.classified'>) => {
        const outcome = await routeClassifiedDocument(createServiceClientNoCookies(), {
          documentId: payload.document.id,
          companyId: payload.companyId,
          userId: payload.userId,
          docType: payload.docType,
          admission: payload.admission,
          decidedBy: payload.decidedBy,
        })
        if (outcome === 'queued' || outcome === 'requeued' || outcome === 'retyped' || outcome === 'routed_to_arkiv' || outcome === 'duplicate_of_queued_or_booked') {
          extensionLog.info('routed classified document', { doc: payload.document.id, docType: payload.docType, outcome })
        }
      },
    },
  ],
  apiRoutes: [
    // ── Manual upload ───────────────────────────────────────
    {
      method: 'POST',
      path: '/upload',
      handler: async (request: Request, ctx: ExtensionContext) => {
        // Per-company rate limit (30/min, 500/day). Defense against script
        // floods and compromised sessions; never hit by real users in normal
        // monthly receipt-clearing. Checked before the body is read, so a
        // refused request costs no parsing.
        const limit = await checkInboxUploadRateLimit(ctx.supabase, ctx.companyId)
        if (!limit.ok) return uploadRateLimitedResponse(limit)

        const formData = await request.formData().catch(() => null) // unreadable multipart has no file: the 400 below
        const file = formData?.get('file') as File | null

        if (!file) return errorResponseFromCode('INBOX_UPLOAD_NO_FILE', ctx.log)
        // A saved mail (.eml) is filed as the mail it is, through the mail
        // doors' function, as the person's own upload (lib/saved-mail.ts),
        // which is told this request has paid its quota above.
        if (isSavedMailFile(file)) return answerSavedMailUpload(ctx, file)
        if (file.size > MAX_FILE_SIZE) {
          return errorResponseFromCode('INBOX_UPLOAD_TOO_LARGE', ctx.log, {
            messageSv: `Filen är för stor. Den får vara högst ${MAX_FILE_SIZE / 1024 / 1024} MB.`,
            messageEn: `File exceeds the ${MAX_FILE_SIZE / 1024 / 1024} MB size limit.`,
          })
        }

        try {
          const buffer = await file.arrayBuffer()
          const type = receivedFileType(buffer, declaredDocumentType(file))
          if (!UPLOAD_ALLOWED_MIME_TYPES.has(type)) {
            return errorResponseFromCode('INBOX_UPLOAD_UNSUPPORTED_TYPE', ctx.log, {
              messageSv: `Filtypen stöds inte: ${type || 'okänd'}. Tillåtna format: PDF, JPEG, PNG, HEIC och WebP.`,
              messageEn: `Unsupported file type: ${type || 'unknown'}. Allowed: PDF, JPEG, PNG, HEIC, WebP.`,
            })
          }
          // Staged upload: the row lands as 'processing' and the response
          // returns before Bedrock runs; the deferred worker (or the sweep
          // cron) flips it to 'received'. Only this web route defers: email
          // and WhatsApp ingestion already run in background contexts and
          // consume the returned item synchronously.
          const result = await uploadAndExtract(
            ctx.supabase,
            ctx.userId,
            ctx.companyId,
            { name: file.name, buffer, type },
            'upload',
            undefined,
            null,
            { deferExtraction: true },
          )
          // How it came in (best effort, never fails the upload).
          await recordDocumentArrival(ctx.supabase, {
            companyId: ctx.companyId,
            source: 'upload',
            documentId: result.document_id,
            inboxItemId: result.inbox_item_id,
            fetchedBy: { type: 'user', user_id: ctx.userId },
          })
          // Where the item is now, for the answer the person gets: the inbox for a new
          // file, wherever the earlier item is for one the company already had.
          return NextResponse.json({ data: await withUploadPlace(ctx.supabase, ctx.companyId, result) })
        } catch (error) {
          // A file whose content is no PDF and no picture is the person's, a
          // 400 (DOC_UPLOAD_INVALID_CONTENT), not a failure of ours.
          return uploadFailureResponse(error, ctx, 'upload')
        }
      },
    },

    // ── Direct-to-storage upload (signed URL, two steps) ────
    // A hosted function body is capped at 4.5 MB by the platform, before the
    // route runs, so a scanned PDF above that can never reach /upload
    // (issue #1551). The browser instead asks for a short-lived signed URL
    // here, PUTs the bytes straight to Storage, and hands the reservation to
    // /upload/complete, which reads the object back out of Storage, hashes
    // and archives it: the integrity chain stays server-computed. Two path
    // segments so the dispatcher's segment-count match never confuses these
    // with /upload. Rate-limited on create only: complete cannot mint
    // anything the create step did not already pay for.
    {
      method: 'POST',
      path: '/upload/create',
      handler: async (request: Request, ctx: ExtensionContext) => {
        const limit = await checkInboxUploadRateLimit(ctx.supabase, ctx.companyId)
        if (!limit.ok) return uploadRateLimitedResponse(limit)

        const parsed = await validateBody(request, CreateSignedUploadSchema)
        if (!parsed.success) return parsed.response
        const { file_name: fileName, size_bytes: sizeBytes } = parsed.data
        const mimeType = declaredDocumentType({ name: fileName, type: parsed.data.mime_type })

        // A saved mail over the platform's body limit goes this way too, under
        // its own limit (the intake address's for a whole mail), and is filed
        // as the mail it is on completion (answerSavedMailFromStorage).
        if (mimeType === SAVED_MAIL_TYPE) {
          if (sizeBytes > MAX_RAW_EMAIL_BYTES) return savedMailTooLargeResponse(ctx)
        } else if (!UPLOAD_ALLOWED_MIME_TYPES.has(mimeType)) {
          return errorResponseFromCode('INBOX_UPLOAD_UNSUPPORTED_TYPE', ctx.log, {
            requestId: ctx.requestId,
            messageSv: `Filtypen stöds inte: ${mimeType || 'okänd'}. Tillåtna format: PDF, JPEG, PNG, HEIC och WebP.`,
            messageEn: `Unsupported file type: ${mimeType || 'unknown'}. Allowed: PDF, JPEG, PNG, HEIC, WebP.`,
          })
        } else if (sizeBytes > MAX_FILE_SIZE) {
          return errorResponseFromCode('INBOX_UPLOAD_TOO_LARGE', ctx.log, {
            requestId: ctx.requestId,
            messageSv: `Filen är för stor. Den får vara högst ${MAX_FILE_SIZE / 1024 / 1024} MB.`,
            messageEn: `File exceeds the ${MAX_FILE_SIZE / 1024 / 1024} MB size limit.`,
          })
        }

        try {
          const uploadId = crypto.randomUUID()
          const reservation = await createPendingDocumentUpload(
            ctx.supabase,
            ctx.companyId,
            ctx.userId,
            uploadId,
            fileName,
          )
          // The RAW Storage URL, deliberately not the same-origin proxy the
          // MCP tools hand out (toSameOriginStorageRequest): that proxy buffers
          // the PUT body inside a function and so sits under the very
          // ceiling this route exists to get around. CSP connect-src
          // already allows the Storage host.
          return NextResponse.json({
            data: {
              upload_id: reservation.uploadId,
              upload_url: reservation.signedUrl,
              expires_at: reservation.expiresAt,
            },
          })
        } catch (error) {
          return uploadFailureResponse(error, ctx, 'upload/create')
        }
      },
    },

    {
      method: 'POST',
      path: '/upload/complete',
      handler: async (request: Request, ctx: ExtensionContext) => {
        const parsed = await validateBody(request, CompleteSignedUploadSchema)
        if (!parsed.success) return parsed.response
        const { upload_id: uploadId, file_name: fileName } = parsed.data
        const mimeType = declaredDocumentType({ name: fileName, type: parsed.data.mime_type })

        // A saved mail is read back and filed as the mail it is, never archived as one document.
        if (mimeType === SAVED_MAIL_TYPE) {
          try {
            return await answerSavedMailFromStorage(ctx, uploadId, fileName)
          } catch (error) {
            return uploadFailureResponse(error, ctx, 'upload/complete')
          }
        }

        // Gated as /upload/create gates it. The bytes, read back from Storage
        // on completion, settle which type the file is (receivedFileType).
        if (!UPLOAD_ALLOWED_MIME_TYPES.has(mimeType)) {
          return errorResponseFromCode('INBOX_UPLOAD_UNSUPPORTED_TYPE', ctx.log, {
            requestId: ctx.requestId,
            messageSv: `Filtypen stöds inte: ${mimeType || 'okänd'}. Tillåtna format: PDF, JPEG, PNG, HEIC och WebP.`,
            messageEn: `Unsupported file type: ${mimeType || 'unknown'}. Allowed: PDF, JPEG, PNG, HEIC, WebP.`,
          })
        }

        try {
          // Idempotent: a retry after a lost response (tab reloaded, network
          // dropped) must return the item that already exists, not file a
          // second one. The document id IS the upload id.
          const existing = await findInboxItemForDocument(ctx.supabase, ctx.companyId, uploadId)
          if (existing) return NextResponse.json({ data: await withUploadPlace(ctx.supabase, ctx.companyId, existing) })

          const completed = await completePendingDocumentUpload(
            ctx.supabase,
            ctx.companyId,
            ctx.userId,
            uploadId,
            fileName,
            mimeType,
            undefined,
            {
              extractionOwner: 'invoice-inbox',
              uploadSource: 'file_upload',
              // Same content dedupe the multipart route gets from
              // uploadDocument: the same receipt uploaded twice must not
              // become a second archived document.
              dedupeByContent: true,
            },
          )
          // From here on this is the multipart route, byte for byte: same
          // staged extraction, same inbox row, same response shape.
          const result = await processArchivedDocument(
            ctx.supabase,
            ctx.userId,
            ctx.companyId,
            completed.document,
            { name: fileName, buffer: completed.buffer, type: mimeType },
            'upload',
            undefined,
            null,
            { deferExtraction: true },
          )
          await recordDocumentArrival(ctx.supabase, {
            companyId: ctx.companyId,
            source: 'upload',
            documentId: result.document_id,
            inboxItemId: result.inbox_item_id,
            fetchedBy: { type: 'user', user_id: ctx.userId },
          })
          // Where the item is now, for the answer the person gets: the inbox for a new
          // file, wherever the earlier item is for one the company already had.
          return NextResponse.json({ data: await withUploadPlace(ctx.supabase, ctx.companyId, result) })
        } catch (error) {
          return uploadFailureResponse(error, ctx, 'upload/complete')
        }
      },
    },

    // ── List inbox items ────────────────────────────────────
    {
      method: 'GET',
      path: '/items',
      handler: async (request: Request, ctx: ExtensionContext) => {
        const url = new URL(request.url)
        const status = url.searchParams.get('status')
        // The inbox is a workqueue and booked items drop out of the view
        // client-side, so any cap on the read hides open underlag behind
        // older booked ones (it was 50, then 500). Without ?limit every item
        // is read, paged; ?limit asks for the newest N only (at most 1,000).
        const limitParam = Number(url.searchParams.get('limit'))
        const limit = Number.isInteger(limitParam) && limitParam >= 1 ? Math.min(limitParam, 1000) : null
        // The inflow sorter's decision rides on each row only where it is on: elsewhere nothing new is read and the lists read as before.
        const sorter = isInflowSorterEnabled(ctx.companyId)

        const itemsQuery = () => {
          let query = (
            sorter
              ? ctx.supabase.from('invoice_inbox_items').select(INBOX_LIST_SORTED_SELECT)
              : ctx.supabase.from('invoice_inbox_items').select(INBOX_LIST_SELECT)
          )
            .eq('company_id', ctx.companyId)
            .order('created_at', { ascending: false })
            .order('id', { ascending: true })
          if (status) query = query.eq('status', status)
          return query
        }

        let data: unknown[]
        try {
          if (limit === null) {
            data = await fetchAllRows<unknown>(({ from, to }) => itemsQuery().range(from, to))
          } else {
            const { data: page, error } = await itemsQuery().range(0, limit - 1)
            if (error) throw error
            data = page ?? []
          }
        } catch (error) {
          ctx.log.error('inbox list read failed', toError(error))
          return NextResponse.json({ error: (error as { message?: string }).message ?? String(error) }, { status: 500 })
        }

        // Matched-but-unstamped items carry the verifikat that books their
        // transaction, and whether this item's underlag reached it: the same
        // enrichment as v1 (resolveInboxBookedState in inbox-item-actions).
        type ItemRow = DocumentHoldRow & {
          id: string
          document_id: string | null
          matched_transaction_id: string | null
          created_journal_entry_id: string | null
          created_supplier_invoice_id: string | null
          extracted_data: Record<string, unknown> | null
          extraction_skipped: boolean | null
          created_at: string
        }
        const rows = ((data ?? []) as ItemRow[]).map(withDocumentHold)

        // Items filed before match on arrival existed (or whose bank rows
        // came before it) were never checked: the newest few are checked
        // after this answer, at most one batch per company per cooldown, so
        // old items heal as the list is read, without a backfill. Their
        // writes reach the page as realtime changes and the next read shows
        // the proposals. Never part of this answer, never its failure.
        const neverCheckedIds = neverCheckedToCheck(rows as unknown as Parameters<typeof neverCheckedToCheck>[0], new Date())
        if (neverCheckedIds.length > 0) {
          try {
            after(() => checkNeverCheckedInboxItems(ctx.supabase, ctx.companyId, neverCheckedIds, extensionLog).then(() => undefined))
          } catch (err) {
            extensionLog.warn('inbox list never-checked items not scheduled', { err: err instanceof Error ? err.message : String(err) })
          }
        }

        // A receipt dropped into Dokument is routed here the moment the
        // classifier types it, before its reading has landed: the item was
        // created with none and stayed "Inte AI-tolkad" although the document
        // row got the reading seconds later (seen 2026-09-24). The document's
        // own reading stands in for the item's.
        //
        // The same read gives an open item whose reading came back empty its
        // document's stamp: when the AI provider could not take the call
        // (failed:provider_unavailable), reading_retry says whether the sweep
        // reads it again, so the Inkorg shows an outage as one instead of as
        // a document nobody read (2026-10-26).
        const unread = rows
          .filter(
            (r) =>
              r.document_id &&
              (r.extracted_data == null ||
                (r.extraction_skipped !== true &&
                  !r.created_supplier_invoice_id &&
                  !r.created_journal_entry_id &&
                  nothingRead(r.extracted_data as unknown as InkorgItem['extracted_data']))),
          )
          .map((r) => r.document_id as string)

        // The reads that need only the rows as stored, at once.
        const [bookedState, bankMatches, documents] = await Promise.all([
          resolveInboxBookedState(ctx.supabase, ctx.companyId, rows),
          // Match on arrival, for the whole list in a few reads (never one per
          // item): the bank row each open item looks already paid by, checked
          // again now, as the detail read below does. Read from the rows as
          // stored, before the document's reading stands in.
          readInboxBankMatches(ctx.supabase, ctx.companyId, rows as unknown as BankMatchItemRow[]).catch((err) => {
            extensionLog.warn('inbox list bank match read failed', { err: err instanceof Error ? err.message : String(err) })
            return new Map<string, BankMatch>()
          }),
          // In slices: the list is no longer capped, so the id list is not either.
          readInSlices<{ id: string; extracted_data: Record<string, unknown> | null; extraction_model: string | null }>(unread, (ids) =>
            ctx.supabase.from('document_attachments').select('id, extracted_data, extraction_model').in('id', ids),
          ),
        ])
        if (documents.error) {
          ctx.log.error('inbox document readings read failed', toError(documents.error))
          return NextResponse.json({ error: documents.error.message }, { status: 500 })
        }

        const items = rows.map((r) => ({
          ...r,
          matched_transaction_journal_entry_id: bookedState.get(r.id)?.journalEntryId ?? null,
          underlag_status: bookedState.get(r.id)?.underlag ?? null,
          bank_match: bankMatches.get(r.id) ?? null,
          reading_retry: null as ReadingRetry | null,
        }))

        if (unread.length > 0) {
          const readingOf = new Map(
            documents.data.filter((d) => d.extracted_data).map((d) => [d.id, d.extracted_data]),
          )
          const stampOf = new Map(documents.data.map((d) => [d.id, d.extraction_model]))
          const now = Date.now()
          for (const item of items) {
            if (!item.document_id) continue
            if (item.extracted_data == null && readingOf.has(item.document_id)) {
              item.extracted_data = readingOf.get(item.document_id) ?? null
              item.extraction_skipped = false
            }
            item.reading_retry = readingRetryOf(stampOf.get(item.document_id), item.created_at, now)
          }
        }

        // The reads that need the documents' readings standing in, at once.
        const [logos, pairings, knownCards] = await Promise.all([
          // The vendor's own icon, when the logo cron stored one (lib/vendor-logos): resolved from
          // the supplier as read and the sender, served from our bucket. No icon is no logo_url.
          vendorLogoUrls(
            items.map((i) => {
              const supplier = (i.extracted_data as { supplier?: { name?: unknown } } | null)?.supplier?.name
              const row = i as { email_from?: string | null; email_subject?: string | null }
              return {
                key: i.id,
                name: (typeof supplier === 'string' && supplier.trim()) || row.email_subject || null,
                emails: [row.email_from],
              }
            }),
          ),
          // An invoice and its receipt from the same arrival are one purchase
          // (lib/inkorg/pairs.ts): each row says which one it came with. An
          // invoice registered and still unpaid keeps its receipt with it, and
          // an open half whose other half is booked already is that booking's
          // companion, with its verifikat (lib/operations/inbox-pairings.ts).
          // A pairing that cannot be read is none: the rows stand alone.
          readInboxPairings(ctx.supabase, ctx.companyId, items as unknown as ListedItem[]).catch((err) => {
            extensionLog.warn('inbox list pairing read failed', { err: err instanceof Error ? err.message : String(err) })
            return new Map<string, InboxPairing>()
          }),
          // A card number read off a receipt is a reading, not a fact
          // (crm#1534): each row says whether it is one of the company's own
          // cards. A check that cannot be read is none known: the number shows
          // as read.
          readKnownCards(ctx.supabase, ctx.companyId, items.map((i) => readCardOf(i.extracted_data))).catch((err) => {
            extensionLog.warn('inbox list known cards read failed', { err: err instanceof Error ? err.message : String(err) })
            return new Set<string>()
          }),
        ])

        // A multi-page paper invoice photographed a page at a time is one
        // item per page: each open row names the others read as the same
        // supplier invoice, so it is registered once (lib/inkorg/same-invoice.ts).
        // An invoice booked through its receipt counts as handled for its copies.
        const sameInvoice = sameInvoiceItems(items as unknown as SameInvoiceItem[], {
          bookedPurchase: (id) => pairings.get(id)?.role === 'booked_companion',
        })
        // The same receipt or invoice that came in twice, through two doors or
        // two mails (lib/inkorg/same-purchase.ts): a copy of a purchase booked
        // already, or of an older one still open, is never asked about as a
        // purchase of its own. A half of an invoice and its receipt is the pair's.
        const samePurchase = samePurchaseItems(items as unknown as SamePurchaseItem[], {
          paired: (id) => {
            const role = pairings.get(id)?.role
            return role === 'invoice' || role === 'receipt'
          },
        })
        const isCopy = (id: string): boolean => !!sameInvoice.get(id)?.handled_item_id || !!samePurchase.get(id)

        // The company card each purchase was paid with, as its receipt (or the
        // receipt an invoice came with) reads it, when the company knows the
        // card as its own (lib/documents/bank-match/known-cards.ts); null for
        // no card, or one the company does not know.
        const companyCardOf = (i: (typeof items)[number]): string | null => {
          const own = readCardOf(i.extracted_data)
          if (own) return knownCards.has(own) ? own : null
          const pairing = pairings.get(i.id)
          if (pairing?.role !== 'invoice') return null
          const receipt = readCardOf(items.find((other) => other.id === pairing.receipt_item_id)?.extracted_data)
          return receipt && knownCards.has(receipt) ? receipt : null
        }

        // The company's payment accounts, for the card purchases below: read
        // beside the booked payments, which that step needs too, rather than after them.
        const paymentAccountsRead = items.some((i) => companyCardOf(i) !== null)
          ? readInkorgPaymentAccounts(ctx.supabase, ctx.companyId).catch(() => [])
          : null

        // An invoice or a receipt whose bank row is booked already, without
        // underlag (lib/inkorg/booked-payment.ts): read for the open items
        // nothing else answers yet (no bank-match proposal, no pair, no copy).
        // A read that fails is none: the items ask as before.
        // Beside it, the number of the verifikat each copy's purchase is on.
        const [bookedPayments, copyVouchers] = await Promise.all([
          readInboxBookedPayments(
            ctx.supabase,
            ctx.companyId,
            (items as unknown as Array<BookedPaymentItem & { card: string | null }>)
              .filter((i) => !bankMatches.has(i.id) && !pairings.has(i.id) && !isCopy(i.id))
              .map((i) => ({ ...i, card: companyCardOf(i as unknown as (typeof items)[number]) })),
          ).catch((err) => {
            extensionLog.warn('inbox list booked payments read failed', { err: err instanceof Error ? err.message : String(err) })
            return new Map<string, BookedPayment>()
          }),
          vouchersOfCopies(ctx.supabase, ctx.companyId, items, { invoices: sameInvoice, purchases: samePurchase }, extensionLog),
        ])
        const sameInvoiceOf = (id: string) => {
          const copy = sameInvoice.get(id)
          if (!copy) return null
          // An invoice booked through its receipt is on the receipt's verifikat.
          const companion = pairings.get(copy.handled_item_id ?? '')
          const throughReceipt = companion?.role === 'booked_companion' ? (companion.voucher ?? undefined) : undefined
          return { ...copy, handled_voucher: copyVouchers.get(copy.handled_item_id ?? '') ?? throughReceipt }
        }
        const samePurchaseOf = (id: string) => {
          const copy = samePurchase.get(id)
          return copy ? { ...copy, voucher: copyVouchers.get(copy.item_id) } : null
        }

        // A purchase paid with one of the company's own cards
        // (lib/inkorg/card-payment.ts): the company paid it, so the Inkorg asks
        // which bank row, never who paid. Read for the open purchases nothing
        // else answers yet; an invoice counts by the receipt it came with, the
        // receipt riding on it does not. A read that fails is none: the items
        // ask as before.
        const cardPurchases = items.flatMap((i) => {
          if (bankMatches.has(i.id) || bookedPayments.has(i.id) || isCopy(i.id)) return []
          const role = pairings.get(i.id)?.role
          if (role && role !== 'invoice') return []
          const card = companyCardOf(i)
          return card ? [{ ...(i as unknown as BookedPaymentItem), card }] : []
        })
        const cardPayments =
          cardPurchases.length === 0 || paymentAccountsRead === null
            ? new Map<string, CardPayment>()
            : await paymentAccountsRead
                .then((paymentAccounts) =>
                  readInboxCardPayments(ctx.supabase, ctx.companyId, cardPurchases, {
                    paymentAccounts,
                    // A row another document's proposal or booked payment names is never offered here too.
                    taken: new Set([...bankMatches.values(), ...bookedPayments.values()].map((paid) => paid.transaction_id)),
                  }),
                )
                .catch((err) => {
                  extensionLog.warn('inbox list card payments read failed', { err: err instanceof Error ? err.message : String(err) })
                  return new Map<string, CardPayment>()
                })

        const withLogos = items.map((i) => ({
          ...i,
          logo_url: logos.get(i.id) ?? null,
          pairing: pairings.get(i.id) ?? null,
          same_invoice: sameInvoiceOf(i.id),
          same_purchase: samePurchaseOf(i.id),
          booked_payment: bookedPayments.get(i.id) ?? null,
          card_payment: cardPayments.get(i.id) ?? null,
          payment_card_known: readCardKnown(i.extracted_data, knownCards),
        }))

        // arkiv_section: whether the Dokument section is open for this company, so the
        // "routed to the archive" line links there only when the link leads somewhere.
        const arkiv_section = isArkivSectionEnabled(ctx.companyId)
        // ?scope=inbox (the Inkorg): only the rows it shows, cut after every
        // reading above was worked out on the whole list, with the doors and
        // the mailbox provider it reads off the rest (lib/inkorg/items.ts
        // inboxScope). A company with years of booked underlag sent all of
        // them, with their readings, on every load and every change.
        if (url.searchParams.get('scope') === 'inbox') {
          const scoped = inboxScope(withLogos as unknown as InkorgItem[])
          return NextResponse.json({
            data: {
              items: scoped.items,
              count: scoped.items.length,
              doors: scoped.doors,
              mail_provider: scoped.mailProvider,
              arkiv_section,
            },
          })
        }
        return NextResponse.json({ data: { items: withLogos, count: withLogos.length, arkiv_section } })
      },
    },

    // ── Which invoice a credit note in the inbox credits ────
    // Issue #2980: a supplier's credit note is handled by crediting the
    // invoice it references (POST /api/supplier-invoices/:id/credit with the
    // inbox item), never registered as a payable. The rail asks here which
    // invoice that is; resolution rules in lib/supplier-invoices/credit-target.ts.
    {
      method: 'GET',
      path: '/items/:id/credit-target',
      handler: async (request: Request, ctx: ExtensionContext) => {
        const url = new URL(request.url)
        const id = url.searchParams.get('_id')
        if (!id) return NextResponse.json({ error: 'Missing id' }, { status: 400 })

        const { data: item, error } = await ctx.supabase
          .from('invoice_inbox_items')
          .select('id, kind_hint, matched_supplier_id, extracted_data, document_id')
          .eq('id', id)
          .eq('company_id', ctx.companyId)
          .maybeSingle()
        if (error) return sessionFailureResponse({ ok: false, code: 'UNKNOWN_ERROR', error }, extensionLog, ctx.requestId ?? '')
        if (!item) return sessionFailureResponse({ ok: false, code: 'INBOX_ITEM_NOT_FOUND' }, extensionLog, ctx.requestId ?? '')

        const row = item as {
          kind_hint: string | null
          matched_supplier_id: string | null
          extracted_data: Record<string, unknown> | null
          document_id: string | null
        }
        // Same stand-in as the item routes: the document's reading when the item has none.
        if (row.extracted_data == null && row.document_id) {
          const { data: doc } = await ctx.supabase.from('document_attachments').select('extracted_data').eq('id', row.document_id).eq('company_id', ctx.companyId).maybeSingle()
          row.extracted_data = (doc as { extracted_data?: Record<string, unknown> | null } | null)?.extracted_data ?? null
        }
        if (resolveInboxKind(row as InboxKindSource) !== 'credit_note') {
          return NextResponse.json({ data: { is_credit_note: false, credit_target: null } })
        }
        const creditTarget = await resolveInboxCreditTarget(ctx.supabase, ctx.companyId, row)
        const registersOwn = await canRegisterOwnCredit(ctx.supabase, ctx.companyId, row.extracted_data)
        // It may be this credit note, registered from another copy or by Kreditera on the invoice's page.
        const supplierId = creditTarget.supplier_id
        const registered = registersOwn && mayStandOnItsOwn(creditTarget) && supplierId
          ? (await findRegisteredCredits(ctx.supabase, ctx.companyId, { supplierId, number: null, total: creditTarget.credit_total, currency: 'SEK' })).sameAmount[0]
          : undefined
        return NextResponse.json({
          data: {
            is_credit_note: true,
            credit_target: creditTarget,
            registers_own: registersOwn,
            registered_credit: registered ? { id: registered.id, invoice_date: registered.invoice_date } : null,
          },
        })
      },
    },

    // ── Get single inbox item ───────────────────────────────
    {
      method: 'GET',
      path: '/items/:id',
      handler: async (request: Request, ctx: ExtensionContext) => {
        const url = new URL(request.url)
        const id = url.searchParams.get('_id')
        if (!id) return NextResponse.json({ error: 'Missing id' }, { status: 400 })

        // maybeSingle: an id that names no item of the company reads as no
        // row, where .single() made it an error answered as a 500.
        const { data: stored, error } = await ctx.supabase
          .from('invoice_inbox_items')
          .select(`*, ${INBOX_ITEM_DOCUMENT_HOLD}`)
          .eq('id', id)
          .eq('company_id', ctx.companyId)
          .maybeSingle()

        // 22P02: an id that is not a UUID, which Postgres refuses as one,
        // names no item either.
        if (error && error.code !== '22P02') {
          ctx.log.error('inbox item read failed', toError(error))
          return NextResponse.json({ error: error.message }, { status: 500 })
        }
        if (!stored) return sessionFailureResponse({ ok: false, code: 'INBOX_ITEM_NOT_FOUND' }, extensionLog, ctx.requestId ?? '')
        const data = withDocumentHold(stored as unknown as DocumentHoldRow) as Record<string, unknown>

        // Same enrichment as the list: the detail rail must not offer to
        // book a matched transaction that is already booked.
        const row = data as unknown as {
          id: string
          document_id: string | null
          matched_transaction_id: string | null
          created_journal_entry_id: string | null
          created_supplier_invoice_id: string | null
          extracted_data: Record<string, unknown> | null
          extraction_skipped: boolean | null
        }
        const bookedState = (await resolveInboxBookedState(ctx.supabase, ctx.companyId, [row])).get(row.id)
        const matchedTransactionJournalEntryId = bookedState?.journalEntryId ?? null
        const underlagStatus = bookedState?.underlag ?? null

        // ?include=reading: the one reading (lib/documents/reading), each
        // field with its source and evidence level. Read from the row as
        // stored, before the document's reading stands in below.
        let documentReading: DocumentReading | null = null
        if (url.searchParams.get('include') === 'reading') {
          try {
            documentReading = await loadDocumentReading(ctx.supabase, ctx.companyId, { item: { ...(data as unknown as ReadingItemRow) } }, peppolReader)
          } catch (err) {
            extensionLog.error('inbox item reading failed', toError(err), { inboxItemId: id })
            return NextResponse.json({ error: 'Kunde inte läsa underlagets fält' }, { status: 500 })
          }
        }

        // Match on arrival: the bank row it looks already paid by, checked
        // again now (lib/documents/inbox-bank-match.ts). A proposal, never a
        // booking; read from the row as stored, before the stand-in below.
        // An item the bank was never checked for is checked now, before the
        // read below, so the focus view opens with what the bank says. Once:
        // the check stamps bank_match_checked_at whatever it finds.
        if (neverChecked(data as unknown as Parameters<typeof neverChecked>[0])) {
          const checked = await checkNeverCheckedInboxItems(ctx.supabase, ctx.companyId, [id], extensionLog)
          if (checked.includes(id)) {
            const { data: fresh } = await ctx.supabase
              .from('invoice_inbox_items')
              .select('bank_match_transaction_id, bank_match_basis, bank_match_evidence_level, bank_match_checked_at, bank_match_source_key, bank_match_no_match_reason')
              .eq('id', id)
              .eq('company_id', ctx.companyId)
              .maybeSingle()
            if (fresh) Object.assign(data as Record<string, unknown>, fresh)
          }
        }

        let bankMatch: BankMatch | null = null
        try {
          bankMatch = await readInboxBankMatch(ctx.supabase, ctx.companyId, { ...(data as unknown as BankMatchItemRow) })
        } catch (err) {
          extensionLog.warn('inbox item bank match read failed', { inboxItemId: id, err: err instanceof Error ? err.message : String(err) })
        }
        // Why the bank check found none, while that still holds (the stored
        // column alone may be stale): read from the row as stored, too.
        const noMatchReason = bankMatch ? null : storedNoMatchReason({ ...(data as unknown as BankMatchItemRow) })

        // The same file on a posted verifikat already (lib/inkorg/same-file.ts):
        // the focus view offers to take this copy out. Only for an item still
        // waiting for its first decision; a failed read says nothing.
        let sameFileOnEntry: SameFileOnEntry | null = null
        const stage = itemStage({
          ...(data as StageFields),
          matched_transaction_journal_entry_id: matchedTransactionJournalEntryId,
          underlag_status: underlagStatus,
        })
        if (row.document_id && (stage === 'needs_action' || stage === 'error')) {
          try {
            sameFileOnEntry = await readSameFileOnEntry(ctx.supabase, ctx.companyId, row.document_id, releasedEntries)
          } catch (err) {
            extensionLog.warn('inbox item same file read failed', { inboxItemId: id, err: err instanceof Error ? err.message : String(err) })
          }
        }

        // Same stand-in as the list: the document's reading when the item has none.
        if (row.extracted_data == null && row.document_id) {
          const { data: doc } = await ctx.supabase.from('document_attachments').select('id, extracted_data').eq('id', row.document_id).maybeSingle()
          const reading = (doc as { extracted_data?: Record<string, unknown> | null } | null)?.extracted_data ?? null
          if (reading) {
            row.extracted_data = reading
            row.extraction_skipped = false
          }
        }

        // The purchase looks booked on a posted verifikat already, by hand or by
        // a card service (lib/inkorg/purchase-on-entry.ts): the focus view asks
        // whether it is that one. As for the same file, only before the first
        // decision, and a failed read says nothing.
        let purchaseOnEntry: PurchaseOnEntry | null = null
        if (!sameFileOnEntry && row.document_id && stage === 'needs_action') {
          try {
            purchaseOnEntry = await readPurchaseOnEntry(ctx.supabase, ctx.companyId, row, releasedEntries)
          } catch (err) {
            extensionLog.warn('inbox item booked purchase read failed', { inboxItemId: id, err: err instanceof Error ? err.message : String(err) })
          }
        }

        // What the underlag bought, computed at read time (null when ambiguous),
        // and what else the evidence points to for the picker.
        const purchaseCategory = await resolveInboxPurchaseCategoryChoices(ctx.supabase, ctx.companyId, row)
        // The accounts the invoice's words move (trängselskatt against
        // fordonsskatt): the supplier invoice editor fills its rows through it.
        const accountByWords = accountsMovedByInvoiceWords(
          readingLinesForWords(row.extracted_data),
          purchaseCategory.proposal?.code ?? null,
        )

        // As the list: whether the card number read off it is one of the company's own cards (crm#1534).
        let paymentCardKnown: boolean | null = null
        if (readCardOf(row.extracted_data)) {
          try {
            paymentCardKnown = readCardKnown(row.extracted_data, await readKnownCards(ctx.supabase, ctx.companyId, [readCardOf(row.extracted_data)]))
          } catch (err) {
            paymentCardKnown = false
            extensionLog.warn('inbox item known cards read failed', { inboxItemId: id, err: err instanceof Error ? err.message : String(err) })
          }
        }

        return NextResponse.json({
          data: {
            ...row,
            payment_card_known: paymentCardKnown,
            matched_transaction_journal_entry_id: matchedTransactionJournalEntryId,
            underlag_status: underlagStatus,
            purchase_category: purchaseCategory.proposal,
            purchase_category_alternatives: purchaseCategory.alternatives,
            account_by_words: accountByWords,
            bank_match: bankMatch,
            bank_match_no_match_reason: noMatchReason,
            same_file_on_entry: sameFileOnEntry,
            purchase_on_entry: purchaseOnEntry,
            ...(documentReading ? { reading: documentReading } : {}),
          },
        })
      },
    },

    // ── Update extracted_data fields (manual user edits) ────
    // Rules (merge, supplier-invoice lock, optimistic concurrency) live in
    // lib/documents/inbox-item-actions.ts, shared with the v1 operation
    // inbox-items.update-extracted-data.
    {
      method: 'PATCH',
      path: '/items/:id/fields',
      handler: async (request: Request, ctx: ExtensionContext) => {
        const url = new URL(request.url)
        const id = url.searchParams.get('_id')
        if (!id) return NextResponse.json({ error: 'Missing id' }, { status: 400 })

        let body: UpdateInboxItemFieldsInput
        try {
          const json = await request.json()
          body = UpdateInboxItemFieldsSchema.parse(json)
        } catch (err) {
          return NextResponse.json(
            { error: err instanceof Error ? err.message : 'Invalid request body' },
            { status: 400 }
          )
        }

        const outcome = await updateInboxItemFields(operationContext(ctx), id, body)
        if (!outcome.ok) return sessionFailureResponse(outcome, extensionLog, ctx.requestId ?? '')
        if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
        // A corrected amount, OCR or giro can pair another bank row, or none.
        await proposeBankMatchForInboxItem(ctx.supabase, ctx.companyId, id, extensionLog)
        // And it can change where the item belongs: the inflow sorter reads it again. Never throws.
        await sortInboxItem(ctx.supabase, ctx.companyId, id, extensionLog)
        return NextResponse.json({ data: outcome.data })
      },
    },

    // ── Set or clear the purchase category (a person's choice) ────
    // Rules in lib/documents/inbox-purchase-category.ts, shared with the v1
    // operation inbox-items.set-purchase-category. every_time makes it the
    // matched supplier's instruction ("varje gång"). Books nothing.
    {
      method: 'PUT',
      path: '/items/:id/purchase-category',
      // A viewer is refused by the dispatcher with a clear 403, not by RLS
      // matching zero rows.
      requireWrite: true,
      handler: async (request: Request, ctx: ExtensionContext) => {
        const url = new URL(request.url)
        const id = url.searchParams.get('_id')
        if (!id) return errorResponseFromCode('VALIDATION_ERROR', ctx.log, { requestId: ctx.requestId, reason: 'missing id' })

        const parsed = SetInboxPurchaseCategorySchema.safeParse(await request.json().catch(() => undefined))
        if (!parsed.success) {
          return errorResponseFromCode('VALIDATION_ERROR', ctx.log, { requestId: ctx.requestId, reason: 'invalid purchase category' })
        }

        const outcome = await setInboxItemPurchaseCategory(operationContext(ctx), id, parsed.data.code, {
          via: 'dashboard',
          everyTime: parsed.data.every_time,
        })
        if (!outcome.ok) return sessionFailureResponse(outcome, extensionLog, ctx.requestId ?? '')
        if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
        return NextResponse.json({ data: outcome.data })
      },
    },

    // ── Match a bank transaction to an inbox item ──────────
    // Sets invoice_inbox_items.matched_transaction_id. Used by the
    // TransactionMatchPicker dialog after the user picks a candidate from
    // the confidence-scored list. Rules in lib/documents/inbox-match.ts
    // (v1: inbox-items.match-transaction).
    {
      method: 'POST',
      path: '/items/:id/match-transaction',
      handler: async (request: Request, ctx: ExtensionContext) => {
        const url = new URL(request.url)
        const id = url.searchParams.get('_id')
        if (!id) return NextResponse.json({ error: 'Missing id' }, { status: 400 })

        let body: { transaction_id?: string; check_fit?: boolean; mismatch_reason?: string }
        try {
          body = await request.json()
        } catch {
          // Not JSON: a 400 before anything is read or written.
          return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
        }
        if (!body.transaction_id || typeof body.transaction_id !== 'string') {
          return NextResponse.json({ error: 'transaction_id required' }, { status: 400 })
        }

        // check_fit: the Inkorg's drop on a purchase, where the person never
        // sees the document's amount and seller next to the row (crm#1479);
        // mismatch_reason is their confirmation after DOC_ROW_MISMATCH. The
        // pickers that show both sides call without it.
        const outcome = await matchInboxItemTransaction(operationContext(ctx), id, body.transaction_id, {
          fitCheck: body.check_fit === true ? documentFitGate(ctx.supabase, ctx.companyId, body.mismatch_reason) : undefined,
        })
        if (!outcome.ok) return sessionFailureResponse(outcome, extensionLog, ctx.requestId ?? '')
        if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
        return NextResponse.json({ data: outcome.data })
      },
    },

    // ── Clear matched_transaction_id (user mistake / re-match) ────
    // Rules in lib/documents/inbox-item-actions.ts (v1:
    // inbox-items.unmatch-transaction).
    {
      method: 'POST',
      path: '/items/:id/unmatch-transaction',
      handler: async (request: Request, ctx: ExtensionContext) => {
        const url = new URL(request.url)
        const id = url.searchParams.get('_id')
        if (!id) return NextResponse.json({ error: 'Missing id' }, { status: 400 })

        const outcome = await unmatchInboxItemTransaction(operationContext(ctx), id)
        if (!outcome.ok) return sessionFailureResponse(outcome, extensionLog, ctx.requestId ?? '')
        if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
        // Open again: look in the bank for its payment.
        await proposeBankMatchForInboxItem(ctx.supabase, ctx.companyId, id, extensionLog)
        return NextResponse.json({ data: { id: outcome.data.id, matched_transaction_id: null } })
      },
    },

    // ── Retry extraction on a stored document ──────────────
    {
      method: 'POST',
      path: '/items/:id/retry-extraction',
      handler: async (request: Request, ctx: ExtensionContext) => {
        // Retry runs pdfjs extraction synchronously and is CPU-heavy; counts
        // against the same per-company quota as a fresh upload so an
        // attacker can't burn server CPU by repeatedly re-extracting one doc.
        const limit = await checkInboxUploadRateLimit(ctx.supabase, ctx.companyId)
        if (!limit.ok) {
          return NextResponse.json(
            {
              error:
                limit.scope === 'minute'
                  ? 'För många tolkningsförsök på kort tid. Försök igen om en stund.'
                  : 'Dagsgränsen för tolkningar är nådd. Försök igen imorgon.',
              retry_after: limit.retryAfterSec,
            },
            { status: 429, headers: { 'Retry-After': String(limit.retryAfterSec ?? 60) } },
          )
        }

        const url = new URL(request.url)
        const id = url.searchParams.get('_id')
        if (!id) return NextResponse.json({ error: 'Missing id' }, { status: 400 })

        const { data: item } = await ctx.supabase
          .from('invoice_inbox_items')
          .select('id, document_id, correlation_id, created_supplier_invoice_id, extracted_data, email_subject, email_received_at')
          .eq('id', id)
          .eq('company_id', ctx.companyId)
          .maybeSingle()

        if (!item) return NextResponse.json({ error: 'Inbox item not found' }, { status: 404 })
        if (item.created_supplier_invoice_id) {
          return NextResponse.json(
            { error: 'Redan bokfört, kan inte köra om tolkningen.' },
            { status: 409 },
          )
        }
        if (!item.document_id) {
          return NextResponse.json(
            { error: 'Ingen bilaga att tolka om.' },
            { status: 400 },
          )
        }

        // Paid-tier gate: retry is an explicit "run AI OCR now" action, so a
        // company without the `ai` capability is hard-blocked (403) rather than
        // silently emptied: there is nothing to retry without the entitlement.
        if (!(await hasCapability(ctx.supabase, ctx.companyId, CAPABILITY.ai))) {
          return capabilityBlockedResponse(CAPABILITY.ai)
        }

        if (await isSandboxCompany(ctx.supabase, ctx.companyId)) {
          return NextResponse.json(
            { error: 'AI-tolkning är inte tillgänglig i testmiljön.' },
            { status: 409 },
          )
        }

        const { data: doc } = await ctx.supabase
          .from('document_attachments')
          .select('storage_path, mime_type, file_name')
          .eq('id', item.document_id)
          .eq('company_id', ctx.companyId)
          .maybeSingle()

        // A row whose key is not inside the company has no file here (storage-key.ts).
        if (!doc || !isDocumentKeyOfCompany(doc.storage_path, ctx.companyId)) {
          return NextResponse.json({ error: 'Bilagan kunde inte hittas.' }, { status: 404 })
        }

        // Download via the service-role client: the storage SELECT policy
        // only covers the uploader's own folder, and inbox documents are
        // attributed to the company creator, so ctx.supabase (user-bound)
        // cannot read them for other members. The company-scoped row fetch
        // above is the authorization, and only a key inside the company is
        // read (storage-key.ts).
        const { blob, error: dlError } = await downloadDocumentObject(createServiceClient(), doc.storage_path, ctx.companyId)

        if (dlError || !blob) {
          console.error('[invoice-inbox/retry-extraction] download failed:', dlError)
          return NextResponse.json(
            { error: 'Kunde inte ladda ner bilagan.' },
            { status: 500 },
          )
        }

        try {
          const buffer = Buffer.from(await blob.arrayBuffer())
          const extraction = await extractAndMirror(item.document_id, {
            buffer,
            mimeType: doc.mime_type,
            fileName: doc.file_name,
            ownCompany: await fetchOwnCompanyIdentity(ctx.supabase, ctx.companyId),
            // Read again with the mail it came with, as on arrival (crm#1749).
            emailContext: { subject: item.email_subject ?? null, receivedAt: item.email_received_at ?? null },
          })
          // What a person decided is final: the new reading carries their
          // corrected fields and their purchase category.
          const extracted = keepPersonChoices(item.extracted_data, extraction.data)

          // Re-running the extraction has to re-run the match too, or the one
          // affordance the user reaches for when an item failed to auto-link
          // ("Tolka om") can never produce a link: this path rewrote
          // extracted_data and left matched_supplier_id untouched. Only a
          // positive match is written, so a supplier the user picked by hand
          // survives a retry that finds nothing.
          const matchedSupplierId = await matchSupplierId(
            ctx.supabase,
            ctx.companyId,
            extracted.supplier,
          )

          // Two literal payloads instead of one with a conditional spread:
          // the phantom-column guard can only check columns written as inline
          // object literals, and matched_supplier_id should be checkable.
          const { error: updateError } = matchedSupplierId
            ? await ctx.supabase
                .from('invoice_inbox_items')
                .update({
                  status: 'received',
                  error_message: null,
                  extracted_data: extracted as unknown as Record<string, unknown>,
                  // Retry is user-initiated and bypasses the page-count gate by
                  // design: the user explicitly opted into the slow path.
                  extraction_skipped: false,
                  matched_supplier_id: matchedSupplierId,
                })
                .eq('id', id)
                .eq('company_id', ctx.companyId)
            : await ctx.supabase
                .from('invoice_inbox_items')
                .update({
                  status: 'received',
                  error_message: null,
                  extracted_data: extracted as unknown as Record<string, unknown>,
                  extraction_skipped: false,
                })
                .eq('id', id)
                .eq('company_id', ctx.companyId)

          if (updateError) {
            ctx.log.error('inbox item extraction save failed', toError(updateError))
            return NextResponse.json({ error: updateError.message }, { status: 500 })
          }

          // extractAndMirror wrote the model's fresh reading onto the document;
          // a person's carried corrections follow it there, as after an edit.
          if (carriedPersonFields(item.extracted_data)) {
            await mirrorCorrectedReadingToDocument({
              documentId: item.document_id,
              companyId: ctx.companyId,
              reading: extracted as unknown as Record<string, unknown>,
            })
          }

          if (item.correlation_id) {
            try {
              await appendProcessingHistory({
                companyId: ctx.companyId,
                correlationId: item.correlation_id,
                aggregateType: 'Document',
                aggregateId: item.document_id,
                eventType: 'DocumentExtractionRetried',
                payload: {
                  inbox_item_id: id,
                  document_id: item.document_id,
                },
                actor: { type: 'user', id: ctx.userId },
                occurredAt: new Date(),
              })
            } catch (logErr) {
              console.error('[invoice-inbox/retry-extraction] history append failed:', logErr)
            }
          }

          // The new reading may be paid by another bank row, or by none.
          await proposeBankMatchForInboxItem(ctx.supabase, ctx.companyId, id, extensionLog)
          // And it may belong somewhere else: the inflow sorter reads it again. Never throws.
          await sortInboxItem(ctx.supabase, ctx.companyId, id, extensionLog)

          return NextResponse.json({ data: { extracted_data: extracted } })
        } catch (error) {
          console.error('[invoice-inbox/retry-extraction] extraction failed:', error)
          const message = error instanceof Error ? error.message : 'Tolkning misslyckades'
          await ctx.supabase
            .from('invoice_inbox_items')
            .update({ status: 'error', error_message: message })
            .eq('id', id)
            .eq('company_id', ctx.companyId)
          return NextResponse.json({ error: message }, { status: 500 })
        }
      },
    },

    // ── Get this company's inbox address ────────────────────
    {
      method: 'GET',
      path: '/inbox/address',
      handler: async (_request: Request, ctx: ExtensionContext) => {
        const domain = process.env.RESEND_INBOUND_DOMAIN
        if (!domain) {
          // An install without inbound email is a setting, not an outage: a
          // 503 here counted every page view as a server error. No address
          // exists and none can be created, so callers offer neither.
          return NextResponse.json({ data: { address: null, configured: false } })
        }

        try {
          const inbox = await getActiveInbox(ctx.supabase, ctx.companyId)
          if (!inbox) {
            return NextResponse.json({ error: 'No active inbox' }, { status: 404 })
          }
          // Read alongside, never a reason to fail the address: null when unread.
          const [previous, company] = await Promise.all([
            listPreviousInboxes(ctx.supabase, ctx.companyId).catch((error: unknown) => {
              ctx.log.warn('previous inbox addresses not read', { error: error instanceof Error ? error.message : String(error) })
              return null
            }),
            ctx.supabase.from('companies').select('name').eq('id', ctx.companyId).maybeSingle(),
          ])
          const companyName = (company.data as { name?: string } | null)?.name
          return NextResponse.json({
            data: {
              address: composeInboxAddress(inbox.local_part, domain),
              local_part: inbox.local_part,
              status: inbox.status,
              created_at: inbox.created_at,
              // A rename leaves the address alone (suppliers send to it): false
              // once it no longer carries the company's name (crm#1334).
              carries_company_name: companyName ? inboxAddressCarriesName(inbox.local_part, companyName) : null,
              // Earlier addresses a rename kept: they still receive.
              previous: previous?.map((localPart) => composeInboxAddress(localPart, domain)) ?? null,
            },
          })
        } catch (err) {
          ctx.log.error('inbox address read failed', toError(err))
          return NextResponse.json(
            { error: err instanceof Error ? err.message : 'Failed to load inbox' },
            { status: 500 }
          )
        }
      },
    },

    // ── Rotate inbox address (admin/owner only) ─────────────
    // No body: a new address, every old one stops (410). keep_previous: a new
    // address with the company's current name while the old one keeps
    // receiving (rename_company_inbox, crm#1334); refused with 409 when the
    // address already carries the name.
    {
      method: 'POST',
      path: '/inbox/rotate',
      handler: async (request: Request, ctx: ExtensionContext) => {
        const domain = process.env.RESEND_INBOUND_DOMAIN
        if (!domain) {
          return NextResponse.json({ error: 'RESEND_INBOUND_DOMAIN not configured' }, { status: 503 })
        }

        const raw = await request.text().catch(() => '')
        let body: unknown = {}
        if (raw.trim()) {
          try {
            body = JSON.parse(raw)
          } catch {
            // Not JSON: a 400 before the address is touched.
            return NextResponse.json({ error: 'Ogiltig begäran.' }, { status: 400 })
          }
        }
        const parsed = RotateInboxSchema.safeParse(body)
        if (!parsed.success) return NextResponse.json({ error: 'Ogiltig begäran.' }, { status: 400 })
        const keepPrevious = parsed.data.keep_previous === true

        const isAdmin = await isCompanyAdmin(ctx.supabase, ctx.userId, ctx.companyId)
        if (!isAdmin) return NextResponse.json({ error: 'Behörighet saknas.' }, { status: 403 })

        try {
          const newInbox = keepPrevious
            ? await renameCompanyInbox(ctx.supabase, ctx.companyId)
            : await rotateCompanyInbox(ctx.supabase, ctx.companyId)
          return NextResponse.json({
            data: {
              address: composeInboxAddress(newInbox.local_part, domain),
              local_part: newInbox.local_part,
              status: newInbox.status,
            },
          })
        } catch (err) {
          if (err instanceof InboxRenameRefused) {
            return err.reason === 'unchanged'
              ? NextResponse.json({ error: 'Inkorgsadressen har redan bolagets namn.' }, { status: 409 })
              : NextResponse.json({ error: 'Bolaget har ingen inkorgsadress att byta.' }, { status: 404 })
          }
          console.error('[invoice-inbox/inbox/rotate] Failed:', err)
          return NextResponse.json(
            { error: err instanceof Error ? err.message : 'Rotation failed' },
            { status: 500 }
          )
        }
      },
    },

    // ── Stop an earlier address (admin/owner only, crm#1209) ─
    // One address a rename kept stops receiving (410 from then on) and leaves
    // the list; what came in through it stays. The active address is never
    // stopped here: rotation is the tool for that.
    {
      method: 'POST',
      path: '/inbox/previous/stop',
      handler: async (request: Request, ctx: ExtensionContext) => {
        const parsed = await validateBody(request, StopPreviousInboxSchema)
        if (!parsed.success) return parsed.response

        const isAdmin = await isCompanyAdmin(ctx.supabase, ctx.userId, ctx.companyId)
        if (!isAdmin) return NextResponse.json({ error: 'Behörighet saknas.' }, { status: 403 })

        // The list shows full addresses; the row holds the part before the @.
        const address = parsed.data.address.toLowerCase()
        const at = address.lastIndexOf('@')
        const localPart = at === -1 ? address : address.slice(0, at)

        try {
          const stopped = await stopPreviousInbox(ctx.supabase, ctx.companyId, localPart)
          if (!stopped) {
            return NextResponse.json({ error: 'Adressen finns inte bland bolagets tidigare adresser.' }, { status: 404 })
          }
          return NextResponse.json({ data: { stopped: true } })
        } catch (err) {
          console.error('[invoice-inbox/inbox/previous/stop] Failed:', err)
          return NextResponse.json({ error: 'Adressen kunde inte stängas.' }, { status: 500 })
        }
      },
    },

    // ── Resend Inbound webhook (Svix-signed, no user auth) ──
    {
      method: 'POST',
      path: '/inbound',
      skipAuth: true,
      handler: async (request: Request) => {
        const domain = process.env.RESEND_INBOUND_DOMAIN
        if (!domain) {
          console.error('[invoice-inbox/inbound] RESEND_INBOUND_DOMAIN not configured')
          return NextResponse.json({ error: 'Inbound not configured' }, { status: 503 })
        }

        const rawBody = await request.text()

        let event
        try {
          event = verifyInboundWebhook(rawBody, request.headers)
        } catch (err) {
          if (err instanceof ResendSignatureError) {
            return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
          }
          console.error('[invoice-inbox/inbound] Verification error:', err)
          return NextResponse.json({ error: 'Verification failed' }, { status: 500 })
        }

        if (!isEmailReceivedEvent(event)) {
          return NextResponse.json({ data: { ignored: event.type } }, { status: 200 })
        }

        const { email_id, to, from, subject, message_id, created_at } = event.data

        const serviceSupabase = createServiceRoleClient(
          process.env.NEXT_PUBLIC_SUPABASE_URL!,
          process.env.SUPABASE_SERVICE_ROLE_KEY!
        )

        // Recipient → company resolution. Every shared-domain recipient is
        // read (#2181): one mail can name the same inbox under two tags, or
        // two inboxes at once, and reading only the first lost the rest with
        // no trace.
        const targets: ReceivedMailRouting[] = []
        let sharedInboxStatus: string | null = null
        let localPart: string | null = null

        const sharedRecipients = extractSharedRecipientsForDomain(inboundRecipients(event.data), domain)
        for (const group of groupSharedRecipientsByInbox(sharedRecipients)) {
          localPart ??= group.localPart
          let addressed: AddressedInbox | null
          try {
            addressed = await findAddressedInbox(serviceSupabase, group)
          } catch (err) {
            // Nothing is known of the address: read as unknown, a mail to two
            // inboxes was filed for the one and lost for the other. Resend
            // delivers it again.
            console.error('[invoice-inbox/inbound] Inbox lookup failed:', err instanceof Error ? err.message : String(err))
            return NextResponse.json({ error: 'Inbox lookup failed' }, { status: 500 })
          }
          if (!addressed) continue
          const { inbox, tags } = addressed
          if (addressed.misspelt) {
            console.warn('[invoice-inbox/inbound] Misspelt address read as the inbox it can only mean', { inboxId: inbox.id })
          }
          // The active address, or an earlier one a rename kept (crm#1334).
          if (!inboxReceivesMail(inbox.status)) {
            sharedInboxStatus ??= inbox.status
            continue
          }
          // Two receiving addresses of one company (old and new, or one under
          // two tags) file once.
          if (targets.some((t) => t.companyId === inbox.company_id)) continue
          // Sender-declared kind from the +lev / +ver tag. Set only from the
          // addresses that resolved this company: a tag on an unknown or
          // retired shared address must not ride along. Contradicting tags on
          // one mail resolve to no hint.
          const { kindHint, conflict } = resolveKindHintForTags(tags)
          const { known, unknownCount } = splitKnownInboxTags(tags)
          targets.push({
            companyId: inbox.company_id,
            inboxId: inbox.id,
            tags: known,
            unknownTagCount: unknownCount,
            kindHint,
            tagConflict: conflict,
          })
        }

        // Fan-out cap: the first targets in recipient order are processed,
        // the rest only recorded (below), never downloaded or extracted.
        const deferredTargets = targets.splice(MAX_INBOUND_TARGETS_PER_EMAIL)
        if (deferredTargets.length > 0) {
          console.warn('[invoice-inbox/inbound] Recipient fan-out capped', {
            addressed: targets.length + deferredTargets.length,
            processed: targets.length,
          })
        }

        if (targets.length === 0) {
          // Preserve the pre-custom-domain status semantics: 410 for a
          // deprecated/blocked shared address, 404 otherwise.
          if (sharedInboxStatus && sharedInboxStatus !== 'active') {
            return NextResponse.json({ error: 'Address no longer active' }, { status: 410 })
          }
          if (localPart === null) {
            // No recipient on our inbox domain: Resend sends every mail the
            // account receives here, those of its other domains included.
            // Acknowledged, since a refusal is delivered again for hours and
            // the answer never changes. A delivery Resend named no address for
            // may have been ours: that one is a warning.
            const receivedFor = event.data.received_for?.length ?? 0
            console[receivedFor > 0 ? 'info' : 'warn']('[invoice-inbox/inbound] No recipient on the inbox domain', { domain, receivedFor })
            return NextResponse.json({ data: { ignored: 'no_inbox_recipient' } })
          }
          console.warn('[invoice-inbox/inbound] No inbox has the address', { domain })
          return NextResponse.json({ error: 'Address not found' }, { status: 404 })
        }

        const owners = new Map<string, string>()
        for (const target of targets) {
          const { data: company } = await serviceSupabase
            .from('companies')
            .select('created_by')
            .eq('id', target.companyId)
            .single()

          if (!company?.created_by) {
            console.error('[invoice-inbox/inbound] Company has no created_by', target.companyId)
            return NextResponse.json({ error: 'Company owner missing' }, { status: 500 })
          }
          owners.set(target.companyId, company.created_by)
        }

        let fullEmail
        try {
          fullEmail = await fetchReceivingEmail(email_id)
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          console.error('[invoice-inbox/inbound] Failed to fetch received email:', err)
          return NextResponse.json({ error: `Fetch failed: ${message}` }, { status: 500 })
        }

        // What the mail becomes for each company: lib/file-received-mail.ts,
        // the same for every mail door. Resend redelivers a mail it is
        // handed back while the mail is young.
        const filed = await fileReceivedMail(serviceSupabase, {
          mail: receivedMailFromResend({ email_id, from, to, subject, message_id, created_at }, fullEmail),
          dedupeKey: email_id,
          door: RESEND_INBOUND_DOOR,
          targets: targets.map((target) => ({ ...target, userId: owners.get(target.companyId)! })),
          notProcessed: deferredTargets,
          mayHandBack: () => mayRedeliverOverMinuteCap(created_at),
        })
        if (filed.handedBack) {
          const { retryAfterSec } = filed
          console.warn('[invoice-inbox/inbound] Minute cap reached, asking Resend to redeliver', {
            targets: targets.length,
            retryAfterSec,
          })
          return NextResponse.json(
            { error: 'Rate limited', data: { reason: 'rate_limited_redelivery', retry_after: retryAfterSec } },
            { status: 429, headers: { 'Retry-After': String(retryAfterSec) } },
          )
        }
        const outcomes = filed.filings

        if (outcomes.length === 1 && deferredTargets.length === 0) {
          const { processed, reason, inbox_item_id, results } = outcomes[0]
          return NextResponse.json({
            data: {
              processed,
              ...(reason ? { reason } : {}),
              ...(inbox_item_id ? { inbox_item_id } : {}),
              ...(results ? { results } : {}),
            },
          })
        }
        return NextResponse.json({
          data: {
            processed: outcomes.reduce((sum, outcome) => sum + outcome.processed, 0),
            targets: outcomes.map((outcome) => ({
              company_id: outcome.companyId,
              processed: outcome.processed,
              ...(outcome.reason ? { reason: outcome.reason } : {}),
              ...(outcome.inbox_item_id ? { inbox_item_id: outcome.inbox_item_id } : {}),
              ...(outcome.results ? { results: outcome.results } : {}),
            })),
            ...(deferredTargets.length > 0
              ? { deferred: deferredTargets.map((t) => ({ company_id: t.companyId, reason: 'fan_out_capped' })) }
              : {}),
          },
        })
      },
    },

    // ── Received-mail history (#2181) ─────────────────────────
    // One row per mail and inbox from the InboundMailReceived events the
    // webhook appends, so a user can tell "never arrived" from "arrived
    // and was rejected" or "arrived and is hidden by a filter". Sender and
    // subject are not in the payload (see the webhook); the filed item ids
    // are, which is what the panel links to. The read is
    // readInboundMailHistory, which the v1 and MCP door
    // (inbox-items.list-inbound-mail) reads too.
    {
      method: 'GET',
      path: '/inbound-history',
      handler: async (request: Request, ctx: ExtensionContext) => {
        const url = new URL(request.url)
        const rawDays = url.searchParams.get('days')
        // 30 days covers "the mail I sent last week"; the hard cap keeps the query bounded.
        const days = rawDays === null ? INBOUND_MAIL_HISTORY_DEFAULT_DAYS : Number(rawDays)
        if (!Number.isInteger(days) || days < 1 || days > INBOUND_MAIL_HISTORY_MAX_DAYS) {
          return NextResponse.json(
            { error: `days must be an integer between 1 and ${INBOUND_MAIL_HISTORY_MAX_DAYS}` },
            { status: 400 }
          )
        }
        try {
          const history = await readInboundMailHistory(ctx.supabase, ctx.companyId, days)
          // A saved mail's row says whether the reader uploaded it.
          const mails = history.mails.map((mail) =>
            mail.uploaded_by ? { ...mail, uploaded_by_you: mail.uploaded_by === ctx.userId } : mail,
          )
          return NextResponse.json({ data: { ...history, mails } })
        } catch (error) {
          ctx.log.error('inbound mail history read failed', toError(error))
          const message = (error as { message?: string } | null)?.message ?? String(error)
          return NextResponse.json({ error: message }, { status: 500 })
        }
      },
    },

    // ── Delete inbox item ──────────────────────────────────
    // Rules in lib/documents/inbox-item-actions.ts (v1: inbox-items.delete).
    {
      method: 'DELETE',
      path: '/items/:id',
      handler: async (request: Request, ctx: ExtensionContext) => {
        const url = new URL(request.url)
        const id = url.searchParams.get('_id')
        if (!id) return NextResponse.json({ error: 'Missing id' }, { status: 400 })

        const outcome = await deleteInboxItem(operationContext(ctx), id)
        if (!outcome.ok) return sessionFailureResponse(outcome, extensionLog, ctx.requestId ?? '')
        if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
        return NextResponse.json({ data: { id, deleted: true } })
      },
    },

    // ── Convert inbox item to supplier invoice ─────────────
    // Rules in lib/operations/inbox-convert.ts, shared with the v1 operation
    // inbox-items.convert-to-supplier-invoice.
    {
      method: 'POST',
      path: '/items/:id/convert',
      handler: async (request: Request, ctx: ExtensionContext) => {
        const url = new URL(request.url)
        const id = url.searchParams.get('_id')
        if (!id) return NextResponse.json({ error: 'Missing id' }, { status: 400 })

        let body: ReturnType<typeof CreateSupplierInvoiceSchema.parse>
        let ownCredit: boolean
        try {
          const json = await request.json()
          body = CreateSupplierInvoiceSchema.parse(json)
          // The editor's own flag: no field of a supplier invoice, so it is not in the shared schema.
          ownCredit = z.object({ own_credit: z.boolean().optional() }).parse(json).own_credit === true
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Invalid request body'
          return NextResponse.json({ error: message }, { status: 400 })
        }

        const outcome = await convertInboxItemToSupplierInvoice(operationContext(ctx), id, body, {
          emit: (event) => ctx.emit(event),
          ownCredit,
        })
        if (!outcome.ok) return sessionFailureResponse(outcome, extensionLog, ctx.requestId ?? '')
        if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
        return NextResponse.json({
          data: {
            ...outcome.data.invoice,
            items: outcome.data.items,
            registration_journal_entry_id: outcome.data.registration_journal_entry_id,
            inbox_item_id: outcome.data.inbox_item_id,
          },
          // A non-blocking note, e.g. bank details the supplier card lacks (lib/payments/payee-alerts.ts).
          ...(outcome.warnings?.length ? { warnings: outcome.warnings.map((w) => ({ code: w.code, message: w.message_sv, message_en: w.message_en })) } : {}),
        })
      },
    },

    // ── Book inbox item directly as a manual journal entry ─
    // For kontantmetoden users (and ad-hoc receipts): bypasses the
    // supplier-invoice flow entirely. Optionally links to a bank
    // transaction; otherwise produces a standalone verifikation
    // (e.g. private outlay, cash receipt). The source document is
    // attached to the new entry per BFL 5 kap. 6§.
    {
      method: 'POST',
      path: '/items/:id/book-direct',
      handler: async (request: Request, ctx: ExtensionContext) => {
        const url = new URL(request.url)
        const id = url.searchParams.get('_id')
        if (!id) return NextResponse.json({ error: 'Missing id' }, { status: 400 })

        let body: z.infer<typeof BookInboxItemDirectlySchema>
        try {
          const json = await request.json()
          body = BookInboxItemDirectlySchema.parse(json)
        } catch (err) {
          return NextResponse.json(
            { error: err instanceof Error ? err.message : 'Invalid request body' },
            { status: 400 }
          )
        }

        // Rules in lib/operations/inbox-book-direct.ts, shared with the
        // Inkorg's one click (POST /api/inkorg/items/:id/book).
        const outcome = await bookInboxItemDirectly(
          { ...operationContext(ctx), requestId: ctx.requestId },
          id,
          body,
        )
        if (!outcome.ok) return outcome.response

        return NextResponse.json({
          data: {
            journal_entry: outcome.journalEntry,
            inbox_item_id: id,
            transaction_id: outcome.transactionId,
          },
        })
      },
    },

    // ── Bulk-book selected inbox items (Modell B) ─────────────
    // "Bokför valda" in the Underlag selection bar. Each selected item is
    // booked against its matched bank transaction (which already carries the
    // SEK amount) using one shared category + VAT treatment: individual
    // verifikat, not a samlingsverifikation. Unmatched / already-booked /
    // supplier-invoice-linked items are skipped, not errored, so the batch is
    // resilient. Reuses the same categorize core as the single-item agent flow,
    // so reverse-charge moms on foreign services is handled correctly.
    //
    // An underlag whose booking changes the underlag for a momsdeklaration
    // already filed is held back (skipped, reason filed_vat_period, with the
    // warning) until the same items come back with confirm_filed_vat_period:
    // the dialog asks once for all of them
    // (lib/transactions/filed-vat-categorize.ts).
    {
      method: 'POST',
      path: '/items/bulk-book',
      handler: async (request: Request, ctx: ExtensionContext) => {
        let body: z.infer<typeof DashboardBulkBookInboxSchema>
        try {
          const json = await request.json()
          body = DashboardBulkBookInboxSchema.parse(json)
        } catch (err) {
          return NextResponse.json(
            { error: err instanceof Error ? err.message : 'Invalid request body' },
            { status: 400 }
          )
        }

        const { confirm_filed_vat_period: confirmedFiledVat, ...booking } = body
        const bulkLog = createLogger('invoice-inbox.bulk-book')
        const { booked, skipped } = await bulkBookMatchedInboxItems(
          ctx.supabase,
          ctx.userId,
          ctx.companyId,
          booking,
          {
            filedVat: {
              confirmed: confirmedFiledVat === true,
              ask: (transactionId, input, options) =>
                filedPeriodCategorizeWarning(ctx.supabase, ctx.userId, ctx.companyId, transactionId, input, {
                  ...options,
                  subject: 'booking',
                  log: bulkLog,
                }),
              record: (journalEntryId, warning) =>
                recordVoucherWarningsAcknowledged({
                  companyId: ctx.companyId,
                  userId: ctx.userId,
                  journalEntryId,
                  warnings: [warning],
                  door: 'dashboard_inbox_bulk_book',
                  log: bulkLog,
                }),
            },
          },
        )

        return NextResponse.json({
          data: {
            booked_count: booked.length,
            skipped_count: skipped.length,
            booked,
            skipped,
          },
        })
      },
    },

    // ── What this underlag would be booked as ─────────────────────
    //
    // Read-only. Nothing here writes, and nothing here is authoritative: the
    // answer is a suggestion the user approves, edits or ignores, and the
    // actual posting still goes through book-direct → the posting port.
    //
    // Derived on demand rather than stored on the row, so it cannot go stale
    // against a corrected amount, a re-matched transaction or a template the
    // company taught itself yesterday. The receipt hunt deliberately does not
    // compute it: the nightly run is already at its time ceiling, and a
    // proposal nobody opens is wasted work.
    //
    // The lines come from buildTransactionEntryLines, the same function the
    // commit path and the pending-operations preview use, so what is shown
    // here cannot drift from what gets posted.
    {
      method: 'POST',
      path: '/items/:id/suggest-booking',
      // Computes a proposal from reads only; nothing is written.
      viewerMay: true,
      handler: async (request: Request, ctx: ExtensionContext) => {
        const url = new URL(request.url)
        const id = url.searchParams.get('_id')
        if (!id) return NextResponse.json({ error: 'Missing id' }, { status: 400 })

        // A dropped `error` here would report a missing column or a lagging
        // migration as "Posten hittades inte", pointing the user at their
        // document instead of at the database.
        const { data: item, error: itemError } = await ctx.supabase
          .from('invoice_inbox_items')
          .select('id, matched_transaction_id, created_journal_entry_id, created_supplier_invoice_id')
          .eq('id', id)
          .eq('company_id', ctx.companyId)
          .maybeSingle()

        // 22P02: an id that is not a UUID names no item (as GET /items/:id).
        if (itemError && itemError.code !== '22P02') {
          ctx.log.error('suggest-booking: inbox lookup failed', { itemId: id, error: itemError.message })
          return NextResponse.json({ error: 'Kunde inte hämta posten' }, { status: 500 })
        }
        if (!item) return NextResponse.json({ error: 'Posten hittades inte' }, { status: 404 })

        // Already resolved: there is nothing left to propose, and showing a
        // suggestion beside a posted verifikat invites double-booking.
        if (item.created_journal_entry_id || item.created_supplier_invoice_id) {
          return NextResponse.json({
            data: { source: 'already_booked' as const, lines: [], confidence: null },
          })
        }

        if (!item.matched_transaction_id) {
          // Without a transaction there is no amount we trust, no settlement
          // account and no learned counterparty. The honest answer is that we
          // cannot propose one yet; the UI asks the user to match first.
          return NextResponse.json({
            data: { source: 'no_transaction' as const, lines: [], confidence: null },
          })
        }

        // The transaction is queried explicitly by company even though RLS
        // would narrow it: service-role paths have none, and the filter is the
        // defense-in-depth this repo mandates.
        const { data: tx, error: txError } = await ctx.supabase
          .from('transactions')
          .select('*')
          .eq('id', item.matched_transaction_id)
          .eq('company_id', ctx.companyId)
          .maybeSingle()

        if (txError) {
          ctx.log.error('suggest-booking: transaction lookup failed', {
            itemId: id,
            error: txError.message,
          })
          return NextResponse.json({ error: 'Kunde inte läsa transaktionen' }, { status: 500 })
        }
        if (!tx) {
          return NextResponse.json({ error: 'Transaktionen hittades inte' }, { status: 404 })
        }

        // The inbox row is not the only way a purchase gets booked. Booking the
        // bank line from Transaktioner, from bulk-book or over MCP stamps the
        // transaction and leaves invoice_inbox_items.created_journal_entry_id
        // null, so trusting the inbox row alone proposes a second verifikat for
        // money that already has one.
        if ((tx as Transaction).journal_entry_id) {
          return NextResponse.json({
            data: { source: 'already_booked' as const, lines: [], confidence: null },
          })
        }

        // Everything an empty proposal can still say about the matched bank
        // row: the amount in kronor and the day the money moved. Without it
        // the manual-booking dialog opened with nothing at all (the regression
        // behind "beloppet följer inte med längre"), which on a foreign
        // invoice left the user with no kronor figure anywhere.
        const txSekSigned = resolveSekAmountOrNull(
          (tx as Transaction).amount,
          (tx as Transaction).amount_sek,
          (tx as Transaction).currency,
          (tx as Transaction).exchange_rate,
        )
        const txSummary =
          txSekSigned != null
            ? {
                amount_sek: roundOre(txSekSigned),
                date: (tx as Transaction).date,
              }
            : null
        const emptyProposalExtras = (settlementAccount: string) => ({
          entry_date: (tx as Transaction).date,
          transaction: txSummary,
          fallback_lines: buildFallbackKonteringLines(tx as Transaction, settlementAccount),
        })

        try {
          const { data: settings } = await ctx.supabase
            .from('company_settings')
            .select('entity_type, vat_registered')
            .eq('company_id', ctx.companyId)
            .maybeSingle()
          // Resolved, never defaulted: a guessed form proposes the wrong
          // owner account (2013 vs 2893 vs 2890) and the wrong course
          // account (6991 vs 7610).
          const entityType: EntityType = await resolveCompanyEntityType(
            ctx.supabase,
            ctx.companyId,
            settings?.entity_type,
          )

          const settlementAccount = await resolveSettlementAccount(
            ctx.supabase,
            ctx.companyId,
            (tx as Transaction).cash_account_id,
            createLogger('invoice-inbox.suggest-booking'),
            (tx as Transaction).currency,
          )
          // evaluateMappingRules applies the settlement account itself on every
          // return path. Applying it again rewrote a legitimate 1930 leg, which
          // on an own-account transfer collapsed both sides onto one account.
          // A non-registered company is proposed no moms line either
          // (lib/bookkeeping/vat-registration.ts); the flag is passed as loaded.
          const mapping = await evaluateMappingRules(
            ctx.supabase,
            ctx.companyId,
            tx as Transaction,
            entityType,
            settlementAccount,
            settings?.vat_registered ?? null,
          )

          // getDefaultResult is the engine's way of saying it has nothing: a
          // 6991 placeholder at confidence 0.1. Rendering that as a proposal
          // dresses "no idea" up as an answer, so it is reported as no_mapping,
          // which is what the empty branch was always meant to cover.
          const isPlaceholder =
            !mapping.rule && !mapping.template_id && mapping.confidence <= 0.1
          if (isPlaceholder || !mapping.debit_account || !mapping.credit_account) {
            return NextResponse.json({
              data: {
                source: 'no_mapping' as const,
                lines: [],
                confidence: mapping.confidence ?? null,
                ...emptyProposalExtras(settlementAccount),
              },
            })
          }

          // mapping-engine's rule branch computes VAT from the transaction's own
          // currency while every other line is built in SEK (see the NOTE at
          // buildResult). On a non-SEK row that understates ingående moms by the
          // exchange rate: 100 EUR at 11.5 shows 20 kr of moms instead of 230.
          // The entry still balances, so nothing downstream catches it. Until
          // that is fixed in the engine, this surface does not render it: a
          // wrong number one click from the ledger is worse than no number.
          const sekAmount = (tx as Transaction).amount_sek
          const isForeign =
            (tx as Transaction).currency !== 'SEK' &&
            sekAmount != null &&
            Math.abs(sekAmount) !== Math.abs((tx as Transaction).amount)
          if (mapping.rule && isForeign) {
            ctx.log.info('suggest-booking: withheld a rule-branch proposal on a foreign-currency row', {
              itemId: id,
              currency: (tx as Transaction).currency,
            })
            return NextResponse.json({
              data: {
                source: 'currency_unsupported' as const,
                lines: [],
                confidence: null,
                ...emptyProposalExtras(settlementAccount),
              },
            })
          }

          // A line's bag is part of what would be posted: a multi-line
          // template tags its business lines one by one, which the
          // top-level `dimensions` below cannot express.
          const lines = buildTransactionEntryLines(tx as Transaction, mapping).map((l) => ({
            account_number: l.account_number,
            debit_amount: l.debit_amount,
            credit_amount: l.credit_amount,
            description: l.line_description ?? '',
            ...(l.dimensions ? { dimensions: l.dimensions } : {}),
          }))

          return NextResponse.json({
            data: {
              // template_id marks a static library template; a learned
              // counterparty template sets neither field. Reading it the other
              // way round labelled the konteringskarta's most trusted match
              // 'default', the same word the 6991 placeholder gets.
              source: mapping.rule
                ? ('mapping_rule' as const)
                : mapping.template_id
                  ? ('booking_template' as const)
                  : ('counterparty_template' as const),
              lines,
              // Everything below is what the "Varför så här?" fold reads. It
              // already existed on MappingResult and nothing rendered it.
              confidence: mapping.confidence,
              requires_review: mapping.requires_review,
              direction_mismatch: mapping.direction_mismatch ?? false,
              risk_level: mapping.risk_level,
              description: mapping.description,
              rule_name: mapping.rule?.rule_name ?? null,
              template_id: mapping.template_id ?? null,
              dimensions: mapping.dimensions ?? null,
              // The day the money moved, not the day printed on the document:
              // it is what decides the period the entry lands in.
              entry_date: (tx as Transaction).date,
            },
          })
        } catch (err) {
          ctx.log.warn('suggest-booking failed', {
            itemId: id,
            error: err instanceof Error ? err.message : String(err),
          })
          // A suggestion that cannot be produced is not an error the user did
          // anything about: fall back to the empty proposal and let them book
          // by hand. The settlement account may be what threw, so the skeleton
          // uses the 1930 default rather than the resolved account here.
          return NextResponse.json({
            data: {
              source: 'no_mapping' as const,
              lines: [],
              confidence: null,
              ...emptyProposalExtras('1930'),
            },
          })
        }
      },
    },

    // ── Purchases still missing their underlag ────────────────────
    //
    // The page has always listed documents, so a purchase with no document at
    // all could not appear on it. That is exactly the gap the receipt hunt
    // exists to close, and the half a user can act on: fetch the invoice from
    // the supplier's portal, or ask whoever made the purchase.
    //
    // Read-only. The predicate is shared with the hunt so the page and the
    // nightly run cannot disagree about what "missing its receipt" means.
    {
      method: 'GET',
      path: '/purchases',
      handler: async (_request: Request, ctx: ExtensionContext) => {
        try {
          const [purchases, companyPortals, cashAccounts] = await Promise.all([
            fetchPurchasesWithoutUnderlag(ctx.supabase, ctx.companyId),
            readCompanyPortals(ctx.supabase, ctx.companyId),
            ctx.supabase.from('cash_accounts').select('id, name').eq('company_id', ctx.companyId),
          ])
          // The names only label the rows: a failed read leaves them off and
          // the list stands.
          if (cashAccounts.error) {
            ctx.log.warn('cash account names could not be read', { error: cashAccounts.error.message })
          }
          // A row says which account the money left: "Anna 7 000 kr" alone
          // reads as a purchase, while "Bankkonto 1930" beside it says it is a
          // transfer out of the company's own bank account.
          const accountNames = new Map((cashAccounts.data ?? []).map((a) => [a.id as string, a.name as string]))
          const logos = await vendorLogoUrls(
            purchases.map((p) => ({ key: p.id, name: p.merchant_name || p.description, texts: [p.description] })),
          )

          return NextResponse.json({
            data: {
              count: purchases.length,
              purchases: purchases.map((p) => {
                // Where the invoice lives, when the supplier does not send one:
                // the company's own portal for the supplier first, then the
                // directory. Null for salary and tax, which have no invoice to
                // fetch: a link there would be worse than silence.
                const portal = resolvePortal(companyPortals, p.merchant_name || p.description)
                return {
                  id: p.id,
                  date: p.date,
                  description: p.description,
                  merchant_name: p.merchant_name,
                  amount: p.amount,
                  currency: p.currency,
                  amount_sek: p.amount_sek,
                  portal,
                  logo_url: logos.get(p.id) ?? null,
                  account: p.cash_account_id ? (accountNames.get(p.cash_account_id) ?? null) : null,
                }
              }),
            },
          })
        } catch (err) {
          ctx.log.error('purchases lookup failed', {
            error: err instanceof Error ? err.message : String(err),
          })
          return NextResponse.json({ error: 'Kunde inte hämta köpen' }, { status: 500 })
        }
      },
    },
  ],
}

// Re-export the extraction shape for tests / consumers.
export type { InvoiceExtractionResult }
