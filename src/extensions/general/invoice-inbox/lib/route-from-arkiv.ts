import type { SupabaseClient } from '@supabase/supabase-js'
import { arkivSectionRollout, isArkivSectionEnabled } from '@/lib/arkiv/flag'
import { resolveInboxKind, type InboxKindSource } from '@/lib/documents/inbox-kind'
import { placedByAPerson, type SortedItemFields } from '@/lib/intake/sorted-place'
import { declaredKindOf, inboxSawABill, leavesForDokument, putInUnderlagByAPerson } from '@/lib/intake/sorter'
import { inboxSourceForIntake, intakeSourceFromUploadSource } from '@/lib/intake/sources'
import { isInboxItemTaken, isOpenInboxItem, whereInboxItemFree, whereInboxItemOpen } from '@/lib/documents/inbox-item-state'
import { carryReadingToQueuedItems } from '@/lib/documents/inbox-extraction/carry-to-queue'
import { hasQueuedOrBookedTwin } from '@/lib/documents/queued-inbox-item'
import { proposeBankMatchForInboxItem } from '@/lib/operations/inbox-bank-match'
import { matchSupplierId, supplierIdentityFrom } from '@/lib/suppliers/match-supplier'
import { isArchiveOnlyUpload } from '@/lib/documents/archive-only'
import { documentsHeldByOpenExpenseReports } from '@/lib/documents/expense-report-hold'
import { isIssuedInvoiceCopy } from '@/lib/documents/issued-invoice-copy'
import { wasTakenOutOfInbox } from '@/lib/documents/inbox-taken-out'
import { UNDERLAG_DOC_TYPES } from '@/lib/documents/classify/taxonomy'

/**
 * Arkiv phase 7: the queue is decided by what the document is, not by the
 * door it came through. Once Arkiv has said what a document is, a receipt
 * or invoice that arrived any other way is queued in Underlag; an agreement,
 * registration, decision or minutes that arrived through the inbox leaves
 * the queue for its own page in Arkiv, and can come back if a person
 * retypes it. Nothing here books or deletes anything.
 *
 * A document leaves Underlag only for a page the company can open: the
 * shelf types documents for every company, but the Dokument section (where
 * a routed document is shown and retyped) is open only for the companies in
 * ARKIV_COMPANY_IDS. Outside it the document stays in Underlag, and the
 * sweep brings back what was routed before (requeueHiddenRoutedItems).
 */
export const VOUCHER_TYPES: ReadonlySet<string> = new Set(UNDERLAG_DOC_TYPES)

/**
 * Whether the inbox reader saw a bill in it (inboxSawABill) and whether a person filed it by hand
 * (putInUnderlagByAPerson) are the inflow sorter's (lib/intake/sorter.ts), and so is the rule that moves an open
 * item to Dokument (leavesForDokument): this routing asks it, and the sorter's content stage decides by it.
 */
export { inboxSawABill, putInUnderlagByAPerson }

/**
 * A person decided it is handled in Underlag: filed it there by hand (putInUnderlagByAPerson), or put it back there
 * or marked its task Klar (placedByAPerson). The model's type never takes it out; the person's own in Dokument may
 * (leavesForDokument).
 */
function keptByAPerson(item: Parameters<typeof putInUnderlagByAPerson>[0] & SortedItemFields, documentUploadSource: string | null | undefined): boolean {
  return putInUnderlagByAPerson(item, documentUploadSource) || placedByAPerson(item)
}

export type RouteOutcome =
  | 'queued'
  | 'requeued'
  | 'retyped'
  | 'already_queued'
  | 'booked'
  | 'duplicate_of_queued_or_booked'
  | 'routed_to_arkiv'
  | 'left'
  /** Its inbox item was taken out and not put back (wasTakenOutOfInbox): the model's type files nothing again. */
  | 'taken_out'
  | 'not_found'

