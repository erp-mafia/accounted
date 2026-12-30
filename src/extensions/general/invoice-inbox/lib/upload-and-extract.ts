import { after } from 'next/server'
import { uploadDocument } from '@/lib/core/documents/document-service'
import { INBOX_UPLOAD_TYPES } from '@/lib/documents/upload-types'
import { extractInvoiceFields, emptyResult, fetchOwnCompanyIdentity } from '@/lib/documents/inbox-extraction/extract-invoice-fields'
import type { ExtractionEmailContext } from '@/lib/documents/inbox-extraction/email-date-context'
import { mirrorExtractionToDocument } from '@/lib/documents/inbox-extraction/mirror-extraction'
import type { ExtractionFailure } from '@/lib/documents/inbox-extraction/extraction-failure'
import { dbError } from '@/lib/errors/db-error'
import { keepStoredPersonChoices } from '@/lib/documents/person-corrections'
import { mirrorCorrectedReadingToDocument } from '@/lib/documents/reading-correction'
import type { InboxKindHint } from './resend-inbound'
import { getAiStatus } from '@/lib/ai'
import { hasCapability } from '@/lib/entitlements/has-capability'
import { CAPABILITY } from '@/lib/entitlements/keys'
import { appendProcessingHistory } from '@/lib/processing-history/append'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { putInUnderlagByAPerson, routeClassifiedDocument, VOUCHER_TYPES } from './route-from-arkiv'
import { matchSupplierId } from '@/lib/suppliers/match-supplier'
import { proposeBankMatchForInboxItem } from '@/lib/operations/inbox-bank-match'
import { sortInboxItem } from '@/lib/operations/inbox-sort'
import { placeOnArrival, type FileIntoCompany } from './place-mailbox-item'
import { proposeSupplierInvoiceForInboxItem } from '@/lib/operations/inbox-supplier-invoice-proposal'
import { adoptQueuedInboxItem } from '@/lib/documents/queued-inbox-item'
import { duplicateItemState, isInboxItemTaken, whereInboxItemFree, type DuplicateItemState } from '@/lib/documents/inbox-item-state'
import { stampNewInboxItemIfDocumentLinked } from '@/lib/transactions/inbox-underlag'
import { isIntakeSourceId } from '@/lib/intake/sources'
import { MAILBOX_READER_ACTOR } from '@/lib/intake/received-mail'
import { storableJson, storableText } from '@/lib/invariants/storable-text'
import type { InboxChannelContext, InvoiceExtractionResult } from '@/types'
import path from 'node:path'

// Verdicts decidable before touching the file. `ai_unconfigured` is the
// deployment-level "no AI backend" state (self-host without a key), distinct
// from the per-company paywall (`no_ai_entitlement`).
type SyncSkipReason =
  | 'no_ai_entitlement'
  | 'client_opt_out'
  | 'sandbox'
  | 'ai_unconfigured'
  | null

/**
 * Defensive filename sanitisation for content arriving from .eml inner
 * attachments and rejected-attachment metadata. The document-service already
 * sanitises before storage paths are built (lib/core/documents/document-service.ts),
 * so this is defense-in-depth: strip directory traversal sequences and exotic
 * characters before they ever flow into DB columns or downstream consumers.
 */
export function sanitiseFilename(raw: string | null | undefined, fallback: string): string {
  const base = path.basename(String(raw ?? '').trim())
  const cleaned = base.replace(/[^\w.-]/g, '_').slice(0, 200)
  return cleaned || fallback
}

export function sanitiseMime(raw: string | null | undefined): string {
  const value = String(raw ?? '').trim().slice(0, 120)
  return /^[\w./+-]+$/.test(value) ? value : 'application/octet-stream'
}

export const MAX_FILE_SIZE = 10 * 1024 * 1024

// Page budget for auto-extraction. Documents far above it tend to be sales
// reports, bank statements, or contracts (issue #553); those are sliced (see
// slicePdfForExtraction) rather than read whole. The budget depends on how
// the backend reads PDFs:
//   - native (Claude on hosted): the model reads PDF bytes directly and
//     handles long documents fine; 8 pages covers real multi-page invoices
//     whose totals sit on a later page without opening the door to 100-page
//     statements.
//   - rasterize (OpenAI-compatible self-host): every page becomes a PNG in
//     the prompt, so the old conservative budget of 3 stays.
export const MAX_PAGES_FOR_AUTO_EXTRACT = 3
export const MAX_PAGES_FOR_AUTO_EXTRACT_NATIVE = 8

export function maxPagesForAutoExtract(): number {
  return getAiStatus().capabilities.pdfNative
    ? MAX_PAGES_FOR_AUTO_EXTRACT_NATIVE
    : MAX_PAGES_FOR_AUTO_EXTRACT
}

// Returns the page count for a PDF buffer, or null if the buffer isn't a
// parseable PDF. Errors fall through so callers can treat "unknown" the same
// as "small enough": preserves today's behavior on malformed inputs.
export async function countPdfPages(buffer: ArrayBuffer): Promise<number | null> {
  try {
    // pdf-lib loads on the first PDF, not with every route that loads extensions.
    const { PDFDocument } = await import('pdf-lib')
    const pdf = await PDFDocument.load(buffer, { updateMetadata: false })
    return pdf.getPageCount()
  } catch {
    // Unknown page count, read as "small enough" (the comment above).
    return null
  }
}

// Long PDFs used to skip extraction entirely (issue #553). Instead we extract
// from a slim copy and record the truncation in extracted_data.pages. The
// slice is the first maxPages-1 pages PLUS the last page: on multi-page
// invoices the totals, OCR number and "Att betala" routinely sit on the final
// page, and a first-pages-only slice read everything except the amounts.
// Returns null when slicing fails (encrypted/malformed PDF) so the caller can
// fall back to the old skip.
export async function slicePdfForExtraction(
  buffer: ArrayBuffer,
  maxPages: number
): Promise<ArrayBuffer | null> {
  try {
    const { PDFDocument } = await import('pdf-lib')
    const src = await PDFDocument.load(buffer, { updateMetadata: false })
    const dst = await PDFDocument.create()
    const total = src.getPageCount()
    const indices =
      total > maxPages && maxPages >= 2
        ? [...Array.from({ length: maxPages - 1 }, (_, i) => i), total - 1]
        : Array.from({ length: Math.min(maxPages, total) }, (_, i) => i)
    const pages = await dst.copyPages(src, indices)
    for (const page of pages) dst.addPage(page)
    const bytes = await dst.save()
    // Copy into a fresh ArrayBuffer: Uint8Array.buffer is ArrayBufferLike
    // (possibly SharedArrayBuffer-backed) and may span more than the view.
    const out = new ArrayBuffer(bytes.byteLength)
    new Uint8Array(out).set(bytes)
    return out
  } catch {
    // Encrypted or malformed: null, and the caller falls back to the old skip (above).
    return null
  }
}

