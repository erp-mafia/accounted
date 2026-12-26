/**
 * Linking an uploaded document (underlag) to a verifikat: the one rule set
 * behind every door that does it from a request, so the doors cannot drift
 * again. v1 POST /documents/{id}/link, the dashboard POST
 * /api/documents/{id}/link, the MCP link_document_to_voucher staging and the
 * link_document_to_voucher / link_documents_to_vouchers approvals all call
 * linkDocumentToVoucher; a door only parses its input and words the refusal
 * in its own envelope.
 *
 * Each door used to wrap linkToJournalEntry in checks of its own. v1 refused
 * only a POSTED holder (a draft or reversed holder passed its dry run and then
 * failed at the trigger with another code), never checked the period lock up
 * front, and stamped any inbox item named by inbox_item_id; the dashboard and
 * MCP never checked that journal_entry_line_id belongs to the verifikat; v1
 * and the dashboard left the inbox item carrying the document "unprocessed"
 * unless the caller named it. The rules, mirroring the database:
 *
 *   - the document and the verifikat belong to the company, and a line, when
 *     given, belongs to that verifikat (the FK checks existence only, and a
 *     wrong pin is permanent once set);
 *   - a set link never changes, whatever the holder's status
 *     (enforce_document_journal_entry_immutability, migration 20260705100000:
 *     journal_entry_id never moves off its holder, a set journal_entry_line_id
 *     never changes; BFL 5 kap 6-7 §§, 7 kap); re-linking to the same
 *     verifikat is a no-op or a line-level refinement and allowed;
 *   - a verifikat in a closed or locked period takes no underlag
 *     (enforce_period_lock_documents);
 *   - after the link, every inbox item that carries the document and is not
 *     yet handled is stamped with the verifikat (stampInboxItemsForLinkedDocument,
 *     CAS on both link columns, so a supplier-invoice item never gets a second
 *     link). An inbox_item_id the caller sends no longer decides which item is
 *     stamped: an item that does not carry the document is never touched;
 *   - one underlag on several verifikat (a bank statement covering several
 *     fees, a rättelse resting on the original's invoice) is a byte-identical
 *     copy per verifikat, never a second link of the same row: with `copy`
 *     a document another verifikat holds is copied onto this one
 *     (linkDocumentCopyToVoucher) instead of refused. Without it the refusal
 *     stands, since a second verifikat on the same receipt is usually the
 *     same purchase booked twice.
 *
 * The triggers stay authoritative: a write that races past these checks is
 * still refused there, and linkToJournalEntry throws it typed
 * (DocumentAlreadyLinkedError) or as the trigger's text, which each door maps
 * as before.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import {
  computeSHA256,
  deterministicDocumentId,
  linkToJournalEntry,
  uploadDocument,
} from '@/lib/core/documents/document-service'
import { downloadDocumentObject } from '@/lib/core/documents/storage-key'
import { dbError } from '@/lib/errors/db-error'
import { isPeriodLocked } from '@/lib/documents/underlag-import'
import { fillTypeFromClassification } from '@/lib/documents/locked-period'
import { DocumentAlreadyLinkedError, type DocumentLinkHolder } from '@/lib/documents/link-holder'
import { SPENT_ENTRY_STATUSES } from '@/lib/documents/inbox-item-state'
import { stampInboxItemsForLinkedDocument } from '@/lib/transactions/inbox-underlag'
import type { DocumentAttachment, DocumentUploadSource } from '@/types'
import { linkBasisColumns } from '@/lib/links/stamp'
import type { LinkBasisColumns } from '@/lib/links/link-basis'

export interface LinkDocumentInput {
  document_id: string
  journal_entry_id: string
  journal_entry_line_id?: string | null
  /**
   * The inbox item the caller says the document came from. It no longer
   * decides what is stamped (the items carrying the document are); it only
   * makes a link that stamped nothing worth a log line (see expectInboxItem).
   */
  inbox_item_id?: string | null
  /**
   * When another verifikat holds the document, link a byte-identical copy to
   * this one instead of refusing (crm#1171 item 9). A document nothing else
   * holds is linked itself, so the flag is safe to send on every call.
   */
  copy?: boolean
}