/** The queue item's hint for a voucher type: a credit note comes from a supplier, so its hint is supplier_invoice. */
const kindHintFor = (docType: string): 'receipt' | 'supplier_invoice' => (docType === 'receipt' ? 'receipt' : 'supplier_invoice')

/**
 * What a person's type in Dokument writes on the open queue item, so Underlag shows what they said: the badge,
 * the type filter and the "Vem betalade?" default all read resolveInboxKind, not the document's type. The hint
 * carries it (it wins over the inbox reader and survives a re-read); the reading's label is set too only when the
 * hint alone would still resolve to something else, a credit note being a supplier document the reading refines,
 * as the insert below does (#2980). Null when the item already says it. Negative amounts still read as a credit:
 * a payable below zero does not exist, whoever typed it.
 */
export function personsAnswer(
  docType: string,
  item: { kind_hint?: string | null; extracted_data?: Record<string, unknown> | null },
  documentReading: Record<string, unknown> | null,
): { kind_hint?: 'receipt' | 'supplier_invoice'; extracted_data?: Record<string, unknown> } | null {
  const hint = kindHintFor(docType)
  const reading = item.extracted_data ?? documentReading
  const relabel = !!reading && reading.documentKind !== docType && resolveInboxKind({ kind_hint: hint, extracted_data: reading } as InboxKindSource) !== docType
  if (item.kind_hint === hint && !relabel) return null
  return {
    kind_hint: item.kind_hint === hint ? undefined : hint,
    extracted_data: relabel ? { ...reading, documentKind: docType } : undefined,
  }
}

/**
 * Only a document classified within a day of arriving is put in the queue as new work. The Arkiv backfill
 * types documents uploaded long before, and queueing those handed companies to-dos nobody asked for
 * overnight (seen 2026-09-25, 85 of them one company's upload from eight days earlier). An old document
 * a person wants booked is booked from Arkiv, not pushed into their queue by a background job.
 */
export const QUEUE_NEW_WITHIN_MS = 24 * 60 * 60 * 1000

interface DocumentRow {
  id: string
  user_id: string | null
  created_at?: string | null
  journal_entry_id: string | null
  extracted_data: Record<string, unknown> | null
  extraction_model?: string | null
  upload_source?: string | null
  file_name?: string | null
  sha256_hash?: string | null
}

interface ItemRow {
  id: string
  source?: string | null
  channel_context?: { intake_source?: unknown; channel?: unknown } | null
  kind_hint?: string | null
  extracted_data?: Record<string, unknown> | null
  routed_to_arkiv_at: string | null
  created_supplier_invoice_id: string | null
  created_journal_entry_id: string | null
  matched_transaction_id: string | null
  sort_reason?: string | null
  handled_at?: string | null
}