// Sandbox companies (24h anonymous demo accounts) skip the Bedrock extraction
// pipeline entirely. The document still uploads, the inbox row still lands,
// and the user can fill the fields in by hand, but no Claude tokens are
// spent on a throwaway account. See migration 20260311120000 for the column.
export async function isSandboxCompany(
  supabase: import('@supabase/supabase-js').SupabaseClient,
  companyId: string,
): Promise<boolean> {
  const { data, error } = await supabase
    .from('company_settings')
    .select('is_sandbox')
    .eq('company_id', companyId)
    .maybeSingle()
  if (error || !data) return false
  return data.is_sandbox === true
}

// One list with the pickers that feed this route (lib/documents/upload-types),
// so a picker never offers a format the route refuses.
export const UPLOAD_ALLOWED_MIME_TYPES = new Set(INBOX_UPLOAD_TYPES)

// The email pipeline additionally accepts HTML: many suppliers send the
// invoice as the mail body or an attached .html file, and for those the mail
// IS the underlag (BFL: the received form must be preserved). Deliberately
// NOT added to UPLOAD_ALLOWED_MIME_TYPES: HTML only enters as part of a mail
// (fileReceivedMail: the intake address, a connected mailbox, or a saved mail
// uploaded whole), never as a file uploaded on its own, and the preview
// surfaces render it fully sandboxed.
export const EMAIL_ALLOWED_MIME_TYPES = new Set([...UPLOAD_ALLOWED_MIME_TYPES, 'text/html'])

/**
 * Wrap HTML in a minimal document shell unless it already is a full document.
 * Mail bodies are usually fragments (a bare <div>/<table>); the document
 * archive should hold self-contained files, and the document-service
 * magic-byte check requires HTML content to start with a doctype/root element.
 */
export function ensureHtmlDocument(html: string): ArrayBuffer {
  const head = html.replace(/^[﻿\s]+/, '').slice(0, 256).toLowerCase()
  const isFullDocument =
    head.startsWith('<!doctype html') || head.startsWith('<html') || head.startsWith('<?xml')
  const full = isFullDocument
    ? html
    : `<!doctype html>\n<html>\n<head><meta charset="utf-8"></head>\n<body>\n${html}\n</body>\n</html>\n`
  const bytes = new TextEncoder().encode(full)
  // Copy into a fresh ArrayBuffer: Uint8Array.buffer is ArrayBufferLike
  // (possibly SharedArrayBuffer-backed) and may span more than the view.
  const out = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(out).set(bytes)
  return out
}

export interface EmailMeta {
  from?: string | null
  subject?: string | null
  receivedAt?: string | null
  messageId?: string | null
  bodyText?: string | null
  resendEmailId?: string | null
  resendAttachmentId?: string | null
  // Sender-declared document kind from the +lev / +ver plus-address tag.
  // Lands in its own column (not extracted_data) so re-extraction cannot
  // overwrite what the sender said.
  kindHint?: InboxKindHint | null
}

/**
 * What the reading gets from the mail: its received day and subject settle
 * numeric dates that read both ways (crm#1749). The inbox row stores the same
 * two as email_received_at and email_subject, which is where a re-reading of
 * the item takes them from.
 */
export function emailContextOf(emailMeta: EmailMeta | undefined): ExtractionEmailContext {
  return { subject: emailMeta?.subject ?? null, receivedAt: emailMeta?.receivedAt ?? null }
}

// Chat-channel provenance (whatsapp-inbox extension). When present, the inbox
// row links back to the delivering whatsapp_messages row and seeds
// channel_context (kept OUT of extracted_data: retry-extraction overwrites
// that container wholesale, and chat context must survive it).
export interface ChannelMeta {
  whatsappMessageId?: string
  caption?: string | null
}

// Captions are attacker-adjacent free text from a chat client: strip control
// characters and cap length before they land in a jsonb column read by the UI.
function sanitiseCaption(raw: string | null | undefined): string | null {
  // Storable after the cut: one through an emoji leaves half its surrogate pair.
  return storableText((raw ?? '').trim().slice(0, 500)) || null
}

// ── Concurrent email delivery ────────────────────────────────

interface FiledDeliveryItem {
  id: string
  status: string
  document_id: string | null
  extracted_data: unknown
  matched_supplier_id: string | null
  matched_transaction_id: string | null
}

/**
 * The inbox row another delivery of the same mail attachment already filed.
 * Resend delivers at least once and redelivers a webhook that has not
 * answered within its timeout while the first run is still extracting, so two
 * runs can both pass the webhook's "already filed?" check and meet at this
 * insert. The (company_id, resend_email_id, resend_attachment_id) unique index
 * lets one win; for the other the violation means "already received", not a
 * failure. The row at the key can also be one that holds no document, which
 * is no filing: insertDeliveryItem tells the two apart. Null for any other
 * error, or when no such row is found, so the caller throws the original
 * error.
 */
async function findFiledDelivery(
  supabase: import('@supabase/supabase-js').SupabaseClient,
  companyId: string,
  emailMeta: EmailMeta | undefined,
  insertError: { code?: string },
): Promise<FiledDeliveryItem | null> {
  if (insertError.code !== '23505' || !emailMeta?.resendEmailId || !emailMeta.resendAttachmentId) return null
  const { data, error } = await supabase
    .from('invoice_inbox_items')
    .select('id, status, document_id, extracted_data, matched_supplier_id, matched_transaction_id')
    .eq('company_id', companyId)
    .eq('resend_email_id', emailMeta.resendEmailId)
    .eq('resend_attachment_id', emailMeta.resendAttachmentId)
    .limit(1)
  if (error) return null
  return (data as FiledDeliveryItem[] | null)?.[0] ?? null
}

function filedDeliveryResult(docId: string, item: FiledDeliveryItem, replacedItemId?: string) {
  return {
    document_id: item.document_id ?? docId,
    inbox_item_id: item.id,
    status: item.status,
    extracted_data: item.extracted_data,
    matched_supplier_id: item.matched_supplier_id,
    matched_transaction_id: item.matched_transaction_id,
    extraction_skipped: true,
    skip_reason: 'duplicate_delivery' as const,
    page_count: null,
    duplicate: true as const,
    ...(replacedItemId ? { replaced_item_id: replacedItemId } : {}),
  }
}