export interface LinkDocumentTarget {
  document: {
    id: string
    file_name: string
    mime_type: string | null
    /** What the document is, when read (receipt, bank_statement, ...); null until typed. */
    doc_type?: string | null
    journal_entry_id: string | null
    journal_entry_line_id: string | null
  }
  entry: {
    id: string
    entry_date: string
    description: string | null
    voucher_series: string | null
    voucher_number: number | null
    status: string
    fiscal_period_id: string | null
  }
}

/** The fiscal period a refused link targets, as fiscal_periods holds it. */
export interface LinkDocumentPeriod {
  id: string
  period_start: string
  is_closed: boolean
  locked_at: string | null
  closed_externally: boolean | null
  closing_entry_id: string | null
}

export type LinkDocumentRefusal =
  | {
      ok: false
      code: 'NOT_FOUND'
      details: { resource: 'document' | 'journal_entry' | 'journal_entry_line'; field?: string }
    }
  | {
      ok: false
      code: 'DOC_LINK_ALREADY_LINKED'
      details: {
        /** The verifikat holding the document, null when it cannot be read. */
        holder: DocumentLinkHolder | null
        current_journal_entry_id: string
        /** True when the holder is this verifikat and only the line would change. */
        line_change: boolean
      }
    }
  | { ok: false; code: 'PERIOD_LOCKED'; details: { period: LinkDocumentPeriod } }

export type LinkDocumentResult =
  | {
      ok: true
      dryRun: true
      target: LinkDocumentTarget
      /** The document a copy would be made of; null when the document itself is linked. */
      copy_of_document_id: string | null
    }
  | {
      ok: true
      dryRun: false
      target: LinkDocumentTarget
      /** The row now on the verifikat: the document itself, or its copy. */
      document: DocumentAttachment
      /** The document the row is a copy of; null when the document itself was linked. */
      copy_of_document_id: string | null
    }
  | LinkDocumentRefusal

/**
 * A lookup by id that failed only because no row can match: `.maybeSingle()`
 * found none (PGRST116) or the id is not a UUID (22P02). Any other database
 * failure is thrown with its SQLSTATE, so a timeout never reads as a wrong id.
 */
function isLookupMiss(error: { code?: string | null } | null): boolean {
  return !error || error.code === 'PGRST116' || error.code === '22P02'
}

/**
 * Every rule a link must pass, without writing anything: what a dry run, a
 * staging and the commit all ask first. Throws on a database failure.
 *
 * `asCopy`: the link will carry a copy of the document (see
 * linkDocumentCopyToVoucher), a new row, so where the source document is
 * held does not matter. Every other rule still applies.
 */