export async function routeClassifiedDocument(
  supabase: SupabaseClient,
  input: { documentId: string; companyId: string; userId: string | null; docType: string; admission: 'admitted' | 'held'; decidedBy?: 'model' | 'human' },
): Promise<RouteOutcome> {
  const { data: doc, error: docError } = await supabase
    .from('document_attachments')
    .select('id, user_id, journal_entry_id, extracted_data, extraction_model, created_at, upload_source, file_name, sha256_hash')
    .eq('id', input.documentId)
    .eq('company_id', input.companyId)
    .maybeSingle()
  if (docError) throw new Error(`document fetch failed: ${docError.message}`)
  if (!doc) return 'not_found'
  const d = doc as DocumentRow
  const { data: rows, error: itemsError } = await supabase
    .from('invoice_inbox_items')
    .select('id, source, channel_context, kind_hint, extracted_data, routed_to_arkiv_at, created_supplier_invoice_id, created_journal_entry_id, matched_transaction_id, sort_reason, handled_at')
    .eq('company_id', input.companyId)
    .eq('document_id', input.documentId)
  if (itemsError) throw new Error(`inbox items fetch failed: ${itemsError.message}`)
  const items = (rows ?? []) as ItemRow[]
  const now = new Date().toISOString()

  if (VOUCHER_TYPES.has(input.docType) && input.admission === 'admitted') {
    if (d.journal_entry_id || items.some(isInboxItemTaken)) return 'booked'
    const open = items.find((i) => !isInboxItemTaken(i))
    if (open) {
      // Only a person's type is written on the item: a model's type never overrides the inbox reader, since where
      // the two readers disagree a person decides (inboxSawABill). Retyping in Dokument is the only place a person
      // can state the type, so without this Underlag kept showing what the reader had guessed.
      const answer = input.decidedBy === 'human' ? personsAnswer(input.docType, open, d.extracted_data) : null
      if (!open.routed_to_arkiv_at && !answer) return 'already_queued'
      // Guarded on the open-item predicate like the duplicate-upload hint (upload-and-extract.ts): an item booked
      // or matched since it was read keeps what it was booked as. A voucher type belongs in Underlag, so the
      // routing is cleared either way; undefined is dropped by supabase-js, so only what the answer changes moves.
      const { data: updated, error } = await whereInboxItemFree(
        supabase
          .from('invoice_inbox_items')
          .update({
            routed_to_arkiv_at: null,
            routed_doc_type: null,
            kind_hint: answer?.kind_hint,
            extracted_data: answer?.extracted_data,
          })
          .eq('id', open.id)
          .eq('company_id', input.companyId),
      ).select('id')
      if (error) throw new Error(`inbox item update failed: ${error.message}`)
      if (((updated as Array<{ id: string }> | null) ?? []).length === 0) return 'booked'
      return open.routed_to_arkiv_at ? 'requeued' : 'retyped'
    }
    if (d.created_at && Date.now() - new Date(d.created_at).getTime() > QUEUE_NEW_WITHIN_MS) return 'left'
    // An agent archived it for a verifikat that is already posted and links it next (archive_only on the MCP upload,
    // lib/documents/archive-only.ts): the model's type files nothing in Underlag meanwhile. A person's type in
    // Dokument still queues it, and it stays listed in Dokument and in gnubok_list_records either way.
    if (input.decidedBy !== 'human' && isArchiveOnlyUpload(d)) return 'left'
    // A byte-identical copy of a document that is already booked or already has its place in the queue gets no
    // second item: queueing it is a double-booking risk. Not every upload door dedupes on content, so the routing
    // that would put the copy in front of a person checks it here.
    if (await hasQueuedOrBookedTwin(supabase, input.companyId, d)) return 'duplicate_of_queued_or_booked'
    // The receipt of an expense an employee sent in is decided under Utlägg while its report is open: whoever
    // typed it, a model or a person in Dokument, nothing is queued for it here (lib/documents/expense-report-hold.ts).
    if ((await documentsHeldByOpenExpenseReports(supabase, input.companyId, [input.documentId])).has(input.documentId)) return 'left'
    // The archived copy of an invoice the company issued (an invoice delivery holds it: lib/documents/issued-invoice-copy.ts)
    // is filed on that invoice, which is booked through its own flow. The model can type the company's own invoice as a
    // supplier invoice or a credit note, and queueing it put the company's sales in Underlag as purchases to book. A
    // person's type in Dokument still queues it, as for an archive-only upload.
    if (input.decidedBy !== 'human' && (await isIssuedInvoiceCopy(supabase, input.companyId, input.documentId))) return 'left'
    // Its inbox item was taken out (a person's "Ta bort från Inkorgen", or the inflow sorter's for a copy of a booked
    // purchase or a private purchase): the model's type that lands after it never files it again, which undid the
    // removal seconds after it was made. Senast borttagna puts it back, and so does a person's type in Dokument.
    const takenOut = await wasTakenOutOfInbox(supabase, input.companyId, input.documentId)
    if (takenOut && input.decidedBy !== 'human') return 'taken_out'
    // The door the document came through, not 'upload' for all of them: the source column keeps the closest value
    // its CHECK allows, and the canonical door rides beside it in channel_context (lib/intake/sources.ts).
    const intakeSource = intakeSourceFromUploadSource(d.upload_source, { fileName: d.file_name }) ?? 'upload'
    const { error } = await supabase.from('invoice_inbox_items').insert({
      company_id: input.companyId,
      user_id: input.userId || d.user_id,
      status: 'received',
      source: inboxSourceForIntake(intakeSource),
      channel_context: { intake_source: intakeSource },
      document_id: input.documentId,
      kind_hint: kindHintFor(input.docType),
      // A credit note is a supplier document (the hint) that credits an
      // invoice: the reading carries what Arkiv says it is, so the inbox
      // offers Kreditera instead of a new payable (issue #2980).
      extracted_data:
        input.docType === 'credit_note' && d.extracted_data
          ? { ...d.extracted_data, documentKind: 'credit_note' }
          : (d.extracted_data ?? null),
      extraction_skipped: d.extracted_data == null,
      // Put back by a person: it stays (placedByAPerson), as from Senast borttagna. undefined is dropped by supabase-js.
      sorted_as: takenOut ? 'inkommande' : undefined,
      sort_reason: takenOut ? 'person_returned' : undefined,
      sort_confidence: takenOut ? 'exact' : undefined,
      sorted_at: takenOut ? now : undefined,
    })
    if (error) throw new Error(`inbox item insert failed: ${error.message}`)
    if (d.extracted_data == null) await fillIfReadSince(supabase, input.companyId, input.documentId)
    return 'queued'
  }

  const dokumentSectionOpen = isArkivSectionEnabled(input.companyId)
  if (!dokumentSectionOpen) return 'left'
  const waiting = items.filter(
    (i) =>
      isOpenInboxItem(i) &&
      leavesForDokument({
        reading: i.extracted_data ?? d.extracted_data,
        docType: input.docType,
        decidedBy: input.decidedBy ?? 'model',
        declaredKind: declaredKindOf(i),
        personUpload: keptByAPerson(i, d.upload_source),
        dokumentSectionOpen,
      }) !== null,
  )
  if (waiting.length === 0) return 'left'
  const { error } = await supabase
    .from('invoice_inbox_items')
    .update({ routed_to_arkiv_at: now, routed_doc_type: input.docType })
    .in(
      'id',
      waiting.map((i) => i.id),
    )
  if (error) throw new Error(`inbox item update failed: ${error.message}`)
  return 'routed_to_arkiv'
}