/** What the pipeline reads off the inbox row it inserted. */
interface InsertedInboxItem {
  id: string
  status: string
  matched_supplier_id: string | null
  matched_transaction_id: string | null
}

/** The row this delivery inserted, or the one another delivery had filed at the key. */
type DeliveryInsert = { replacedItemId?: string } & (
  | { inbox: InsertedInboxItem; filed: null }
  | { inbox: null; filed: FiledDeliveryItem }
)

/**
 * True when the row at a delivery key is not a filing of the attachment: an
 * error row that holds no document. The webhook leaves one when a delivery
 * could not take the attachment in (its download or the upload failed), and
 * when it refused the attachment (type, size). A delivery that has archived
 * the document proves either wrong.
 */
export const isErrorRowWithoutDocument = (row: Pick<FiledDeliveryItem, 'status' | 'document_id'>): boolean =>
  row.status === 'error' && row.document_id == null

/**
 * Insert a document's inbox row, settling a meeting at the delivery key
 * (findFiledDelivery). The row met there is another delivery's filing and
 * comes back as `filed`, as before, with one exception: an error row without
 * a document gives way to this delivery, which has the document. That row is
 * removed, unless something holds it (whereInboxItemFree), and the insert is
 * made again, once. Read as "already filed", such a row left the archived
 * document without an inbox item, behind a row that asked for the file again.
 * `replacedItemId` names the removed row for the mail's record, as the
 * webhook does when a redelivery replaces one. An error row still at the key
 * after that is no filing either: the insert error is thrown, and the webhook
 * keeps the row.
 *
 * The webhook's own check before a redelivery is narrower on purpose: with no
 * document in hand yet, only a failure on our side is worth another try.
 */
async function insertDeliveryItem(
  supabase: import('@supabase/supabase-js').SupabaseClient,
  companyId: string,
  emailMeta: EmailMeta | undefined,
  row: Record<string, unknown>,
): Promise<DeliveryInsert> {
  const insert = () => supabase.from('invoice_inbox_items').insert(row).select('*').single()
  let inserted = await insert()
  let replacedItemId: string | undefined
  if (inserted.error) {
    let met = await findFiledDelivery(supabase, companyId, emailMeta, inserted.error)
    if (met && isErrorRowWithoutDocument(met)) {
      const { data: removed } = await whereInboxItemFree(
        supabase
          .from('invoice_inbox_items')
          .delete()
          .eq('id', met.id)
          .eq('company_id', companyId)
          .eq('status', 'error')
          .is('document_id', null),
      ).select('id')
      if ((removed as Array<{ id: string }> | null)?.length) replacedItemId = met.id
      inserted = await insert()
      met = inserted.error ? await findFiledDelivery(supabase, companyId, emailMeta, inserted.error) : null
    }
    if (inserted.error) {
      if (met && !isErrorRowWithoutDocument(met)) return { inbox: null, filed: met, replacedItemId }
      throw dbError(inserted.error, 'Failed to create inbox item')
    }
  }
  return { inbox: inserted.data as InsertedInboxItem, filed: null, replacedItemId }
}

/**
 * The door a file that came in again names on its DocumentDuplicateSkipped:
 * the door the caller stamped on its rows (a digital mailbox, a partner, a
 * mail door), else the inbox source. A delivery filed under source 'upload'
 * for a door of its own (Kivra) read as a person's upload in Gjort.
 */
function repeatChannel(source: InboxPipelineSource, opts: ArchivedDocumentProcessingOptions): string {
  const stamped = opts.channelContext?.intake_source
  return isIntakeSourceId(stamped) ? stamped : source
}

// Where the item a duplicate upload was folded into stands: one reading,
// shared with the Inkorg's line about mailed files that were not saved.
export { duplicateItemState }
export type { DuplicateItemState }

// ── Shared helper: upload + extract + create inbox item ──────

/**
 * The inbox source a pipeline caller files under (invoice_inbox_items.source);
 * the document's upload_source follows from it: a person's upload is
 * file_upload, every other source is spelled the same in both columns
 * (email, whatsapp, and mail_hunt for a connected mailbox).
 */
export type InboxPipelineSource = 'upload' | 'email' | 'whatsapp' | 'mail_hunt'

export interface ArchivedDocumentProcessingOptions {
  skipExtraction?: boolean
  channelMeta?: ChannelMeta
  /**
   * Provenance for a door that is not a chat (a partner delivery): written
   * as the new row's channel_context when channelMeta is absent. An item
   * adopted for duplicate content keeps its own.
   */
  channelContext?: InboxChannelContext
  /** Overrides the system actor id on the DocumentIngested history event
   *  (a mail door's own actor). Omitted = resend-inbound for email, the user
   *  otherwise. */
  actorId?: string
  /**
   * Staged upload (web route only). When true AND extraction would actually
   * call Bedrock, the inbox row is inserted first (status 'processing',
   * extracted_data NULL), the function returns immediately, and extraction
   * runs after the response via a deferred worker that CAS-flips the row to
   * 'received'. Verdicts that never reach Bedrock (no AI entitlement,
   * sandbox, client opt-out) stay on the synchronous path: they are quick
   * and their response contract (empty skeleton + skip_reason) is
   * unchanged. skipExtraction in particular MUST stay synchronous: a
   * BYO-extraction agent PUTs its fields right after upload, and a deferred
   * flip would overwrite them. Default false = today's synchronous behavior
   * (email and WhatsApp callers are untouched).
   */
  deferExtraction?: boolean
}

export async function uploadAndExtract(
  supabase: import('@supabase/supabase-js').SupabaseClient,
  userId: string,
  companyId: string,
  file: { name: string; buffer: ArrayBuffer; type: string },
  source: InboxPipelineSource,
  emailMeta?: EmailMeta,
  // Pre-match the new inbox item to a bank transaction. Set when the caller
  // already knows which transaction this receipt belongs to (e.g. the
  // VerifyAndBookOverlay opened from a transaction row's paperclip or from
  // a transaction-anchored chat). Skipped silently if missing.
  matchedTransactionId?: string | null,
  opts: ArchivedDocumentProcessingOptions = {},
) {
  const doc = await uploadDocument(supabase, userId, companyId, {
    name: file.name,
    buffer: file.buffer,
    type: file.type,
  }, {
    upload_source: source === 'upload' ? 'file_upload' : source,
    // Every inbox channel dedupes on content: the same receipt forwarded to
    // two inboxes, re-hunted by a sweep, or uploaded twice must not become a
    // second archived document.
    dedupeByContent: true,
    // This function extracts (sync or deferred) and mirrors the outcome onto
    // the document row; the document-extraction extension must not race it.
    extractionOwner: 'invoice-inbox',
  })

  return processArchivedDocument(
    supabase,
    userId,
    companyId,
    doc,
    file,
    source,
    emailMeta,
    matchedTransactionId,
    opts,
  )
}