export async function checkDocumentLink(
  supabase: SupabaseClient,
  companyId: string,
  input: LinkDocumentInput,
  options: { asCopy?: boolean } = {},
): Promise<{ ok: true; target: LinkDocumentTarget } | LinkDocumentRefusal> {
  const [docRes, entryRes] = await Promise.all([
    supabase
      .from('document_attachments')
      .select('id, file_name, mime_type, doc_type, journal_entry_id, journal_entry_line_id')
      .eq('id', input.document_id)
      .eq('company_id', companyId)
      .maybeSingle(),
    supabase
      .from('journal_entries')
      .select('id, entry_date, description, voucher_series, voucher_number, status, fiscal_period_id')
      .eq('id', input.journal_entry_id)
      .eq('company_id', companyId)
      .maybeSingle(),
  ])
  if (!isLookupMiss(docRes.error)) throw dbError(docRes.error, 'document link: document lookup failed')
  if (!isLookupMiss(entryRes.error)) throw dbError(entryRes.error, 'document link: journal entry lookup failed')
  const document = (docRes.error ? null : docRes.data) as LinkDocumentTarget['document'] | null
  const entry = (entryRes.error ? null : entryRes.data) as LinkDocumentTarget['entry'] | null
  if (!document) return { ok: false, code: 'NOT_FOUND', details: { resource: 'document' } }
  if (!entry) return { ok: false, code: 'NOT_FOUND', details: { resource: 'journal_entry', field: 'journal_entry_id' } }

  const lineId = input.journal_entry_line_id ?? null
  if (lineId) {
    // The verifikat is company-checked above, so a line on it is the company's.
    const { data: line, error: lineError } = await supabase
      .from('journal_entry_lines')
      .select('id')
      .eq('id', lineId)
      .eq('journal_entry_id', entry.id)
      .maybeSingle()
    if (!isLookupMiss(lineError)) throw dbError(lineError, 'document link: journal entry line lookup failed')
    if (lineError || !line) {
      return { ok: false, code: 'NOT_FOUND', details: { resource: 'journal_entry_line', field: 'journal_entry_line_id' } }
    }
  }

  const heldElsewhere = document.journal_entry_id != null && document.journal_entry_id !== entry.id
  const lineChange =
    document.journal_entry_id === entry.id &&
    document.journal_entry_line_id != null &&
    document.journal_entry_line_id !== lineId
  if (!options.asCopy && (heldElsewhere || lineChange)) {
    const holderId = document.journal_entry_id as string
    // Read only to name the holder: the refusal does not depend on it.
    const { data: holderRow, error: holderError } = await supabase
      .from('journal_entries')
      .select('status, voucher_series, voucher_number')
      .eq('id', holderId)
      .eq('company_id', companyId)
      .maybeSingle()
    if (!isLookupMiss(holderError)) throw dbError(holderError, 'document link: holder lookup failed')
    const holder = holderRow
      ? { journal_entry_id: holderId, ...(holderRow as Omit<DocumentLinkHolder, 'journal_entry_id'>) }
      : null
    return {
      ok: false,
      code: 'DOC_LINK_ALREADY_LINKED',
      details: { holder, current_journal_entry_id: holderId, line_change: lineChange },
    }
  }

  if (entry.fiscal_period_id) {
    const { data: period, error: periodError } = await supabase
      .from('fiscal_periods')
      .select('id, period_start, is_closed, locked_at, closed_externally, closing_entry_id')
      .eq('id', entry.fiscal_period_id)
      .eq('company_id', companyId)
      .maybeSingle()
    if (!isLookupMiss(periodError)) throw dbError(periodError, 'document link: fiscal period lookup failed')
    const linkPeriod = (periodError ? null : period) as LinkDocumentPeriod | null
    if (linkPeriod && isPeriodLocked(linkPeriod)) {
      return { ok: false, code: 'PERIOD_LOCKED', details: { period: linkPeriod } }
    }
  }

  return { ok: true, target: { document, entry } }
}

/**
 * Link the document to the verifikat (and the line, when given), then stamp
 * the inbox items that carry the document. With `dryRun` every rule runs and
 * nothing is written. Throws when the write itself fails (a trigger that
 * refused a racing change, a database fault).
 *
 * With `input.copy`, a document another verifikat holds gets a byte-identical
 * copy on this one (linkDocumentCopyToVoucher, which needs `userId`, the
 * uploader of the copy); the result names the source in copy_of_document_id.
 * A line change on the same verifikat is refused either way.
 *
 * `expectInboxItem`: log a link that stamped no inbox item. Defaults to
 * whether the caller named one; the MCP doors pass true, since a document an
 * agent uploads always gets an inbox item, while a document uploaded straight
 * to the archive has none and is the normal case on v1 and the dashboard.
 *
 * `linkBasis`: why the document is the verifikat's underlag. Defaults to the
 * caller having named the verifikat (user_confirmed); a link the system
 * derived without a person naming it (a receipt a later export brought to a
 * booked card expense) passes system_derived.
 */