/**
 * Queued unread: the document is usually still being read (document-extraction runs beside the classifier and
 * fills the item when its reading lands, lib/documents/inbox-extraction/carry-to-queue.ts). A reading that landed
 * between the fetch above and the insert found no item to fill, so one look after filing closes that gap: whichever
 * finishes second fills the item. Best effort, never the routing's failure: the inbox list shows the document's
 * reading either way.
 */
async function fillIfReadSince(supabase: SupabaseClient, companyId: string, documentId: string): Promise<void> {
  try {
    const { data } = await supabase.from('document_attachments').select('extracted_data').eq('id', documentId).eq('company_id', companyId).maybeSingle()
    const reading = (data as { extracted_data?: Record<string, unknown> | null } | null)?.extracted_data ?? null
    if (!reading) return
    const filled = await carryReadingToQueuedItems(
      supabase,
      { companyId, documentId, reading },
      { supplierFor: () => matchSupplierId(supabase, companyId, supplierIdentityFrom(reading.supplier)) },
    )
    for (const itemId of filled) await proposeBankMatchForInboxItem(supabase, companyId, itemId)
  } catch {
    // The reader fills it when it lands, and the list reads the document's reading meanwhile.
  }
}

/**
 * The sweep's catch-up: queue rows whose document Arkiv has since classified
 * as something not booked from here (a handler that was not wired, an event
 * lost in a deploy) leave the queue the same way the live route does, for
 * the companies that see the Dokument section and no others.
 */