/**
 * Everything the inbox does with a document once it sits in the archive:
 * adopt an existing inbox item for deduplicated content, record the
 * DocumentIngested history, apply the page-count gate, decide the
 * entitlement/sandbox/opt-out verdict, extract (synchronously or deferred)
 * and insert the inbox row. Split out of uploadAndExtract so the
 * direct-to-storage route (signed upload URL, bytes never in a function
 * body) can archive through completePendingDocumentUpload and then join the
 * exact same pipeline as the multipart route.
 *
 * `doc` is the archived document (or the existing one it deduplicated to),
 * `file` carries the same bytes the archive holds: the pipeline reads them
 * for page counting and extraction.
 */
async function processArchivedDocumentInner(
  supabase: import('@supabase/supabase-js').SupabaseClient,
  userId: string,
  companyId: string,
  doc: { id: string; mime_type: string | null; deduplicated?: boolean; upload_source?: string | null },
  file: { name: string; buffer: ArrayBuffer; type: string },
  source: InboxPipelineSource,
  emailMeta?: EmailMeta,
  matchedTransactionId?: string | null,
  opts: ArchivedDocumentProcessingOptions = {},
) {
  const correlationId = crypto.randomUUID()
  // What a sender wrote, whichever door it came through: one character the
  // database refuses had the row refused, and with it the receipt.
  emailMeta = storableJson(emailMeta)
  opts = storableJson(opts)
  // The archive validated the bytes and resolved their type. Use that type
  // for history and both extraction paths, including signed-upload completion.
  // Null is retained only for legacy documents without a known MIME type.
  file = { ...file, name: storableText(file.name), type: doc.mime_type ?? file.type }

  if (doc.deduplicated) {
    // The company already archived this exact content. If an inbox item
    // exists for it, adopt that item so the caller always gets a real
    // inbox_item_id; only when the document entered outside the inbox do we
    // fall through and file an item for the EXISTING document (no copy).
    const { data: existingItem, error: itemLookupError } = await supabase
      .from('invoice_inbox_items')
      .select(
        'id, status, source, channel_context, created_at, extracted_data, matched_supplier_id, matched_transaction_id, kind_hint, created_supplier_invoice_id, created_journal_entry_id, routed_to_arkiv_at',
      )
      .eq('company_id', companyId)
      .eq('document_id', doc.id)
      .order('created_at', { ascending: true })
      .limit(1)
    if (itemLookupError) {
      // Fail closed: falling through would file a second item for a document
      // that may already carry one. The delivering channel retries.
      throw dbError(itemLookupError, 'Duplicate-item lookup failed')
    }
    const adopted = (existingItem as Array<{
      id: string
      status: string
      source?: string | null
      channel_context?: { intake_source?: unknown; channel?: unknown } | null
      extracted_data: unknown
      matched_supplier_id: string | null
      matched_transaction_id: string | null
      kind_hint: InboxKindHint | null
      created_supplier_invoice_id: string | null
      created_journal_entry_id: string | null
      created_at?: string | null
      routed_to_arkiv_at?: string | null
    }> | null)?.[0]
    if (adopted) {
      // Dedupe keeps ONE archived copy of the bytes (7-year retention, and a
      // second copy would double-match against transactions). It must not
      // also discard what the second delivery *said*: the +lev / +ver
      // plus-tag is the sender's explicit classification, so mailing the same
      // PDF to the leverantörsfaktura address after the underlag address is a
      // deliberate reclassification, not noise (#2569). The newer explicit
      // intent wins over an older hint or over no hint at all.
      // Applied only while the item is still unconsumed, the repo's "underlag
      // att hantera" predicate (lib/worklist/categories.ts): once it has
      // become a supplier invoice, a journal entry or a transaction match the
      // routing decision is already made, and re-badging it would contradict
      // what was booked.
      //
      // That predicate lives on the UPDATE itself, not only in the branch
      // below. The row was read a statement ago; a concurrent request can
      // book or match it in between, and a WHERE on id alone would re-badge
      // an item that is no longer open and then log the new value as
      // kind_hint_after. `stillOpen` is kept as a cheap short-circuit that
      // saves a pointless write; the UPDATE's own guard is what decides, and
      // hintAfter moves only when a row actually came back changed.
      const hintBefore = adopted.kind_hint ?? null
      let hintAfter = hintBefore
      let hintSkipped: 'consumed' | 'write_failed' | null = null
      const incomingHint = emailMeta?.kindHint ?? null
      if (incomingHint !== null && incomingHint !== hintBefore) {
        if (isInboxItemTaken(adopted)) {
          hintSkipped = 'consumed'
        } else {
          const { data: updatedRows, error: hintError } = await whereInboxItemFree(
            supabase
              .from('invoice_inbox_items')
              .update({ kind_hint: incomingHint })
              .eq('id', adopted.id)
              .eq('company_id', companyId),
          ).select('id')
          const changed = ((updatedRows as Array<{ id: string }> | null) ?? []).length > 0
          if (hintError) {
            // Non-fatal: the document is already archived and visible. Losing
            // the hint is exactly the old behavior, not a new failure mode.
            console.error('[invoice-inbox] Failed to adopt kind hint on duplicate:', hintError)
            hintSkipped = 'write_failed'
          } else if (!changed) {
            // The guard rejected the write: the item was booked or matched
            // between the lookup and here. The booking wins, the hint stands.
            hintSkipped = 'consumed'
          } else {
            hintAfter = incomingHint
          }
        }
      }
      // A person uploading again in Underlag their own upload that Arkiv took wants it handled there (crm#1954): the
      // item comes back, and the routing leaves it (putInUnderlagByAPerson). Guarded like the hint above: a booking or
      // a match since wins, and the answer stays where the item is.
      let requeued = false
      const personsUpload = source === 'upload' && !opts.channelContext && !opts.channelMeta
      if (duplicateItemState(adopted) === 'arkiv' && personsUpload && putInUnderlagByAPerson(adopted, doc.upload_source) && !isInboxItemTaken(adopted)) {
        const { data: requeuedRows, error: requeueError } = await whereInboxItemFree(
          supabase
            .from('invoice_inbox_items')
            .update({ routed_to_arkiv_at: null, routed_doc_type: null })
            .eq('id', adopted.id)
            .eq('company_id', companyId),
        ).select('id')
        if (requeueError) console.error('[invoice-inbox] Failed to bring a re-uploaded item back to Underlag:', requeueError)
        else requeued = ((requeuedRows as Array<{ id: string }> | null) ?? []).length > 0
      }
      const state: DuplicateItemState = requeued ? 'inbox' : duplicateItemState(adopted)
      try {
        await appendProcessingHistory({
          companyId,
          correlationId,
          aggregateType: 'Document',
          aggregateId: doc.id,
          eventType: 'DocumentDuplicateSkipped',
          payload: {
            channel: repeatChannel(source, opts),
            document_id: doc.id,
            inbox_item_id: adopted.id,
            reason: 'duplicate_content',
            // What the second delivery declared and what the item ended up
            // with, so the audit trail shows the reclassification, or shows
            // why it was refused. kind_hint_after is the value that was
            // actually persisted, never the one that was merely attempted.
            kind_hint_incoming: incomingHint,
            kind_hint_before: hintBefore,
            kind_hint_after: hintAfter,
            kind_hint_skipped: hintSkipped,
            requeued_from_arkiv: requeued,
          },
          actor: opts.actorId
            ? { type: 'system', id: opts.actorId }
            : source === 'email'
              ? { type: 'system', id: 'resend-inbound' }
              : { type: 'user', id: userId },
          occurredAt: new Date(),
        })
      } catch (err) {
        console.error('[invoice-inbox] Failed to append DocumentDuplicateSkipped:', err)
      }
      return {
        document_id: doc.id,
        inbox_item_id: adopted.id,
        status: adopted.status,
        extracted_data: adopted.extracted_data,
        matched_supplier_id: adopted.matched_supplier_id,
        matched_transaction_id: adopted.matched_transaction_id,
        extraction_skipped: true,
        skip_reason: 'duplicate_content' as const,
        page_count: null,
        duplicate: true as const,
        // Where the earlier copy is, so the door that received this one can
        // say so instead of promising a new item (PH 225): a booked item never
        // shows in Behöver dig, and one Arkiv took is in Dokument.
        duplicate_of: {
          received_at: adopted.created_at ?? null,
          state,
        },
      }
    }
  }

  try {
    await appendProcessingHistory({
      companyId,
      correlationId,
      aggregateType: 'Document',
      aggregateId: doc.id,
      eventType: 'DocumentIngested',
      payload: {
        channel: source,
        document_id: doc.id,
        mime_type: file.type,
        size_bytes: file.buffer.byteLength,
      },
      actor: opts.actorId
        ? { type: 'system', id: opts.actorId }
        : source === 'email'
          ? { type: 'system', id: 'resend-inbound' }
          : { type: 'user', id: userId },
      occurredAt: new Date(),
    })
  } catch (err) {
    console.error('[invoice-inbox] Failed to append DocumentIngested:', err)
  }

  // Page-count gate (issue #553): PDFs above the auto-extract page budget
  // are sliced before extraction. Bedrock would otherwise block the upload
  // response for minutes on a long sales report and return nothing useful.
  // Images and non-PDFs are never gated (single-page by definition).
  // countPdfPages returns null on malformed PDFs: we treat null as "not
  // gated" and fall through to the existing extraction path so today's
  // behavior is preserved.
  const maxAutoExtractPages = maxPagesForAutoExtract()
  const pageCount =
    file.type === 'application/pdf' ? await countPdfPages(file.buffer) : null
  const gatedByPageCount =
    pageCount != null && pageCount > maxAutoExtractPages
  const sandbox = await isSandboxCompany(supabase, companyId)
  // Paid-tier gate: AI document OCR (Bedrock, via extractInvoiceFields) is the
  // `ai` capability. A company without it (free/manual tier) must never trigger
  // paid extraction: we seed an empty skeleton exactly like the sandbox / BYO-
  // extraction path, so the document is still stored and can be filled in
  // manually. Highest priority (a hard paywall rule, not a heuristic).
  const hasAiEntitlement = await hasCapability(supabase, companyId, CAPABILITY.ai)
  // The verdicts that avoid Bedrock entirely, in the established priority
  // order: no-AI-entitlement > sandbox > client opt-out. All three are
  // decidable without touching the PDF; too_many_pages is not (it only fires
  // when the slice fallback fails) and is resolved below, on whichever path
  // (sync or deferred) actually attempts the slice.
  // `ai_unconfigured` (no AI credentials/model on this deployment, the
  // self-host "key not set yet" state) is decided up front as well: a call
  // that can never succeed must not take the deferred path and leave the row
  // in 'processing' until the sweep.
  const syncSkipReason: SyncSkipReason =
    !hasAiEntitlement
      ? 'no_ai_entitlement'
      : sandbox
        ? 'sandbox'
        : opts.skipExtraction
          ? 'client_opt_out'
          : !getAiStatus().configured
            ? 'ai_unconfigured'
            : null

  if (opts.deferExtraction && syncSkipReason === null) {
    // Staged path: extraction WILL call Bedrock, so create the row now and
    // let the response go. The deferred worker (or, after a crash, the sweep
    // cron at /api/extensions/invoice-inbox/sweep/cron) flips the row to
    // 'received'. extracted_data stays NULL until then: that is what keeps
    // the MCP create-from-inbox guard ("re-run extraction first") holding
    // for free on in-flight rows.
    const staged = await insertDeliveryItem(
      supabase,
      companyId,
      emailMeta,
      {
        company_id: companyId,
        user_id: userId,
        status: 'processing',
        source,
        document_id: doc.id,
        extracted_data: null,
        extraction_skipped: false,
        matched_supplier_id: null,
        email_from: emailMeta?.from || null,
        email_subject: emailMeta?.subject || null,
        email_received_at: emailMeta?.receivedAt || null,
        email_body_text: emailMeta?.bodyText || null,
        resend_email_id: emailMeta?.resendEmailId || null,
        resend_attachment_id: emailMeta?.resendAttachmentId || null,
        kind_hint: emailMeta?.kindHint ?? null,
        raw_email_payload: emailMeta?.messageId
          ? { messageId: emailMeta.messageId, filename: file.name }
          : null,
        correlation_id: correlationId,
        matched_transaction_id: matchedTransactionId ?? null,
        whatsapp_message_id: opts.channelMeta?.whatsappMessageId ?? null,
        channel_context: opts.channelMeta
          ? { channel: 'whatsapp', caption: sanitiseCaption(opts.channelMeta.caption) }
          : (opts.channelContext ?? null),
      },
    )
    if (staged.filed) return filedDeliveryResult(doc.id, staged.filed, staged.replacedItemId)
    const inbox = staged.inbox

    scheduleDeferredExtraction({
      itemId: inbox.id,
      documentId: doc.id,
      companyId,
      correlationId,
      file,
      pageCount,
      gatedByPageCount,
      maxAutoExtractPages,
      emailContext: emailContextOf(emailMeta),
    })

    return {
      document_id: doc.id,
      inbox_item_id: inbox.id,
      status: inbox.status,
      extracted_data: null,
      matched_supplier_id: inbox.matched_supplier_id,
      matched_transaction_id: inbox.matched_transaction_id,
      extraction_skipped: false,
      skip_reason: null,
      page_count: pageCount,
      ...(staged.replacedItemId ? { replaced_item_id: staged.replacedItemId } : {}),
    }
  }

  // Long PDFs are sliced (first pages + the last page) instead of skipped,
  // but only when extraction would actually run: slicing after an
  // entitlement/sandbox/opt-out verdict would be wasted CPU.
  const slicedBuffer =
    gatedByPageCount && syncSkipReason === null
      ? await slicePdfForExtraction(file.buffer, maxAutoExtractPages)
      : null
  // Skip-reason priority: no-AI-entitlement > sandbox > client opt-out >
  // page-count. Opt-out outranks the page gate (an opted-out caller never
  // extracts regardless of length), and too_many_pages only fires when the
  // slice fallback also failed (encrypted/malformed PDF).
  const skipReason: SyncSkipReason | 'too_many_pages' =
    syncSkipReason ??
    (gatedByPageCount && slicedBuffer == null ? 'too_many_pages' : null)
  const skipExtraction = skipReason !== null

  // Bring-your-own-extraction: skip the Bedrock call entirely and seed an
  // empty extraction skeleton. The caller is expected to PUT the parsed
  // fields via /items/:id/extracted-data before converting to a supplier
  // invoice. extracted_data is never null in the DB; an empty skeleton
  // keeps downstream readers (UI, MCP) happy.
  const extraction = skipExtraction
    ? { data: emptyResult(), rawText: null, model: null, skipped: null, failure: null }
    : await extractInvoiceFields({
        buffer: Buffer.from(slicedBuffer ?? file.buffer),
        mimeType: file.type,
        fileName: file.name,
        ownCompany: await fetchOwnCompanyIdentity(supabase, companyId),
        emailContext: emailContextOf(emailMeta),
      })
  const { data: extracted, rawText } = extraction
  if (!skipExtraction && slicedBuffer != null && pageCount != null) {
    extracted.pages = { total: pageCount, analyzed: maxAutoExtractPages }
  }

  // Supplier match by org-nr, then VAT number, then case-insensitive name
  // (no AI fuzz).
  const matchedSupplierId = await matchSupplierId(supabase, companyId, extracted.supplier)

  // Chat-channel provenance. Explicit nulls (not a conditional spread) keep
  // the payload statically checkable; a null insert is identical to omitting
  // the column, so the email/upload behavior is unchanged.
  const channelContext = opts.channelMeta
    ? { channel: 'whatsapp', caption: sanitiseCaption(opts.channelMeta.caption) }
    : (opts.channelContext ?? null)
  const rawEmailPayload = emailMeta?.messageId ? { messageId: emailMeta.messageId, filename: file.name } : null

  // One document, one inbox item (crm#1413): Arkiv classifies the archived
  // document on its own clock and may have queued it while the reading above
  // ran. That item is taken over with this delivery's reading and e-mail
  // fields instead of filing a second one beside it.
  const queued = await adoptQueuedInboxItem(supabase, companyId, doc.id, {
    status: 'received',
    source,
    channel_context: channelContext as Record<string, unknown> | null,
    extracted_data: extracted as unknown as Record<string, unknown>,
    extraction_skipped: skipExtraction,
    matched_supplier_id: matchedSupplierId,
    kind_hint: emailMeta?.kindHint ?? null,
    matched_transaction_id: matchedTransactionId ?? null,
    email_from: emailMeta?.from || null,
    email_subject: emailMeta?.subject || null,
    email_received_at: emailMeta?.receivedAt || null,
    email_body_text: emailMeta?.bodyText || null,
    resend_email_id: emailMeta?.resendEmailId || null,
    resend_attachment_id: emailMeta?.resendAttachmentId || null,
    raw_email_payload: rawEmailPayload,
    correlation_id: correlationId,
    whatsapp_message_id: opts.channelMeta?.whatsappMessageId ?? null,
  })

  const inserted = queued
    ? null
    : await insertDeliveryItem(
        supabase,
        companyId,
        emailMeta,
        {
          company_id: companyId,
          user_id: userId,
          status: 'received',
          source,
          document_id: doc.id,
          extracted_data: extracted as unknown as Record<string, unknown>,
          extraction_skipped: skipExtraction,
          matched_supplier_id: matchedSupplierId,
          email_from: emailMeta?.from || null,
          email_subject: emailMeta?.subject || null,
          email_received_at: emailMeta?.receivedAt || null,
          email_body_text: emailMeta?.bodyText || null,
          resend_email_id: emailMeta?.resendEmailId || null,
          resend_attachment_id: emailMeta?.resendAttachmentId || null,
          kind_hint: emailMeta?.kindHint ?? null,
          raw_email_payload: rawEmailPayload,
          correlation_id: correlationId,
          matched_transaction_id: matchedTransactionId ?? null,
          whatsapp_message_id: opts.channelMeta?.whatsappMessageId ?? null,
          channel_context: channelContext,
        },
      )

  if (inserted?.filed) return filedDeliveryResult(doc.id, inserted.filed, inserted.replacedItemId)
  const inbox = (queued ?? inserted?.inbox) as InsertedInboxItem
  // Filed for a document the company already had (no item on it yet): when a
  // verifikat holds that document, the item is booked at birth instead of
  // waiting in Behöver dig beside a booked underlag (the worklist badge and
  // the MCP list already count it handled). No inbox list shows it then, so
  // the answer says so: the mail's history names the file and its verifikat.
  const alreadyOnVerifikat = doc.deduplicated
    ? (await stampNewInboxItemIfDocumentLinked(supabase, companyId, doc.id)) !== null
    : false

  // The extension yielded to us (extractionOwner); put the outcome where it
  // would have written it, so the document row tells the same story.
  await mirrorExtractionToDocument(doc.id, {
    data: extracted,
    rawText,
    model: extraction.model ?? null,
    skipped: skipReason ?? extraction.skipped ?? null,
    failure: extraction.failure ?? null,
  })

  try {
    await appendProcessingHistory({
      companyId,
      correlationId,
      aggregateType: 'Document',
      aggregateId: doc.id,
      eventType: 'DocumentExtractionAttempted',
      payload: {
        document_id: doc.id,
        inbox_item_id: inbox.id,
        succeeded: rawText != null && rawText.length > 0,
        extracted_total: extracted.totals.total,
        has_org_number: extracted.supplier.orgNumber != null,
        has_ocr: extracted.invoice.paymentReference != null,
        skipped: skipExtraction,
        skip_reason: skipReason,
        page_count: pageCount,
      },
      actor: { type: 'system', id: 'invoice-inbox-extract' },
      occurredAt: new Date(),
    })
  } catch (err) {
    console.error('[invoice-inbox] Failed to append DocumentExtractionAttempted:', err)
  }

  // A mailbox purchase that is not the company's leaves first, filed in the
  // owner's other company when it is that one's (place-mailbox-item.ts), so
  // nothing is proposed for it here. Never throws.
  const arrival = await placeOnArrival(supabase, companyId, inbox.id, fileIntoCompany)
  if (!arrival.left) {
    // Match on arrival: a bank row that already paid it becomes a proposal on
    // the item, never a booking. Best effort, logged inside.
    await proposeBankMatchForInboxItem(supabase, companyId, inbox.id)
    // Where it belongs, from the reading and that proposal: the decision
    // columns only, for a company the inflow sorter is on for. Never throws.
    await sortInboxItem(supabase, companyId, inbox.id, undefined, { asked: arrival.asked })
    // A complete supplier invoice becomes a ready proposal in Att godkänna,
    // after the answer: staging loads the staging tool. Never throws.
    proposeAfterResponse(companyId, inbox.id)
  }

  return {
    document_id: doc.id,
    inbox_item_id: inbox.id,
    status: inbox.status,
    extracted_data: extracted,
    matched_supplier_id: inbox.matched_supplier_id,
    matched_transaction_id: inbox.matched_transaction_id,
    extraction_skipped: skipExtraction,
    skip_reason: skipReason,
    page_count: pageCount,
    ...(inserted?.replacedItemId ? { replaced_item_id: inserted.replacedItemId } : {}),
    ...(alreadyOnVerifikat ? { already_on_verifikat: true as const } : {}),
  }
}