export async function linkDocumentToVoucher(
  supabase: SupabaseClient,
  companyId: string,
  input: LinkDocumentInput,
  options: { dryRun?: boolean; expectInboxItem?: boolean; userId?: string; linkBasis?: LinkBasisColumns } = {},
): Promise<LinkDocumentResult> {
  const check = await checkDocumentLink(supabase, companyId, input)
  if (!check.ok) {
    if (input.copy && check.code === 'DOC_LINK_ALREADY_LINKED' && !check.details.line_change) {
      if (options.dryRun) {
        const copyCheck = await checkDocumentLink(supabase, companyId, input, { asCopy: true })
        if (!copyCheck.ok) return copyCheck
        return { ok: true, dryRun: true, target: copyCheck.target, copy_of_document_id: input.document_id }
      }
      if (!options.userId) throw new Error('document link: a copy needs the acting user')
      const copied = await linkDocumentCopyToVoucher(supabase, companyId, options.userId, input, { linkBasis: options.linkBasis })
      if (!copied.ok) return copied
      return {
        ok: true,
        dryRun: false,
        target: copied.target,
        document: copied.document,
        copy_of_document_id: copied.source_document_id,
      }
    }
    return check
  }
  if (options.dryRun) return { ok: true, dryRun: true, target: check.target, copy_of_document_id: null }

  const document = await linkToJournalEntry(
    supabase,
    companyId,
    input.document_id,
    input.journal_entry_id,
    // The caller named this verifikat for this document; the request scope
    // says whether a person approved it or a client asserted it.
    options.linkBasis ?? linkBasisColumns('user_confirmed'),
    input.journal_entry_line_id ?? undefined,
  )
  // Best effort: the link is committed and is the legally relevant write.
  await stampInboxItemsForLinkedDocument(supabase, companyId, input.document_id, input.journal_entry_id, {
    expectInboxItem: options.expectInboxItem ?? Boolean(input.inbox_item_id),
  })
  return { ok: true, dryRun: false, target: check.target, document, copy_of_document_id: null }
}

export type LinkDocumentCopyResult =
  | {
      ok: true
      /** The row now on the verifikat: the new copy, or one already there. */
      document: DocumentAttachment
      source_document_id: string
      /** The source document and the verifikat, as the link rules read them. */
      target: LinkDocumentTarget
      /** True when the verifikat already held these exact bytes: nothing was written. */
      reused: boolean
    }
  | LinkDocumentRefusal

/**
 * The same underlag on a second verifikat (crm#1207): a rättelse verifikat
 * resting on the original's invoice, a bank statement covering several fees.
 * A document row holds one verifikat for good
 * (enforce_document_journal_entry_immutability), so the second verifikat gets
 * a row of its own: a byte-identical copy archived straight onto it, the
 * source left where it is. Agents used to get there by re-uploading, and the
 * upload door returns the existing document for identical bytes, so one
 * changed a byte to get a new id: an underlag that no longer matched what was
 * received (BFL 7 kap 1 § 3 st). Here the bytes are checked against the
 * source's SHA-256 before anything is written.
 *
 * Every link rule except "held elsewhere" applies (checkDocumentLink with
 * asCopy). A verifikat that already holds these bytes gets nothing new, and
 * the copy's id is derived from (source, verifikat), so a retried approval
 * converges on one row. No inbox item and no model pass: the booking is
 * known, as for the provider underlag import, and the type is the source's.
 */
export async function linkDocumentCopyToVoucher(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  input: LinkDocumentInput,
  /** Why the copy is the verifikat's underlag. Defaults to the caller having named the verifikat. */
  options: { linkBasis?: LinkBasisColumns } = {},
): Promise<LinkDocumentCopyResult> {
  const check = await checkDocumentLink(supabase, companyId, input, { asCopy: true })
  if (!check.ok) return check

  const source = await readCopySource(supabase, companyId, input.document_id)
  if (!source) return { ok: false, code: 'NOT_FOUND', details: { resource: 'document' } }

  const { data: present, error: presentError } = await supabase
    .from('document_attachments')
    .select('*')
    .eq('company_id', companyId)
    .eq('journal_entry_id', input.journal_entry_id)
    .eq('sha256_hash', source.sha256_hash)
    .eq('is_current_version', true)
    .limit(50)
  if (presentError) throw dbError(presentError, 'document copy: target lookup failed')
  const sameBytes = (present ?? []) as Array<DocumentAttachment & { link_struck_at?: string | null }>
  // A row of these bytes whose link was struck there is not the verifikat's
  // underlag (lib/documents/strike-link.ts): only an unstruck one is reused.
  const already = sameBytes.find((row) => !row.link_struck_at)
  if (already) return { ok: true, document: already, source_document_id: source.id, target: check.target, reused: true }
  // The copy's id is derived from its key, so a key a struck row already took
  // would answer with that row: after a strike the key names the struck rows,
  // and a retry still converges on one new copy.
  const struckIds = sameBytes.filter((row) => row.link_struck_at).map((row) => row.id).sort()
  const idempotencyKey = struckIds.length > 0
    ? `document-copy:${source.id}:${input.journal_entry_id}:after:${struckIds.join(',')}`
    : `document-copy:${source.id}:${input.journal_entry_id}`

  const document = await storeCopy(supabase, companyId, userId, source, {
    journal_entry_id: input.journal_entry_id,
    // A copy onto the verifikat the caller named.
    linkBasis: options.linkBasis ?? linkBasisColumns('user_confirmed'),
    ...(input.journal_entry_line_id ? { journal_entry_line_id: input.journal_entry_line_id } : {}),
    idempotency_key: idempotencyKey,
  })
  return { ok: true, document, source_document_id: source.id, target: check.target, reused: false }
}

