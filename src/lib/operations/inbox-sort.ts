/**
 * The inflow sorter on an inbox item (lib/intake/sorter.ts), for every door
 * that files through the inbox's pipeline: the inkorgsadress, the Gmail
 * reader, an .eml, an upload, WhatsApp and the partner API all land their
 * reading in uploadAndExtract (invoice-inbox/lib/upload-and-extract.ts),
 * which calls sortInboxItem once the reading and the bank proposal are on the
 * item, on the synchronous path and on the deferred one alike.
 *
 * The facts come from the lookups that already exist, bound here once (the
 * supplier-invoices block and the inbox may not import each other): the
 * supplier card's registered invoice by number and OCR (duplicate-lookup.ts),
 * the credit target (credit-target.ts), the bank proposal stored on the item
 * (inbox-bank-match), Arkiv's type of the document, and whether a person
 * filed it by hand. What the door said the document is (a digital mailbox's
 * own kind) is read from the item's channel_context (doorContextOf). sortReading decides; this module only writes the
 * decision on the item, filtered by company, and records it as
 * DocumentSorted in processing_history (codes, ids and the rules version,
 * never text).
 *
 * What it writes is the decision columns and nothing else: what the door
 * filed, the reading, the bank proposal and the arrival stay as they were.
 * Behind the inflow_sorter switch (lib/env/inflow-sorter-switch.ts): for a
 * company switched off nothing is read or written.
 *
 * The one act: an exact link_invoice decision sets the supplier invoice the
 * item concerns. A credit note's link only names the invoice its credit flow
 * opens with; a reminder's or a copy's takes the item out of the to-do lists
 * (LINK_EXACT_REMINDERS_BY_ITSELF), to Gjort with Ångra (returnToInbox). A
 * task waits in Att göra until a person marks it Klar (setTaskHandled, with
 * its Ångra in Gjort) or puts it back in Inkommande (returnToInbox).
 *
 * Before it sorts, a mail from the connected mailbox that reads as no business
 * document (./inbox-no-document.ts), a copy of a purchase booked already
 * (./inbox-copy.ts) and a private purchase out of the owner's own mailbox
 * (./inbox-private.ts) are taken out of the Inkorg, as a person's "Ta bort ur
 * Inkorgen" would. Never an item a person has decided the place of
 * (placedByAPerson): one put back from Senast borttagna stays.
 *
 * Best effort by design, like the bank proposal: a failure is logged and
 * never fails the door that filed the item.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { isArkivSectionEnabled } from '@/lib/arkiv/flag'
import { UNDERLAG_DOC_TYPES } from '@/lib/documents/classify/taxonomy'
import { storedBankMatch, type BankMatchItemRow } from '@/lib/documents/inbox-bank-match'
import { whereInboxItemOpen } from '@/lib/documents/inbox-item-state'
import { isInboxOneQuestionEnabled } from '@/lib/env/inbox-one-question-switch'
import { isInflowSorterEnabled } from '@/lib/env/inflow-sorter-switch'
import { intakeSourceForInboxItem, type IntakeSourceId } from '@/lib/intake/sources'
import { LINK_BY_ITSELF_REASONS, placedByAPerson, whereNotPlacedByAPerson, type SortedItemFields } from '@/lib/intake/sorted-place'
import {
  doorContextOf,
  putInUnderlagByAPerson,
  sortLookups,
  sortReading,
  SORT_RULES_VERSION,
  type SortableReading,
  type SortDecision,
  type SortFacts,
} from '@/lib/intake/sorter'
import { createLogger, type Logger } from '@/lib/logger'
import { appendProcessingHistory } from '@/lib/processing-history/append'
import { resolveInboxCreditTarget } from '@/lib/supplier-invoices/credit-target'
import { lookupSupplierInvoiceDuplicates } from '@/lib/supplier-invoices/duplicate-lookup'
import { proposeSupplierInvoiceForInboxItem } from './inbox-supplier-invoice-proposal'
import { removeCopyOfBookedPurchase } from './inbox-copy'
import { answerInboxDocument } from './inbox-question'
import { takeOutNoDocument } from './inbox-no-document'
import { takeOutPrivatePurchase } from './inbox-private'
import type { ProcessingHistoryActor } from '@/types'
import type { OperationOutcome } from './types'

/**
 * Whether an exact reminder or copy is linked to its supplier invoice by
 * itself, as the sorter reads it (true), or only proposed, for a person to
 * link with one press (false: the decision is written, the link is not, and
 * the item stays in Inkommande as before). A link books nothing and Gjort
 * offers Ångra. The one place the choice is made.
 */