/**
 * The inbox's ready proposal for an item read on the request's own path
 * (proposeSupplierInvoiceForInboxItem), run after the answer like the
 * deferred reading: an inbound mail is not held while the staging tool
 * loads. Falls back to a microtask outside a request scope (tests).
 */
function proposeAfterResponse(companyId: string, itemId: string): void {
  const run = async (): Promise<void> => {
    await proposeSupplierInvoiceForInboxItem(companyId, itemId)
  }
  try {
    after(() => run())
  } catch {
    queueMicrotask(() => void run())
  }
}

// ── Deferred extraction (staged web upload) ──────────────────

interface DeferredExtractionJob {
  itemId: string
  documentId: string
  companyId: string
  correlationId: string
  file: { name: string; buffer: ArrayBuffer; type: string }
  pageCount: number | null
  gatedByPageCount: boolean
  /** Snapshot of maxPagesForAutoExtract() from the request, so the gate
   *  verdict and the slice/stamp below cannot disagree. */
  maxAutoExtractPages: number
  /** The mail the document came with (a partner delivery's subject and received time); absent on uploads. */
  emailContext?: ExtractionEmailContext | null
}

export interface InboxReading {
  extracted: InvoiceExtractionResult
  rawText: string | null
  model: string | null
  extractionSkipped: boolean
  skipReason: string | null
  /** extractInvoiceFields' failure; 'error' as well when the reading threw. */
  failure: ExtractionFailure | null
}