export async function routeStaleQueueItems(supabase: SupabaseClient): Promise<number> {
  const section = arkivSectionRollout()
  if (section !== 'all' && section.length === 0) return 0
  let query = whereInboxItemOpen(
    supabase
      .from('invoice_inbox_items')
      .select('id, document_id, source, channel_context, kind_hint, extracted_data, sort_reason, handled_at, document_attachments!inner(doc_type, admission_state, upload_source)')
      .not('document_id', 'is', null),
  )
  if (section !== 'all') query = query.in('company_id', section)
  const { data, error } = await query.limit(500)
  if (error) throw new Error(`stale queue select failed: ${error.message}`)
  type StaleDocument = { doc_type: string | null; admission_state: string; upload_source?: string | null }
  const rows = (data ?? []) as unknown as Array<{
    id: string
    source?: string | null
    channel_context?: { intake_source?: unknown; channel?: unknown } | null
    kind_hint?: string | null
    extracted_data?: Record<string, unknown> | null
    sort_reason?: string | null
    handled_at?: string | null
    document_attachments: StaleDocument | StaleDocument[]
  }>
  const byType = new Map<string, string[]>()
  for (const r of rows) {
    const doc = Array.isArray(r.document_attachments) ? r.document_attachments[0] : r.document_attachments
    if (!doc?.doc_type || doc.admission_state !== 'admitted' || VOUCHER_TYPES.has(doc.doc_type)) continue
    // The catch-up cannot tell who typed the document: read as the model's, so what a person decided the place of is
    // left to the live route, which moves it on a person's type only. The query holds the companies that see the section.
    const leaves = leavesForDokument({
      reading: r.extracted_data,
      docType: doc.doc_type,
      decidedBy: 'model',
      declaredKind: declaredKindOf(r),
      personUpload: keptByAPerson(r, doc.upload_source),
      dokumentSectionOpen: true,
    })
    if (!leaves) continue
    byType.set(doc.doc_type, [...(byType.get(doc.doc_type) ?? []), r.id])
  }
  let routed = 0
  const now = new Date().toISOString()
  for (const [docType, ids] of byType) {
    const { error: updateError } = await supabase.from('invoice_inbox_items').update({ routed_to_arkiv_at: now, routed_doc_type: docType }).in('id', ids)
    if (updateError) throw new Error(`stale queue update failed: ${updateError.message}`)
    routed += ids.length
  }
  return routed
}

/**
 * The other half of the rule above: a routed row of a company that does not
 * see the Dokument section comes back to Underlag. It heals the rows routed
 * before the rule (every company since the shelf opened for all on
 * 2026-09-23) and a company taken off ARKIV_COMPANY_IDS later, so a routed
 * row always points at a page the company can open. Booked rows are cleared
 * too: they are shown among the booked ones instead of nowhere.
 */
export async function requeueHiddenRoutedItems(supabase: SupabaseClient): Promise<number> {
  const section = arkivSectionRollout()
  if (section === 'all') return 0
  // A bounded batch per pass, like the catch-up above: the sweep runs every two minutes and drains a backlog
  // (a large company taken off the list) in steps instead of one update that could time out and leave it all hidden.
  const hidden = supabase.from('invoice_inbox_items').select('id').not('routed_to_arkiv_at', 'is', null)
  const outside = section.length > 0 ? hidden.not('company_id', 'in', `(${section.map((id) => `"${id}"`).join(',')})`) : hidden
  const { data, error } = await outside.limit(500)
  if (error) throw new Error(`routed item requeue select failed: ${error.message}`)
  const ids = ((data ?? []) as Array<{ id: string }>).map((r) => r.id)
  if (ids.length === 0) return 0
  const { error: updateError } = await supabase.from('invoice_inbox_items').update({ routed_to_arkiv_at: null, routed_doc_type: null }).in('id', ids)
  if (updateError) throw new Error(`routed item requeue failed: ${updateError.message}`)
  return ids.length
}