export const LINK_EXACT_REMINDERS_BY_ITSELF = true

const defaultLog = createLogger('inbox.sort')

const UNDERLAG: ReadonlySet<string> = new Set(UNDERLAG_DOC_TYPES)

/** The item columns the sorter is given its facts from. */
const ITEM_COLUMNS =
  'id, document_id, source, channel_context, kind_hint, extracted_data, matched_supplier_id, matched_transaction_id, created_supplier_invoice_id, created_journal_entry_id, routed_to_arkiv_at, bank_match_transaction_id, bank_match_basis, bank_match_evidence_level, bank_match_source_key, sorted_as, sort_reason, sort_confidence, concerns_supplier_invoice_id, handled_at'

type ItemRow = BankMatchItemRow & {
  id: string
  document_id: string | null
  source: string | null
  channel_context: { intake_source?: unknown; channel?: unknown; mailbox_kind?: unknown } | null
  kind_hint: string | null
  extracted_data: Record<string, unknown> | null
  matched_supplier_id: string | null
  matched_transaction_id: string | null
  sorted_as: string | null
  sort_reason: string | null
  sort_confidence: string | null
  concerns_supplier_invoice_id: string | null
  handled_at: string | null
}

interface DocumentRow {
  upload_source: string | null
  file_name: string | null
  doc_type: string | null
  admission_state: string | null
}

/** The supplier invoice an exact link_invoice decision sets on the item, or null for no link. */
export function linkOf(decision: SortDecision): string | null {
  if (decision.destination !== 'link_invoice' || decision.confidence !== 'exact') return null
  if (!decision.target || !('supplierInvoiceId' in decision.target)) return null
  const reminderOrCopy = LINK_BY_ITSELF_REASONS.has(decision.reason)
  if (reminderOrCopy && !LINK_EXACT_REMINDERS_BY_ITSELF) return null
  return decision.target.supplierInvoiceId
}

/** What the reading's figures say for the duplicate lookup. */
function lookupInputOf(reading: SortableReading) {
  const total = reading.totals?.total
  return {
    number: reading.invoice?.invoiceNumber ?? null,
    reference: reading.invoice?.paymentReference ?? null,
    invoiceDate: reading.invoice?.invoiceDate ?? null,
    total: typeof total === 'number' && Number.isFinite(total) ? total : null,
    currency: reading.invoice?.currency ?? null,
  }
}

/** The facts the sorter's rules read for the item, each looked up only when a rule reads it (sortLookups). */
async function factsFor(supabase: SupabaseClient, companyId: string, item: ItemRow, document: DocumentRow | null): Promise<SortFacts> {
  const reading = item.extracted_data as SortableReading | null
  const supplierId = item.matched_supplier_id
  const asks = sortLookups(reading, item.kind_hint, doorContextOf(item.channel_context))
  const [registeredInvoice, creditTarget] = await Promise.all([
    asks.registeredInvoice && supplierId && reading
      ? lookupSupplierInvoiceDuplicates(supabase, companyId, { supplierId, ...lookupInputOf(reading) })
      : Promise.resolve(null),
    asks.creditTarget ? resolveInboxCreditTarget(supabase, companyId, item) : Promise.resolve(null),
  ])
  const proposal = storedBankMatch(item)
  const arkivType = document?.doc_type && document.admission_state === 'admitted' ? document.doc_type : null
  return {
    personUpload: putInUnderlagByAPerson(item, document?.upload_source),
    supplierId,
    registeredInvoice,
    creditTarget,
    bankMatch: item.matched_transaction_id
      ? { transactionId: item.matched_transaction_id, level: 'paired' }
      : proposal
        ? { transactionId: proposal.transactionId, level: proposal.evidenceLevel }
        : null,
    // Who typed it is not stored: Arkiv's own type counts as the model's.
    arkiv: arkivType ? { docType: arkivType, underlag: UNDERLAG.has(arkivType), decidedBy: 'model' } : null,
    dokumentSectionOpen: isArkivSectionEnabled(companyId),
  }
}