/**
 * The inbox's reading of one archived document, off the request: the page
 * gate's slice (first pages plus the last), then extractInvoiceFields. Shared
 * by the deferred upload worker and the sweep's provider retry, so a retried
 * document is read exactly as its upload was. Never throws: extraction
 * failures are swallowed into the empty skeleton (extractInvoiceFields does
 * most of that itself), and an unsliceable long PDF becomes the
 * too_many_pages skip.
 */
export async function readForInbox(
  supabase: import('@supabase/supabase-js').SupabaseClient,
  job: Pick<DeferredExtractionJob, 'companyId' | 'file' | 'pageCount' | 'gatedByPageCount' | 'maxAutoExtractPages' | 'emailContext'>,
): Promise<InboxReading> {
  const reading: InboxReading = {
    extracted: emptyResult(),
    rawText: null,
    model: null,
    extractionSkipped: false,
    skipReason: null,
    failure: null,
  }
  try {
    const slicedBuffer = job.gatedByPageCount
      ? await slicePdfForExtraction(job.file.buffer, job.maxAutoExtractPages)
      : null
    if (job.gatedByPageCount && slicedBuffer == null) {
      reading.extractionSkipped = true
      reading.skipReason = 'too_many_pages'
      return reading
    }
    const result = await extractInvoiceFields({
      buffer: Buffer.from(slicedBuffer ?? job.file.buffer),
      mimeType: job.file.type,
      fileName: job.file.name,
      ownCompany: await fetchOwnCompanyIdentity(supabase, job.companyId),
      emailContext: job.emailContext ?? null,
    })
    reading.extracted = result.data
    reading.rawText = result.rawText
    reading.model = result.model ?? null
    reading.failure = result.failure ?? null
    if (result.skipped) {
      // No model call could be made (AI unconfigured, no vision on this
      // backend, rasterizer missing). Same UI affordance as the other
      // skips: the row lands with the empty skeleton and the hint.
      reading.extractionSkipped = true
      reading.skipReason = result.skipped
    }
    if (slicedBuffer != null && job.pageCount != null) {
      reading.extracted.pages = { total: job.pageCount, analyzed: job.maxAutoExtractPages }
    }
  } catch (err) {
    // The empty skeleton stands, exactly like the sync path on a swallowed
    // failure: the row becomes a normal received item with empty fields, and
    // the manual-edit / retry affordances take over.
    console.error('[invoice-inbox] Reading failed:', err)
    reading.failure = 'error'
  }
  return reading
}