/**
 * The underlag of a purchase booked again: its document still sits on the
 * verifikat a storno took out of the books, since a set link never changes,
 * so the verifikat that books the purchase now gets a copy of its own. False,
 * and nothing written, when the document is on no other verifikat or on one
 * that still books something (what that is, a person decides), is a
 * superseded version, or was struck from this verifikat before. Throws when
 * a read or the copy fails, or the verifikat's period is locked.
 */
export async function copyUnderlagOffSpentEntry(
  supabase: SupabaseClient,
  companyId: string,
  documentId: string,
  journalEntryId: string,
  linkBasis: LinkBasisColumns,
): Promise<boolean> {
  const { data: document, error: documentError } = await supabase
    .from('document_attachments')
    .select('journal_entry_id, is_current_version, sha256_hash')
    .eq('id', documentId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (documentError) throw dbError(documentError, 'underlag copy: document lookup failed')
  const holderId = (document?.journal_entry_id as string | null | undefined) ?? null
  if (!holderId || holderId === journalEntryId || document?.is_current_version === false) return false

  const { data: entries, error: entriesError } = await supabase
    .from('journal_entries')
    .select('id, status, user_id')
    .eq('company_id', companyId)
    .in('id', [holderId, journalEntryId])
  if (entriesError) throw dbError(entriesError, 'underlag copy: verifikat lookup failed')
  const rows = (entries ?? []) as Array<{ id: string; status: string; user_id: string }>
  const holder = rows.find((row) => row.id === holderId)
  const target = rows.find((row) => row.id === journalEntryId)
  if (!holder || !target || !SPENT_ENTRY_STATUSES.has(holder.status) || SPENT_ENTRY_STATUSES.has(target.status)) return false

  // A person who struck these bytes from the verifikat said they are not its
  // underlag; the document the bank row still names would bring them back.
  const { data: sameBytes, error: sameBytesError } = await supabase
    .from('document_attachments')
    .select('link_struck_at')
    .eq('company_id', companyId)
    .eq('journal_entry_id', journalEntryId)
    .eq('sha256_hash', document?.sha256_hash)
    .limit(50)
  if (sameBytesError) throw dbError(sameBytesError, 'underlag copy: target lookup failed')
  const onTarget = (sameBytes ?? []) as Array<{ link_struck_at: string | null }>
  if (onTarget.length > 0 && onTarget.every((row) => row.link_struck_at)) return false

  // The copy is filed by whoever booked the verifikat it is made for.
  const copied = await linkDocumentCopyToVoucher(
    supabase,
    companyId,
    target.user_id,
    { document_id: documentId, journal_entry_id: journalEntryId },
    { linkBasis },
  )
  if (!copied.ok) throw new Error(`underlag copy: refused (${copied.code})`)
  return true
}

/**
 * Put the document a verifikat was just booked from on it: the document
 * itself, or its copy when a reversed verifikat keeps it
 * (copyUnderlagOffSpentEntry). A document another live verifikat holds is
 * refused as linkToJournalEntry refuses it.
 */
export async function linkBookedUnderlag(
  supabase: SupabaseClient,
  companyId: string,
  documentId: string,
  journalEntryId: string,
  linkBasis: LinkBasisColumns,
): Promise<void> {
  try {
    await linkToJournalEntry(supabase, companyId, documentId, journalEntryId, linkBasis)
  } catch (error) {
    if (!(error instanceof DocumentAlreadyLinkedError)) throw error
    if (!(await copyUnderlagOffSpentEntry(supabase, companyId, documentId, journalEntryId, linkBasis))) throw error
  }
}

/**
 * A byte-identical copy of a document on no verifikat yet: the underlag of a
 * supplier invoice registered again from a document another verifikat holds
 * for good, when the new registration posts no verifikat of its own now (a
 * deferring company, kontantmetoden). The invoice names the copy, and its
 * booking anchors it later as it anchors any invoice's document
 * (anchorSupplierInvoiceDocument). The copy's id is derived from (source,
 * `scope`), so a retry converges on one row. Null when the source is not the
 * company's. Throws when the bytes cannot be read or fail their check.
 */
export async function archiveDocumentCopy(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  documentId: string,
  scope: string,
): Promise<DocumentAttachment | null> {
  const source = await readCopySource(supabase, companyId, documentId)
  if (!source) return null
  return storeCopy(supabase, companyId, userId, source, { idempotency_key: scopedCopyKey(source.id, scope) })
}

const scopedCopyKey = (sourceId: string, scope: string) => `document-copy:${sourceId}:${scope}`

/** The id of the copy archiveDocumentCopy makes of `documentId` (content `sha256Hash`) for `scope`, made yet or not. */
export function scopedDocumentCopyId(companyId: string, documentId: string, sha256Hash: string, scope: string): Promise<string> {
  return deterministicDocumentId(companyId, scopedCopyKey(documentId, scope), sha256Hash)
}

interface CopySource {
  id: string
  storage_path: string
  sha256_hash: string
  file_name: string
  mime_type: string | null
  upload_source: DocumentUploadSource | null
  doc_type: string | null
  journal_entry_id: string | null
  journal_entry_line_id: string | null
}

/** The document a copy is made of, typed as the copy will be; null when it is not the company's. */
async function readCopySource(supabase: SupabaseClient, companyId: string, documentId: string): Promise<CopySource | null> {
  const { data: sourceRow, error: sourceError } = await supabase
    .from('document_attachments')
    .select('id, storage_path, sha256_hash, file_name, mime_type, upload_source, doc_type, journal_entry_id, journal_entry_line_id')
    .eq('id', documentId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (!isLookupMiss(sourceError)) throw dbError(sourceError, 'document copy: source lookup failed')
  const source = (sourceError ? null : sourceRow) as CopySource | null
  if (!source) return null
  // The copy is the same document, so it takes the type the source has: on
  // its row, or on its classification when a period lock kept it off the row.
  // Nothing types it later: the classifier skips a booked document until
  // someone opens it.
  await fillTypeFromClassification(supabase, [source])
  return source
}

/**
 * Archive the source's bytes as a row of their own, checked against the
 * source's SHA-256 before anything is written. No inbox item and no model
 * pass: the booking is known, and the type is the source's.
 */
async function storeCopy(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  source: CopySource,
  link: { journal_entry_id?: string; journal_entry_line_id?: string; linkBasis?: LinkBasisColumns; idempotency_key: string },
): Promise<DocumentAttachment> {
  // The row was read through the caller's client, company-scoped; the
  // service role only fetches the bytes that row names (as the upload
  // completion does), and only from a key inside the company (storage-key.ts).
  const { blob, error: downloadError } = await downloadDocumentObject(createServiceClientNoCookies(), source.storage_path, companyId)
  if (downloadError || !blob) {
    throw new Error(`document copy: failed to read the source file: ${downloadError?.message ?? 'no data returned'}`)
  }
  const buffer = await blob.arrayBuffer()
  if ((await computeSHA256(buffer)) !== source.sha256_hash) {
    throw new Error('document copy: the source file failed its integrity check')
  }

  return uploadDocument(
    supabase,
    userId,
    companyId,
    { name: source.file_name, buffer, type: source.mime_type ?? undefined },
    {
      upload_source: source.upload_source ?? 'api',
      ...(link.journal_entry_id ? { journal_entry_id: link.journal_entry_id, linkBasis: link.linkBasis } : {}),
      ...(link.journal_entry_line_id ? { journal_entry_line_id: link.journal_entry_line_id } : {}),
      idempotency_key: link.idempotency_key,
      extractionOwner: 'none',
      ...(source.doc_type ? { doc_type: source.doc_type } : {}),
    },
  )
}