/** The audit record of a decision: codes, ids and the rules version, never text. */
async function recordDecision(
  companyId: string,
  item: { id: string; document_id: string | null },
  decision: Pick<SortDecision, 'destination' | 'reason' | 'confidence' | 'target'>,
  facts: { door: IntakeSourceId | null; linkedTo: string | null; actor: ProcessingHistoryActor },
  log: Pick<Logger, 'warn'>,
): Promise<void> {
  const target = decision.target
  try {
    await appendProcessingHistory({
      companyId,
      correlationId: crypto.randomUUID(),
      aggregateType: 'Document',
      aggregateId: item.document_id ?? item.id,
      eventType: 'DocumentSorted',
      payload: {
        inbox_item_id: item.id,
        document_id: item.document_id,
        door: facts.door,
        destination: decision.destination,
        reason: decision.reason,
        confidence: decision.confidence,
        target_supplier_invoice_id: target && 'supplierInvoiceId' in target ? target.supplierInvoiceId : null,
        target_transaction_id: target && 'transactionId' in target ? target.transactionId : null,
        linked_supplier_invoice_id: facts.linkedTo,
        rules_version: SORT_RULES_VERSION,
      },
      actor: facts.actor,
      occurredAt: new Date(),
    })
  } catch (err) {
    log.warn('inbox sort: DocumentSorted not recorded', { inboxItemId: item.id, reason: err instanceof Error ? err.message : String(err) })
  }
}

export interface InboxSortOutcome {
  decision: SortDecision
  /** The supplier invoice the item was linked to; null for no link. */
  linkedTo: string | null
  /** The item already stood so: nothing was written or recorded again. */
  unchanged: boolean
}

/** Whether the item already carries this decision, its link included. */
function standsSo(item: ItemRow, decision: SortDecision, linkedTo: string | null): boolean {
  return (
    item.sorted_as === decision.destination &&
    item.sort_reason === decision.reason &&
    item.sort_confidence === decision.confidence &&
    (item.concerns_supplier_invoice_id ?? null) === linkedTo
  )
}

/**
 * Sort an inbox item whose reading has landed or was corrected, and write the
 * decision on it: where it arrives (uploadAndExtract; the Peppol cron after
 * its delivery and bank check; the receipt hunt after its insert), and again
 * where a person corrects the reading or it is read again. Null when the company is
 * not switched on, the item is not there, something holds it (booked,
 * matched, taken by Arkiv), a person has decided its place (Ångra, Lägg i
 * Inkommande, Klar, put back from Senast borttagna), or a read or the write
 * failed. A decision the item already carries is neither written nor recorded
 * again, so a reading that lands twice records one DocumentSorted. Never throws.
 */