/**
 * Run extraction after the upload response is sent, then CAS-flip the
 * 'processing' row to 'received'. Exact dispatch-kick idiom (whatsapp-inbox
 * kickInboundProcessing): never awaited, never throws out, falls back to a
 * microtask outside a request scope (tests). The request-scoped supabase
 * client may be gone once the response is flushed, so the worker builds its
 * own cookieless service client.
 */
function scheduleDeferredExtraction(job: DeferredExtractionJob): void {
  const run = async (): Promise<void> => {
    try {
      const supabase = createServiceClientNoCookies()

      const { extracted, rawText, model, extractionSkipped, skipReason, failure } = await readForInbox(supabase, job)

      // Supplier match by org-nr, then VAT number, then case-insensitive name
      // (no AI fuzz).
      const matchedSupplierId = await matchSupplierId(
        supabase,
        job.companyId,
        extracted.supplier,
      )

      // A person may have corrected a field and chosen a purchase category
      // while the row waited; what they decided is final and rides along.
      const { reading, carriedFields } = await keepStoredPersonChoices(supabase, job.itemId, job.companyId, extracted)

      // CAS: only the row still waiting on THIS worker flips. A user retry
      // or the sweep cron may have claimed it first; their result wins.
      const { data: claimed, error: updateError } = await supabase
        .from('invoice_inbox_items')
        .update({
          status: 'received',
          extracted_data: reading as unknown as Record<string, unknown>,
          extraction_skipped: extractionSkipped,
          matched_supplier_id: matchedSupplierId,
        })
        .eq('id', job.itemId)
        .eq('status', 'processing')
        .select('id')
      if (updateError) {
        // The sweep cron flips the row to 'received' once it goes stale.
        console.error('[invoice-inbox] Deferred extraction flip failed:', updateError)
        return
      }
      if (!Array.isArray(claimed) || claimed.length === 0) return

      await mirrorExtractionToDocument(job.documentId, {
        data: extracted,
        rawText,
        model,
        skipped: skipReason,
        failure,
      })
      // The document holds the model's reading now; a person's carried
      // corrections follow it there, as after an edit.
      if (carriedFields) {
        await mirrorCorrectedReadingToDocument({
          documentId: job.documentId,
          companyId: job.companyId,
          reading: reading as unknown as Record<string, unknown>,
        })
      }

      try {
        await appendProcessingHistory({
          companyId: job.companyId,
          correlationId: job.correlationId,
          aggregateType: 'Document',
          aggregateId: job.documentId,
          eventType: 'DocumentExtractionAttempted',
          payload: {
            document_id: job.documentId,
            inbox_item_id: job.itemId,
            succeeded: rawText != null && rawText.length > 0,
            extracted_total: extracted.totals.total,
            has_org_number: extracted.supplier.orgNumber != null,
            has_ocr: extracted.invoice.paymentReference != null,
            skipped: extractionSkipped,
            skip_reason: skipReason,
            page_count: job.pageCount,
          },
          actor: { type: 'system', id: 'invoice-inbox-extract' },
          occurredAt: new Date(),
        })
      } catch (err) {
        console.error('[invoice-inbox] Failed to append DocumentExtractionAttempted:', err)
      }

      // A purchase that is not the company's leaves first, as on the synchronous path. Never throws.
      const arrival = await placeOnArrival(supabase, job.companyId, job.itemId, fileIntoCompany)
      if (arrival.left) return
      // Match on arrival, now that the item has its reading.
      await proposeBankMatchForInboxItem(supabase, job.companyId, job.itemId)
      // Where it belongs, as on the synchronous path. Never throws.
      await sortInboxItem(supabase, job.companyId, job.itemId, undefined, { asked: arrival.asked })
      // A complete supplier invoice becomes a ready proposal. Never throws.
      await proposeSupplierInvoiceForInboxItem(job.companyId, job.itemId)
    } catch (err) {
      console.error('[invoice-inbox] Deferred extraction worker crashed:', err)
      // Best-effort flip so the row does not sit in 'processing' until the
      // sweep: same CAS, same empty skeleton the sync swallow persists.
      try {
        await createServiceClientNoCookies()
          .from('invoice_inbox_items')
          .update({
            status: 'received',
            extracted_data: emptyResult() as unknown as Record<string, unknown>,
            extraction_skipped: false,
          })
          .eq('id', job.itemId)
          .eq('status', 'processing')
        await mirrorExtractionToDocument(job.documentId, { data: null, rawText: null })
      } catch {
        // The sweep cron is the recovery of last resort.
      }
    }
  }

  try {
    after(() => run())
  } catch {
    queueMicrotask(() => void run())
  }
}