export async function sortInboxItem(
  supabase: SupabaseClient,
  companyId: string,
  inboxItemId: string,
  log: Pick<Logger, 'warn'> = defaultLog,
  /** `asked`: the one question was asked where the reading landed (placeOnArrival), so it is not asked again. */
  options: { asked?: boolean } = {},
): Promise<InboxSortOutcome | null> {
  if (!isInflowSorterEnabled(companyId)) return null
  try {
    // A person's own decision first: what they put back is not taken out again, nor sorted.
    const place = await supabase.from('invoice_inbox_items').select('sort_reason, handled_at').eq('id', inboxItemId).eq('company_id', companyId).maybeSingle()
    if (place.error) throw new Error(place.error.message)
    if (!place.data || placedByAPerson(place.data as SortedItemFields)) return null

    if (isInboxOneQuestionEnabled(companyId)) {
      // One question decides whose it is and whether the company has it already (./inbox-question.ts),
      // in place of the three checks below.
      if (!options.asked && (await answerInboxDocument(supabase, companyId, inboxItemId))) return null
    } else {
      // A mail from the connected mailbox that reads as no business document leaves first (./inbox-no-document.ts):
      // nothing to sort, and no model asked whether it is private.
      if (await takeOutNoDocument(supabase, companyId, inboxItemId, log)) return null
      // A copy of a purchase booked already leaves the Inkorg as it is read
      // (./inbox-copy.ts): nothing is left to sort.
      if (await removeCopyOfBookedPurchase(supabase, companyId, inboxItemId, log)) return null
      // A private purchase out of the owner's own mailbox leaves it too (./inbox-private.ts).
      if (await takeOutPrivatePurchase(supabase, companyId, inboxItemId, log)) return null
    }

    const { data, error } = await supabase.from('invoice_inbox_items').select(ITEM_COLUMNS).eq('id', inboxItemId).eq('company_id', companyId).maybeSingle()
    if (error) throw new Error(error.message)
    const item = data as unknown as ItemRow | null
    if (!item || placedByAPerson(item)) return null

    let document: DocumentRow | null = null
    if (item.document_id) {
      const read = await supabase
        .from('document_attachments')
        .select('upload_source, file_name, doc_type, admission_state')
        .eq('id', item.document_id)
        .eq('company_id', companyId)
        .maybeSingle()
      if (read.error) throw new Error(read.error.message)
      document = read.data as DocumentRow | null
    }

    const door = intakeSourceForInboxItem({
      source: item.source,
      channel_context: item.channel_context,
      document_upload_source: document?.upload_source ?? null,
      document_file_name: document?.file_name ?? null,
    })
    const decision = sortReading({
      door,
      reading: item.extracted_data as SortableReading | null,
      kindHint: item.kind_hint,
      doorContext: doorContextOf(item.channel_context),
      facts: await factsFor(supabase, companyId, item, document),
    })
    const linkedTo = linkOf(decision)
    if (standsSo(item, decision, linkedTo)) return { decision, linkedTo, unchanged: true }

    // The decision columns, every one of them (a re-sort never leaves an old link standing), only on an item
    // still waiting for its first decision, and never over a person's own.
    const open = whereInboxItemOpen(
      supabase
        .from('invoice_inbox_items')
        .update({
          sorted_as: decision.destination,
          sort_reason: decision.reason,
          sort_confidence: decision.confidence,
          sorted_at: new Date().toISOString(),
          concerns_supplier_invoice_id: linkedTo,
        })
        .eq('id', inboxItemId)
        .eq('company_id', companyId),
    )
    const { data: written, error: writeError } = await whereNotPlacedByAPerson(open).select('id')
    if (writeError) throw new Error(writeError.message)
    if (((written as Array<{ id: string }> | null) ?? []).length === 0) return null

    await recordDecision(companyId, item, decision, { door, linkedTo, actor: { type: 'system', id: 'inflow-sorter' } }, log)
    return { decision, linkedTo, unchanged: false }
  } catch (err) {
    log.warn('inbox sort failed', { inboxItemId, reason: err instanceof Error ? err.message : String(err) })
    return null
  }
}

interface PersonContext {
  supabase: SupabaseClient
  companyId: string
  userId: string
  log?: Pick<Logger, 'warn'>
}

/** What a person puts back in Inkommande: a reminder or a copy the sorter linked (to the invoice the person saw), or a task. */
export type ReturnToInbox = { from: 'link'; supplierInvoiceId: string } | { from: 'task' }

export interface ReturnedToInbox {
  id: string
  returned: true
  /**
   * Whether the inbox's ready proposal to register it is staged in Att
   * godkänna now (proposeSupplierInvoiceForInboxItem), the one the sorter's
   * decision held back at arrival; when not, why (a complete supplier
   * invoice reading is needed, the company has proposals off, ...).
   */
  proposal: { staged: boolean; reason: string | null }
}