/**
 * The inbox row for an archived document, then the routing Arkiv would do:
 * a document uploaded again (deduplicated) is already classified, so no
 * classification event will come; if Arkiv knows it is not something booked
 * from here, the row leaves the queue at once instead of waiting for a
 * person to discover a loan agreement among the receipts.
 */
/**
 * Files a mailbox document in another of the owner's companies, as the mailbox
 * door files it (place-mailbox-item.ts): the service client, since the
 * person's session reaches only the company they have open, and the reading
 * on the synchronous path, since this already runs after the door's answer.
 */
export const fileIntoCompany: FileIntoCompany = ({ companyId, userId, file, emailMeta, channelContext }) =>
  uploadAndExtract(createServiceClientNoCookies(), userId, companyId, file, 'mail_hunt', emailMeta, null, {
    channelContext,
    actorId: MAILBOX_READER_ACTOR.label,
  })

export async function processArchivedDocument(...args: Parameters<typeof processArchivedDocumentInner>): ReturnType<typeof processArchivedDocumentInner> {
  const result = await processArchivedDocumentInner(...args)
  const [supabase, userId, companyId, doc] = args
  if (doc.deduplicated) {
    const { data } = await supabase.from('document_attachments').select('doc_type, admission_state').eq('id', doc.id).maybeSingle()
    const known = data as { doc_type: string | null; admission_state: 'held' | 'admitted' } | null
    if (known?.doc_type && !VOUCHER_TYPES.has(known.doc_type)) {
      await routeClassifiedDocument(supabase, { documentId: doc.id, companyId, userId, docType: known.doc_type, admission: known.admission_state }).catch((err: unknown) => {
        console.error('[invoice-inbox] routing a deduplicated document failed:', err instanceof Error ? err.message : err)
      })
    }
  }
  return result
}