/**
 * A person puts an item the sorter took out back in Inkommande: Ångra on a
 * reminder or a copy it linked (Gjort), or Lägg i Inkommande on a task
 * (Hantera; a Klar on it is undone with it). It is the person's own decision,
 * which the sorter never overrides (person_returned), recorded as
 * DocumentSorted by the person. What the sorter held back at arrival runs
 * again: the ready proposal to register it as a supplier invoice, or the
 * answer says why there is none. Only while the item still stands as the
 * person saw it (linked to that invoice, or a task): INBOX_ITEM_NOT_FOUND
 * otherwise, as for an item of another company.
 */
export async function returnToInbox(
  ctx: PersonContext,
  inboxItemId: string,
  what: ReturnToInbox,
): Promise<OperationOutcome<ReturnedToInbox>> {
  const back = ctx.supabase
    .from('invoice_inbox_items')
    .update({
      sorted_as: 'inkommande',
      sort_reason: 'person_returned',
      sort_confidence: 'exact',
      sorted_at: new Date().toISOString(),
      concerns_supplier_invoice_id: null,
      handled_at: null,
      handled_by: null,
    })
    .eq('id', inboxItemId)
    .eq('company_id', ctx.companyId)
  const { data, error } = await (
    what.from === 'link'
      ? back.eq('sorted_as', 'link_invoice').eq('concerns_supplier_invoice_id', what.supplierInvoiceId).in('sort_reason', [...LINK_BY_ITSELF_REASONS])
      : back.eq('sorted_as', 'task')
  ).select('id, document_id')
  if (error) return { ok: false, code: 'UNKNOWN_ERROR', error }
  const row = ((data as Array<{ id: string; document_id: string | null }> | null) ?? [])[0]
  if (!row) return { ok: false, code: 'INBOX_ITEM_NOT_FOUND' }
  await recordDecision(
    ctx.companyId,
    row,
    {
      destination: 'inkommande',
      reason: 'person_returned',
      confidence: 'exact',
      target: what.from === 'link' ? { supplierInvoiceId: what.supplierInvoiceId } : undefined,
    },
    { door: null, linkedTo: null, actor: { type: 'user', id: ctx.userId } },
    ctx.log ?? defaultLog,
  )
  const proposal = await proposeSupplierInvoiceForInboxItem(ctx.companyId, row.id)
  return {
    ok: true,
    data: { id: row.id, returned: true, proposal: { staged: proposal.proposed, reason: proposal.proposed ? null : proposal.reason } },
  }
}

/**
 * Klar on a task in Att göra (handled true), or its Ångra (false): who and
 * when are kept on the item. Answers the item's state when it already stands
 * so; INBOX_ITEM_NOT_FOUND for anything that is not a task of the company.
 */
export async function setTaskHandled(
  ctx: PersonContext,
  inboxItemId: string,
  handled: boolean,
): Promise<OperationOutcome<{ id: string; handled: boolean; handled_at: string | null }>> {
  const { data: found, error: readError } = await ctx.supabase
    .from('invoice_inbox_items')
    .select('id, sorted_as, handled_at')
    .eq('id', inboxItemId)
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  if (readError) return { ok: false, code: 'UNKNOWN_ERROR', error: readError }
  const item = found as { id: string; sorted_as: string | null; handled_at: string | null } | null
  if (!item || item.sorted_as !== 'task') return { ok: false, code: 'INBOX_ITEM_NOT_FOUND' }
  if (!!item.handled_at === handled) return { ok: true, data: { id: item.id, handled, handled_at: item.handled_at } }

  const at = handled ? new Date().toISOString() : null
  const update = ctx.supabase
    .from('invoice_inbox_items')
    .update({ handled_at: at, handled_by: handled ? ctx.userId : null })
    .eq('id', inboxItemId)
    .eq('company_id', ctx.companyId)
    .eq('sorted_as', 'task')
  const { data, error } = await (handled ? update.is('handled_at', null) : update.not('handled_at', 'is', null)).select('id, handled_at')
  if (error) return { ok: false, code: 'UNKNOWN_ERROR', error }
  const row = ((data as Array<{ id: string; handled_at: string | null }> | null) ?? [])[0]
  // Pressed twice at once: the other press wrote the same answer.
  if (!row) return { ok: true, data: { id: item.id, handled, handled_at: at } }
  return { ok: true, data: { id: row.id, handled, handled_at: row.handled_at } }
}
