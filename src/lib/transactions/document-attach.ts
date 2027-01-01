/**
 * Pin a document (underlag) to a bank transaction, and take it off again.
 * One implementation behind the dashboard route
 * (/api/transactions/[id]/attach-document, POST and DELETE), the v1
 * operations (lib/operations/documents.ts), whose attach is also the staged
 * MCP tool gnubok_attach_document_to_transaction, so every door applies the
 * same rules:
 *
 * Attach:
 *   - both rows must belong to the company (service-role doors skip RLS);
 *   - a pinned document that is already räkenskapsinformation (linked to a
 *     verifikat) is never replaced. When that verifikat is the row's own
 *     booking, another document is added to it as one more underlag and the
 *     pin stays (attachBesidePin); a pin on any other verifikat still needs
 *     a storno first;
 *   - a document that is the underlag of ANOTHER verifikat is refused; the
 *     same verifikat (directly or through a bulk-book voucher link) is an
 *     idempotent re-attach;
 *   - with checkFit, a document that plainly belongs to another purchase
 *     (lib/documents/bank-match/fit.ts: it asks for more than the row paid
 *     and names another seller, or its money goes the other way) is refused,
 *     DOC_ROW_MISMATCH, unless the caller states a mismatchReason (crm#1479,
 *     crm#1779);
 *   - a document sits on one bank row at a time, as in the app, where a
 *     matched document is released from its row before it is paired again:
 *     attaching one that another row holds (that row's pin, or the row its
 *     inbox item is matched to) moves it here, and the other row lets go of
 *     both, so its booking never anchors a document that was moved away
 *     (crm#1950). A row a verifikat books never loses its document this way:
 *     the attach is refused like a document on another verifikat. Nor does a
 *     document leave its row for a verifikat in a closed or locked period.
 *     Who holds it is read again under a lock when it is pinned
 *     (pin_document_on_transaction), so two attaches at the same moment never
 *     pin one document to two rows, and a row a categorize approval is booking
 *     right now keeps its document. A document added beside a booked row's
 *     pin, and an inbox item matched to a row, do not take that lock;
 *   - with copy, a document another row or verifikat holds stays where it is
 *     and this row gets a byte-identical copy of its own (archiveDocumentCopy,
 *     the same bytes checked against the source's SHA-256), pinned like any
 *     document, so it follows the row when it is booked: one bank statement
 *     as underlag for several fee lines. A document nothing else holds is
 *     pinned itself, so the flag is safe on every call;
 *   - on a booked transaction the link propagates to
 *     document_attachments.journal_entry_id at once (BFL 5 kap 6 §: the
 *     verifikat must reference its underlag), and a failed propagation is an
 *     error, never a silent success;
 *   - the inbox item the document came from is marked matched, and completed
 *     against the anchoring verifikat when the transaction is already booked;
 *   - replacing a document is logged as a rättelse (BFL 5 kap 5 §).
 *
 * Detach:
 *   - refused once the pinned document is linked to a verifikat (BFL 5 kap 6 §);
 *   - the inbox back-link is released FIRST, then the pin is cleared with a
 *     compare-and-set, so a concurrent attach wins and a stale back-link can
 *     never re-anchor the detached document on the next booking.
 *
 * A dry run reads and checks; it writes nothing. Its preview also carries
 * both sides of the pairing (date, amount, counterparty; file, vendor,
 * amount), the rows the document would leave and any waiting proposal for
 * it, for whoever approves it.
 */
import { actingHistoryActor } from '@/lib/bookkeeping/acting-actor'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { appendProcessingHistory } from '@/lib/processing-history/append'
import { errorCauseTag } from '@/lib/errors/db-error'
import { isPeriodLockRefusal } from '@/lib/errors/get-structured-error'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { loadDocumentClaims, sharedDocumentWarningFor } from '@/lib/receipt-hunt/document-claims'
import {
  completeInboxItemsForBookedTransaction,
  lockedJournalEntryIds,
  resolveVoucherLinkedEntryIds,
} from '@/lib/transactions/inbox-underlag'
import { linkBasisColumns } from '@/lib/links/stamp'
import type { LinkEvidence } from '@/lib/links/link-basis'
import { documentFitGate, type DocumentFitDeps } from '@/lib/documents/bank-match/fit'
import { archiveDocumentCopy, linkDocumentCopyToVoucher, scopedDocumentCopyId } from '@/lib/documents/link-document'
import { modelReadingToKeep, type DocumentReadingRow } from '@/lib/documents/model-reading'
import { carriedPersonFields } from '@/lib/documents/person-corrections'
import { isAgentReading } from '@/lib/documents/reading/resolve'
import { readBankRowAnchors } from './bank-row-anchors'

type Failure = Extract<OperationOutcome<never>, { ok: false }>

const TX_NOT_FOUND: Failure = { ok: false, code: 'TX_CATEGORIZE_TX_NOT_FOUND' }
const DOC_NOT_FOUND: Failure = { ok: false, code: 'DOC_NOT_FOUND' }
/**
 * Another approval is booking the row that holds the document, or the holders
 * kept changing. Nothing was written, so a staged proposal waits: approved
 * again, it is answered on where the document ended up.
 */
const PIN_CONCURRENT: Failure = { ok: false, code: 'DOC_DETACH_CONCURRENT', returnToPending: true }

/** What public.pin_document_on_transaction answers. */
type PinOutcome = 'pinned' | 'changed' | 'being_booked' | 'transaction_not_found' | 'document_not_found'

/** Times the attach is decided when others take the document at the same moment. */
const MAX_PIN_ATTEMPTS = 3

/** A decision made again: the rows the first one would take the document off (null in the first). */
interface Retry {
  attempt: number
  mayLeave: string[] | null
}

function failed(error: unknown): Failure {
  return { ok: false, code: 'UNKNOWN_ERROR', error }
}

/**
 * A read that failed, as its own error. An id that is no uuid (22P02) can
 * match no row, so it stays the not-found answer the routes always gave; any
 * other failure is no answer about the row and never reads as missing.
 */
function readFailure(error: { code?: string | null } | null, notFound: Failure): Failure | null {
  if (!error) return null
  return error.code === '22P02' ? notFound : failed(error)
}

function isImmutabilityError(error: unknown): boolean {
  return ((error as { message?: string } | null)?.message ?? '').includes('BFL_DOCUMENT_IMMUTABILITY')
}

export interface AttachDocumentResult {
  transaction_id: string
  document_id: string
  previous_document_id: string | null
  journal_entry_id: string | null
  /** The bank rows the document sat on and left: it sits on one at a time. */
  moved_from_transaction_ids: string[]
  /** With copy: the document that stayed where it was; document_id is the copy on this row. */
  copy_of_document_id: string | null
}

export interface DetachDocumentResult {
  transaction_id: string
  document_id: null
  detached_document_id: string | null
}

/**
 * Whether a pinned document stays underlag when another one takes the pin:
 * the inbox item it came from is matched to this transaction (an Inkorg drop,
 * a match, an earlier attach), so the booking links it as well. Only a
 * document with no such item leaves with the pin.
 */
async function previousDocumentStays(
  supabase: OperationContext['supabase'],
  companyId: string,
  transactionId: string,
  documentId: string,
): Promise<boolean | Error> {
  const { data, error } = await supabase
    .from('invoice_inbox_items')
    .select('id')
    .eq('company_id', companyId)
    .eq('document_id', documentId)
    .eq('matched_transaction_id', transactionId)
    .is('created_supplier_invoice_id', null)
    .limit(1)
  if (error) return new Error(error.message)
  return Array.isArray(data) && data.length > 0
}

/**
 * What the DOC_ATTACH_OTHER_VERIFIKAT refusal carries (crm#1813): the
 * verifikat that holds the document (journal_entry_id, as before), the one
 * the row is booked on, and, when the row is booked, the one call that puts
 * the same underlag on it: a link with copy: true, which archives a
 * byte-identical copy there and leaves the original where it is. An agent
 * without the row's verifikat id re-uploaded the file and then altered a byte
 * to get past the content dedupe. An unbooked row has no verifikat to link
 * yet: its call is the same attach with copy: true, which pins a copy that
 * follows the row when it is booked (without `transactionId`, only the ids).
 */
export function otherVerifikatDetails(
  documentId: string,
  heldByJournalEntryId: string,
  transactionJournalEntryId: string | null,
  transactionId?: string,
): Record<string, unknown> {
  return {
    journal_entry_id: heldByJournalEntryId,
    document_id: documentId,
    transaction_journal_entry_id: transactionJournalEntryId,
    ...(transactionJournalEntryId
      ? {
          next: {
            description:
              'If this row needs the same underlag too (one statement or invoice covering several payments), link a copy to the row\'s verifikat: approval archives a byte-identical copy there and the original stays where it is. Do not re-upload or alter the file. On the v1 API: POST /documents/{document_id}/link with the same journal_entry_id and copy: true.',
            tool: 'gnubok_link_document_to_voucher',
            args: { document_id: documentId, journal_entry_id: transactionJournalEntryId, copy: true },
          },
        }
      : transactionId
        ? {
            next: {
              description:
                'If this row needs the same underlag too (one statement or invoice covering several payments), attach it again with copy: true: approval pins a byte-identical copy to this row, which follows it when it is booked, and the original stays where it is. Do not re-upload or alter the file. On the v1 API: POST /transactions/{transaction_id}/attach-document with copy: true.',
              tool: 'gnubok_attach_document_to_transaction',
              args: { transaction_id: transactionId, document_id: documentId, copy: true },
            },
          }
        : {}),
  }
}

/** A bank row other than the target that holds the document. */
interface OtherHolder {
  transactionId: string
  /** The row's own pin (transactions.document_id); otherwise only an inbox item matched to it. */
  pinned: boolean
  /** The live verifikat that books the row, however it is anchored; null while unbooked. */
  journalEntryId: string | null
}

/**
 * The other bank rows that hold a document no verifikat holds yet: the rows
 * it is pinned on, and the rows its unbooked inbox item is matched to. Either
 * link carries the document onto the row's verifikat when the row is booked
 * (propagateUnderlagForBookedTransaction), so both count. Whether a row is
 * booked is public.bank_row_anchors' answer. A failed read is an error, never
 * "nobody": a row is released on what was read.
 */
async function otherRowsHolding(
  supabase: OperationContext['supabase'],
  companyId: string,
  transactionId: string,
  documentId: string,
): Promise<OtherHolder[] | Error> {
  const [pins, items] = await Promise.all([
    supabase
      .from('transactions')
      .select('id')
      .eq('company_id', companyId)
      .eq('document_id', documentId)
      .neq('id', transactionId),
    supabase
      .from('invoice_inbox_items')
      .select('matched_transaction_id')
      .eq('company_id', companyId)
      .eq('document_id', documentId)
      .not('matched_transaction_id', 'is', null)
      .neq('matched_transaction_id', transactionId)
      .is('created_journal_entry_id', null)
      .is('created_supplier_invoice_id', null),
  ])
  if (pins.error) return new Error(pins.error.message)
  if (items.error) return new Error(items.error.message)
  const pinned = new Set(((pins.data ?? []) as Array<{ id: string }>).map((row) => row.id))
  const matched = ((items.data ?? []) as Array<{ matched_transaction_id: string }>).map((item) => item.matched_transaction_id)
  const ids = [...new Set([...pinned, ...matched])]
  if (ids.length === 0) return []

  const { data: anchors, error: anchorError } = await readBankRowAnchors(supabase, companyId, ids)
  if (anchorError) return new Error(anchorError.message)
  const bookedOn = new Map(anchors.map((a) => [a.transaction_id, a.journal_entry_id]))
  return ids.map((id) => ({ transactionId: id, pinned: pinned.has(id), journalEntryId: bookedOn.get(id) ?? null }))
}

/**
 * Take the document off the unbooked rows that hold it, before it is linked
 * to a booked row's verifikat beside its pin (a plain pin moves it in
 * pin_document_on_transaction): their pins are cleared and the inbox item
 * matched to them is released, as the Inkorg's "koppla bort" does for one item. Nothing here is
 * best-effort: a link left behind is what lets the old row's booking anchor
 * the document on the wrong verifikat (crm#1950). The pins go first: the
 * transactions trigger refuses when a booking made the document a verifikat's
 * underlag since the read, and then nothing has changed and the caller asks
 * again, which answers with that verifikat. Returns the refusal, or null when
 * the rows have let go.
 */
async function releaseFromOtherRows(
  ctx: OperationContext,
  documentId: string,
  holders: OtherHolder[],
): Promise<Failure | null> {
  const { supabase, companyId, log } = ctx
  const pinnedOn = holders.filter((holder) => holder.pinned).map((holder) => holder.transactionId)
  if (pinnedOn.length > 0) {
    const { error: unpinError } = await supabase
      .from('transactions')
      .update({ document_id: null })
      .eq('company_id', companyId)
      .eq('document_id', documentId)
      .in('id', pinnedOn)
    if (unpinError) {
      if (isImmutabilityError(unpinError)) return { ok: false, code: 'DOC_DETACH_CONCURRENT' }
      log.error('attach document: clearing the pin on the row the document leaves failed', { cause: errorCauseTag(unpinError) })
      return failed(unpinError)
    }
  }

  const { error: releaseError } = await supabase
    .from('invoice_inbox_items')
    .update({ matched_transaction_id: null })
    .eq('company_id', companyId)
    .eq('document_id', documentId)
    .in('matched_transaction_id', holders.map((holder) => holder.transactionId))
    .is('created_journal_entry_id', null)
    .is('created_supplier_invoice_id', null)
  if (releaseError) {
    log.error('attach document: releasing the inbox item from the row the document leaves failed', { cause: errorCauseTag(releaseError) })
    return { ok: false, code: 'DOC_DETACH_INBOX_UNLINK_FAILED' }
  }
  return null
}

function logMove(ctx: OperationContext, transactionId: string, documentId: string, movedFrom: string[]): void {
  ctx.log.info('attach document: the document left the rows that held it', {
    document_id: documentId,
    transaction_id: transactionId,
    moved_from_transaction_ids: movedFrom,
  })
}

/**
 * Pin document_id to the transaction. Idempotent: attaching the document
 * already pinned is a no-op success; attaching another replaces the pin
 * (logged as a rättelse) unless the current one is räkenskapsinformation.
 * A document another unbooked row holds moves here; with `copy`, it stays
 * there and this row gets a copy (attachCopy).
 */
export async function attachDocumentToTransaction(
  ctx: OperationContext,
  transactionId: string,
  documentId: string,
  options: AttachOptions = {},
): Promise<OperationOutcome<AttachDocumentResult>> {
  return attachDocument(ctx, transactionId, documentId, options, null)
}

interface AttachOptions {
  dryRun?: boolean
  /** Refuse a document that plainly belongs to another purchase (DOC_ROW_MISMATCH). */
  checkFit?: boolean
  /** Why the document belongs here anyway; lets a mismatch through. */
  mismatchReason?: string | null
  fitDeps?: DocumentFitDeps
  /**
   * A document another row or verifikat holds stays there, and this row
   * gets a byte-identical copy instead of the move or the refusal.
   */
  copy?: boolean
}

/**
 * attachDocumentToTransaction, and the pin of a copy attachCopy linked onto
 * `copyOn`: the live verifikat bank_row_anchors says books the row. That
 * verifikat is the row's own booking even when neither the row's pointer nor
 * a voucher link names it (a payment books the row), so the copy on it is
 * pinned as a document already on the row's verifikat.
 */
async function attachDocument(
  ctx: OperationContext,
  transactionId: string,
  documentId: string,
  options: AttachOptions,
  copyOn: string | null,
  retry: Retry = { attempt: 1, mayLeave: null },
): Promise<OperationOutcome<AttachDocumentResult>> {
  const { supabase, companyId, userId, log } = ctx

  // A malformed id is a cast error in Postgres and answers 404 like a missing
  // row, as the dashboard route always did; any other failed read is an error.
  const { data: tx, error: txError } = await supabase
    .from('transactions')
    .select('id, document_id, journal_entry_id, description, original_description, merchant_name, amount, currency, amount_sek, exchange_rate, instructed_amount, instructed_currency, date')
    .eq('id', transactionId)
    .eq('company_id', companyId)
    .maybeSingle()
  const txReadFailure = readFailure(txError, TX_NOT_FOUND)
  if (txReadFailure) return txReadFailure
  if (!tx) return TX_NOT_FOUND

  // With copy, the row's booking is the live verifikat that books it however
  // it is anchored (bank_row_anchors): a payment books some rows with neither
  // the row's pointer nor a voucher link naming the verifikat. The copy goes
  // onto it, and a document or pin already there is the row's own. The first
  // by id, so a retry picks the same one. A failed read refuses: read as
  // unbooked, the copy would miss its verifikat. attachCopy's pin passes the
  // one it linked the copy onto. A row split over several verifikat has them
  // all as its own (anchorEntryIds): a document or pin on any of them is the
  // row's. A new copy goes onto the first, or beside a pin on another.
  let anchoredOn = copyOn
  let anchorEntryIds: string[] = copyOn ? [copyOn] : []
  if (options.copy === true && !tx.journal_entry_id) {
    const { data: anchors, error: anchorError } = await readBankRowAnchors(supabase, companyId, [transactionId])
    if (anchorError) return failed(anchorError)
    anchorEntryIds = anchors
      .filter((anchor) => anchor.transaction_id === transactionId && anchor.journal_entry_id != null)
      .map((anchor) => anchor.journal_entry_id)
    anchoredOn = anchorEntryIds[0] ?? null
  }

  const previousDocumentId = (tx.document_id as string | null) ?? null
  let previousFileName: string | null = null
  // The verifikat the row is booked on, when its pinned document is already
  // that verifikat's underlag: the new document joins it beside the pin.
  let besidePinOn: string | null = null
  // With copy, the unbooked row's pin is the copy of this document an earlier
  // attempt gave it (an approval whose booking then failed, or the attach
  // tool's): it is the underlag asked for, so nothing is replaced, and
  // attachCopy converges on it.
  let pinIsOwnCopy = false

  // The pinned document is räkenskapsinformation and is never replaced (the
  // transactions trigger refuses moving it). On the row's own verifikat the
  // new document is one more underlag: the posted entry does not change and
  // nothing is removed, so no storno is needed (BFL 5 kap 6-7 §§). Staged
  // attaches met a refusal here when the row was booked with another
  // document between staging and approval. Only a pin held by another
  // verifikat than the row's booking keeps the refusal.
  if (previousDocumentId && previousDocumentId !== documentId) {
    const { data: existing, error: existingError } = await supabase
      .from('document_attachments')
      .select('journal_entry_id, file_name, sha256_hash')
      .eq('id', previousDocumentId)
      .eq('company_id', companyId)
      .maybeSingle()
    if (existingError) return failed(existingError)
    const pinEntryId = (existing?.journal_entry_id as string | null) ?? null
    if (pinEntryId) {
      const rowEntryId =
        (tx.journal_entry_id as string | null) ??
        (await resolveVoucherLinkedEntryIds(supabase, companyId, [transactionId])).get(transactionId) ??
        anchoredOn ??
        null
      if (pinEntryId !== rowEntryId && !anchorEntryIds.includes(pinEntryId)) {
        return { ok: false, code: 'DOC_ATTACH_REPLACES_POSTED', details: { previous_document_id: previousDocumentId } }
      }
      besidePinOn = pinEntryId
    } else if (options.copy === true && existing && !tx.journal_entry_id && !anchoredOn) {
      pinIsOwnCopy =
        previousDocumentId ===
        (await scopedDocumentCopyId(companyId, documentId, existing.sha256_hash as string, rowCopyScope(transactionId)))
    }
    previousFileName = (existing?.file_name as string | null) ?? null
  }

  const { data: document, error: docError } = await supabase
    .from('document_attachments')
    .select('id, file_name, mime_type, journal_entry_id, sha256_hash')
    .eq('id', documentId)
    .eq('company_id', companyId)
    .maybeSingle()
  const docReadFailure = readFailure(docError, DOC_NOT_FOUND)
  if (docReadFailure) return docReadFailure
  if (!document) return DOC_NOT_FOUND

  // A document that already serves as underlag for a DIFFERENT verifikat
  // cannot be pinned here: propagating would either corrupt that link or be
  // blocked by the document-metadata immutability trigger. The same verifikat
  // (a bulk-booked transaction is anchored through transaction_voucher_links)
  // is an idempotent re-attach.
  const docJournalEntryId = (document.journal_entry_id as string | null) ?? null
  let heldByOtherVerifikat = false
  if (docJournalEntryId && docJournalEntryId !== tx.journal_entry_id && !anchorEntryIds.includes(docJournalEntryId)) {
    const voucherLinked = await resolveVoucherLinkedEntryIds(supabase, companyId, [transactionId])
    if (docJournalEntryId !== voucherLinked.get(transactionId)) {
      // This row's own pin is that document: a pin another verifikat holds
      // never gives way (enforce_transactions_document_immutability), so no
      // copy can take its place and copy is refused too. Only a booked row is
      // pointed on, to a copy on its verifikat.
      const pinnedHere = previousDocumentId === documentId
      if (!options.copy || pinnedHere) {
        return {
          ok: false,
          code: 'DOC_ATTACH_OTHER_VERIFIKAT',
          details: otherVerifikatDetails(
            documentId,
            docJournalEntryId,
            (tx.journal_entry_id as string | null) ?? voucherLinked.get(transactionId) ?? anchoredOn ?? null,
            pinnedHere ? undefined : transactionId,
          ),
        }
      }
      heldByOtherVerifikat = true
    }
  }

  // A document already on another verifikat the row is split over is the
  // row's underlag there, beside a pin on the first: its link never moves,
  // so it joins that verifikat, where it already is.
  if (besidePinOn && docJournalEntryId && docJournalEntryId !== besidePinOn && anchorEntryIds.includes(docJournalEntryId)) {
    besidePinOn = docJournalEntryId
  }

  // The two sides are compared before anything is written (crm#1479): once
  // the row is booked the document is underlag for good. Re-attaching the
  // document already pinned changes nothing and is not judged again.
  if (options.checkFit && previousDocumentId !== documentId && !pinIsOwnCopy) {
    const refusal = await documentFitGate(supabase, companyId, options.mismatchReason, options.fitDeps)(documentId, tx)
    if (refusal) return { ok: false, ...refusal }
  }

  // The document sits on one bank row at a time (crm#1950): the rows that
  // hold it now let go when it is pinned here. A document already on this
  // row's verifikat moves nowhere (the transactions trigger keeps every pin
  // on it). A row a verifikat books is never emptied this way: its document
  // is that verifikat's underlag even when the link itself never landed (a
  // locked period), so the answer is the one for a document on another
  // verifikat, with the row named.
  const found: OtherHolder[] | Error = docJournalEntryId
    ? []
    : await otherRowsHolding(supabase, companyId, transactionId, documentId)
  if (found instanceof Error) return failed(found)
  // With copy nothing is taken from another row, so a row that already holds
  // the document keeps it as it is: the re-attach stays a no-op. Unless
  // another row holds it too, booked or not: the two would share one
  // document that only one verifikat can take, so this row gets a copy in
  // its place and the other keeps the document.
  const alreadyHere =
    options.copy === true &&
    previousDocumentId === documentId &&
    found.length === 0
  const holders = alreadyHere ? [] : found
  // Held elsewhere and a copy asked for: nothing moves and nothing is
  // refused; this row gets a copy of its own (attachCopy).
  const asCopy = options.copy === true && !alreadyHere && (pinIsOwnCopy || heldByOtherVerifikat || holders.length > 0)
  const bookedHolder = asCopy ? undefined : holders.find((holder) => holder.journalEntryId != null)
  if (bookedHolder?.journalEntryId) {
    const rowEntryId =
      (tx.journal_entry_id as string | null) ??
      (await resolveVoucherLinkedEntryIds(supabase, companyId, [transactionId])).get(transactionId) ??
      null
    return {
      ok: false,
      code: 'DOC_ATTACH_OTHER_VERIFIKAT',
      details: {
        ...otherVerifikatDetails(documentId, bookedHolder.journalEntryId, rowEntryId, transactionId),
        held_by_transaction_id: bookedHolder.transactionId,
      },
    }
  }
  const movedFrom = asCopy ? [] : holders.map((holder) => holder.transactionId)
  // With copy, the live verifikat that books the row however it is anchored,
  // a samlingsverifikat's link or a payment included (anchoredOn). A row
  // split over several verifikat has more than one: a document already on
  // one of them stays on that one, never linked onto a second.
  const bookedOn = anchoredOn ? ((docJournalEntryId && !heldByOtherVerifikat ? docJournalEntryId : null) ?? anchoredOn) : null
  // The verifikat the document joins on a booked row: the pin's, beside it,
  // or the row's own booking (bookedOn with copy), for the copy and for the
  // document itself alike. Null while the row is unbooked: a copy is then on
  // no verifikat, to follow its booking.
  const joinsEntryId = besidePinOn ?? (tx.journal_entry_id as string | null) ?? bookedOn ?? null
  const copyEntryId = asCopy ? joinsEntryId : null
  // This row's copy may be made already, moved to another row by hand and
  // booked there: that verifikat keeps it, so this row cannot be given it.
  const rowCopyId = asCopy && !copyEntryId
    ? await scopedDocumentCopyId(companyId, documentId, document.sha256_hash as string, rowCopyScope(transactionId))
    : null
  if (rowCopyId) {
    const { data: rowCopy, error: rowCopyError } = await supabase
      .from('document_attachments')
      .select('journal_entry_id')
      .eq('id', rowCopyId)
      .eq('company_id', companyId)
      .maybeSingle()
    if (rowCopyError) return failed(rowCopyError)
    if (rowCopy?.journal_entry_id) return copyBookedElsewhere(transactionId, documentId, rowCopy.journal_entry_id as string)
  }
  // Or moved by hand and still only pinned there. On a booked row it is that
  // verifikat's even when the link never landed (a locked period); on an
  // unbooked one it leaves that row like any document when pinned here.
  const copyHolders = rowCopyId ? await otherRowsHolding(supabase, companyId, transactionId, rowCopyId) : []
  if (copyHolders instanceof Error) return failed(copyHolders)
  const bookedCopyHolder = copyHolders.find((holder) => holder.journalEntryId != null)
  if (bookedCopyHolder?.journalEntryId) return copyBookedElsewhere(transactionId, documentId, bookedCopyHolder.journalEntryId)
  const copyLeaves = copyHolders.map((holder) => holder.transactionId)

  if (options.dryRun) {
    // A verifikat in a closed or locked period takes no new underlag, so the
    // write can only refuse: the dry run (a staged attach, a v1 dry_run) asks
    // the period first and refuses the same way, nothing written.
    if (
      joinsEntryId &&
      docJournalEntryId !== joinsEntryId &&
      (await lockedJournalEntryIds(supabase, companyId, [joinsEntryId])).has(joinsEntryId)
    ) {
      return lockedYearRefusal(joinsEntryId)
    }
    // A copy goes only onto a verifikat that still stands, as attachCopy asks.
    if (copyEntryId) {
      const stands = await entryStands(supabase, companyId, copyEntryId)
      if (stands instanceof Error) return failed(stands)
      if (!stands) return bookingChanged(copyEntryId)
    }
    // What the document says (the hints the pairing was chosen on), and who
    // else already holds it: one document backs one purchase.
    const replacesPin = previousDocumentId != null && previousDocumentId !== documentId && besidePinOn == null && !pinIsOwnCopy
    // read-error-ignored: the inbox item only fills the dry-run preview's document hints (seller, amount, date); unread, they are left empty
    const [{ data: inbox }, claims, previousStays] = await Promise.all([
      supabase
        .from('invoice_inbox_items')
        .select('extracted_data')
        .eq('document_id', documentId)
        .eq('company_id', companyId)
        .limit(1)
        .maybeSingle(),
      loadDocumentClaims(supabase, companyId, [documentId]).catch((error: unknown) => error as Error),
      replacesPin ? previousDocumentStays(supabase, companyId, transactionId, previousDocumentId) : Promise.resolve(false),
    ])
    if (claims instanceof Error) return failed(claims)
    if (previousStays instanceof Error) return failed(previousStays)
    // A copy takes the document from nobody, so who else holds it is no
    // warning here: the row gets bytes of its own. Only a copy that was moved
    // away is taken back, and the approver reads from where.
    // Those rows, and the proposals still waiting for the same document: a
    // proposal by its number. The rows keep their id prefix: this door needs
    // transactions:write, not transactions:read, and does not know the
    // caller's key, so it never names another bank row by date, amount and text.
    const sharedWarning = asCopy ? movedCopyWarning(copyLeaves) : await sharedDocumentWarningFor(
      supabase,
      companyId,
      [
        ...(claims.get(documentId) ?? []).filter((claim) => claim.operation_id !== null),
        ...movedFrom.map((id) => ({ document_id: documentId, operation_id: null, transaction_id: id, journal_entry_id: null })),
      ],
      { transaction_id: transactionId },
      { bankRows: false },
    ).catch((error: unknown) => error as Error)
    if (sharedWarning instanceof Error) return failed(sharedWarning)
    const extracted = (inbox?.extracted_data ?? {}) as {
      supplier?: { name?: string }
      invoice?: { currency?: string; invoiceDate?: string }
      totals?: { total?: number }
    }
    return {
      ok: true,
      dryRun: true,
      preview: {
        transaction_id: transactionId,
        transaction_description: (tx.merchant_name as string | null) || (tx.description as string | null) || null,
        transaction_amount: (tx.amount as number | null) ?? null,
        transaction_currency: (tx.currency as string | null) ?? null,
        transaction_date: (tx.date as string | null) ?? null,
        document_id: documentId,
        document_file_name: (document.file_name as string | null) ?? null,
        document_mime_type: (document.mime_type as string | null) ?? null,
        document_vendor_name: extracted.supplier?.name || null,
        document_amount: extracted.totals?.total || null,
        document_currency: extracted.invoice?.currency || null,
        document_invoice_date: extracted.invoice?.invoiceDate || null,
        previous_document_id: previousDocumentId,
        previous_document_file_name: previousFileName,
        replaces_document: replacesPin,
        // The replaced pin still reaches the booking through its inbox item,
        // matched to this transaction: both documents become underlag, the
        // new one is added (lib/transactions/inbox-underlag.ts).
        previous_document_stays: replacesPin && previousStays === true,
        // The row is booked and its pin is the verifikat's underlag: the pin
        // stays and this document is added to that verifikat beside it.
        adds_to_verifikat: besidePinOn != null,
        transaction_booked: ((tx.journal_entry_id as string | null) ?? bookedOn) != null,
        journal_entry_id: (tx.journal_entry_id as string | null) ?? bookedOn ?? null,
        // The unbooked rows the document, or this row's copy of it, leaves when this is approved.
        moves_from_transaction_ids: asCopy ? copyLeaves : movedFrom,
        // Held elsewhere: approval pins a byte-identical copy here instead.
        copy_of_document_id: asCopy ? documentId : null,
        shared_document_warning: sharedWarning,
        // The caller's reason for a document that may look like another purchase's.
        ...(options.checkFit && options.mismatchReason ? { mismatch_reason: options.mismatchReason } : {}),
      },
    }
  }

  if (asCopy) return attachCopy(ctx, transactionId, documentId, copyEntryId, holders.length > 0)

  // Decided again, it still does only what the first decision would: the
  // approver, and commitCategorizeTransaction's check of the pin as staged,
  // never saw a move off a row that took the document since.
  const { mayLeave } = retry
  if (mayLeave && (besidePinOn || movedFrom.some((id) => !mayLeave.includes(id)))) return PIN_CONCURRENT

  // The rows the document leaves let go before it is linked here: once it is
  // a verifikat's underlag no pin on it can be cleared.
  if (holders.length > 0) {
    // A verifikat in a closed or locked period takes no new underlag, so the
    // period is asked before the document leaves its row: moved first, it
    // would sit on a row whose verifikat can never reference it.
    if (joinsEntryId && (await lockedJournalEntryIds(supabase, companyId, [joinsEntryId])).has(joinsEntryId)) {
      return lockedYearRefusal(joinsEntryId)
    }
  }

  if (besidePinOn) {
    if (holders.length > 0) {
      const refusal = await releaseFromOtherRows(ctx, documentId, holders)
      if (refusal) return refusal
      logMove(ctx, transactionId, documentId, movedFrom)
    }
    return attachBesidePin(ctx, transactionId, documentId, docJournalEntryId, besidePinOn, movedFrom)
  }

  // The rows let go and this one takes the document in one step, on what was
  // read above. Its journal_entry_id is read under the same lock, so it
  // reflects any concurrent categorize that committed before.
  // Attach-then-categorize and categorize-then-attach end in the same state.
  const { data: pin, error: updateError } = await supabase
    .rpc('pin_document_on_transaction', {
      p_company_id: companyId,
      p_transaction_id: transactionId,
      p_document_id: documentId,
      p_document_entry_id: docJournalEntryId,
      p_leaves_transaction_ids: movedFrom,
    })
    .maybeSingle()
  if (updateError) {
    if (isImmutabilityError(updateError)) {
      return { ok: false, code: 'DOC_ATTACH_REPLACES_POSTED', details: { previous_document_id: previousDocumentId } }
    }
    log.error('attach document: transaction update failed', { cause: errorCauseTag(updateError) })
    return failed(updateError)
  }
  const postUpdate = pin as { outcome: PinOutcome; journal_entry_id: string | null } | null
  if (!postUpdate || postUpdate.outcome === 'transaction_not_found') return TX_NOT_FOUND
  if (postUpdate.outcome === 'document_not_found') return DOC_NOT_FOUND
  // Another attach or booking took the document since it was read: decided
  // again on what is true now (copy, refuse, or the same pin).
  if (postUpdate.outcome === 'changed' && retry.attempt < MAX_PIN_ATTEMPTS) {
    return attachDocument(ctx, transactionId, documentId, options, copyOn, {
      attempt: retry.attempt + 1,
      mayLeave: retry.mayLeave ?? movedFrom,
    })
  }
  if (postUpdate.outcome !== 'pinned') return PIN_CONCURRENT
  if (movedFrom.length > 0) logMove(ctx, transactionId, documentId, movedFrom)

  // The inbox item this document came from reads "Kopplad" from now on.
  // Best-effort: the (compliant) attach must not roll back over it.
  const { error: inboxLinkErr } = await supabase
    .from('invoice_inbox_items')
    .update({ matched_transaction_id: transactionId })
    .eq('document_id', documentId)
    .eq('company_id', companyId)
    .is('matched_transaction_id', null)
    .is('created_supplier_invoice_id', null)
  if (inboxLinkErr) {
    log.error('attach document: inbox back-link failed', { cause: errorCauseTag(inboxLinkErr) })
  }

  // Booked transaction: the verifikat references its underlag at once. The
  // period-lock trigger raises on ANY journal_entry_id write, even a
  // same-value rewrite, so an idempotent re-attach skips it. A row only
  // bank_row_anchors books (read with copy) has no pointer: bookedOn is its
  // verifikat, so the answer and the inbox item's completion name it too.
  const journalEntryId = (postUpdate.journal_entry_id as string | null) ?? bookedOn ?? null
  if (journalEntryId && docJournalEntryId !== journalEntryId) {
    // The caller pinned this document to the bank row its verifikat books.
    const linkErr = await linkToBookedEntry(supabase, companyId, documentId, journalEntryId, { rule_id: 'bank_row_document_pin' })
    if (linkErr) {
      if (isPeriodLockRefusal(linkErr)) {
        // Honest about the partial write: the pin (and the inbox back-link)
        // persisted; only the verifikat link was blocked.
        return { ok: false, code: 'DOC_ATTACH_PERIOD_LOCKED', details: { journal_entry_id: journalEntryId } }
      }
      log.error('attach document: propagation to the verifikat failed', { cause: errorCauseTag(linkErr) })
      return { ok: false, code: 'DOC_ATTACH_PROPAGATION_FAILED', details: { journal_entry_id: journalEntryId } }
    }
  }

  // Complete matched inbox items against the anchoring verifikat (direct or
  // through a samlingsverifikat's voucher link), so an after-the-fact attach
  // resolves them. Best-effort, logged inside.
  const effectiveJournalEntryId = await completeInboxItemsForBookedTransaction(
    supabase,
    companyId,
    transactionId,
    { directJournalEntryId: journalEntryId },
  )

  // Rättelse trail (BFL 5 kap 5 §): a replaced document stays traceable.
  if (previousDocumentId && previousDocumentId !== documentId) {
    try {
      await appendProcessingHistory({
        companyId,
        correlationId: transactionId,
        aggregateType: 'BankTransaction',
        aggregateId: transactionId,
        eventType: 'TransactionDocumentReplaced',
        payload: {
          transaction_id: transactionId,
          previous_document_id: previousDocumentId,
          new_document_id: documentId,
          journal_entry_id: effectiveJournalEntryId,
        },
        actor: actingHistoryActor(userId),
        occurredAt: new Date(),
      })
    } catch (logErr) {
      log.error('attach document: rättelse event failed', logErr as Error)
    }
  }

  return {
    ok: true,
    data: {
      transaction_id: transactionId,
      document_id: documentId,
      previous_document_id: previousDocumentId,
      journal_entry_id: effectiveJournalEntryId,
      moved_from_transaction_ids: movedFrom,
      copy_of_document_id: null,
    },
  }
}

/** archiveDocumentCopy's scope for an unbooked row's copy: one per source and row. */
const rowCopyScope = (transactionId: string) => `transaction:${transactionId}`

/** What the approver reads when this row's copy sits on other unbooked rows: the approval takes it from them. */
function movedCopyWarning(rows: string[]): string | null {
  if (rows.length === 0) return null
  const where = rows.map((id) => `banktransaktion ${id.slice(0, 8)}`).join('; ')
  return `Kopian av underlaget sitter nu på en annan transaktion: ${where}. Godkänns det här flyttas kopian hit och den andra transaktionen blir utan.`
}

/**
 * This row's copy followed another row's booking: the row is booked first,
 * then its verifikat gets a copy of its own through the attach, which leaves
 * the document to a row that only pins it. The voucher link does not: it
 * copies only a document that is already on a verifikat.
 */
function copyBookedElsewhere(transactionId: string, documentId: string, journalEntryId: string): Failure {
  return {
    ok: false,
    code: 'DOC_ATTACH_OTHER_VERIFIKAT',
    details: {
      ...otherVerifikatDetails(documentId, journalEntryId, null),
      next: {
        description:
          'The copy made for this transaction was moved to another one and is the underlag of its verifikat, so copy: true answers the same again. Categorize this transaction without document_id, then send gnubok_attach_document_to_transaction for it (the same document_id, copy: true): on a booked transaction the copy goes onto its verifikat and the original stays where it is. Do not re-upload or alter the file.',
        tool: 'gnubok_categorize_transaction',
        args: { transaction_id: transactionId },
      },
    },
  }
}

/**
 * The same underlag on a second bank row (crm#1207 for bank rows): a
 * statement covering several fees, an agreement behind several deposits. A
 * document sits on one row and one verifikat, so this row gets a
 * byte-identical copy of its own, checked against the source's SHA-256, and
 * the source stays where it is. On an unbooked row the copy is archived on no
 * verifikat (archiveDocumentCopy, its id derived from source and row) and
 * pinned, so it follows the booking. On a booked row it goes straight onto
 * the verifikat, as a copy link does (linkDocumentCopyToVoucher), which
 * reuses a copy of these bytes already there: a copy that followed its row's
 * booking, or the one an earlier approval made. Either way a retry converges
 * on one copy. A verifikat in a closed or locked period is asked first, so
 * no copy is archived that could never be linked. When another row holds the
 * source (`sourceHeldByRow`), its inbox item lets go of this row: matched
 * here, it would bring the source along onto this row's verifikat
 * (propagateUnderlagForBookedTransaction), off the row that keeps it.
 */
async function attachCopy(
  ctx: OperationContext,
  transactionId: string,
  documentId: string,
  joinsEntryId: string | null,
  sourceHeldByRow: boolean,
): Promise<OperationOutcome<AttachDocumentResult>> {
  const { supabase, companyId, userId, log } = ctx
  if (joinsEntryId && (await lockedJournalEntryIds(supabase, companyId, [joinsEntryId])).has(joinsEntryId)) {
    return lockedYearRefusal(joinsEntryId)
  }
  // The copy goes only onto a verifikat that still stands: the row's booking
  // was read before, and a storno may have taken it since.
  if (joinsEntryId) {
    const stands = await entryStands(supabase, companyId, joinsEntryId)
    if (stands instanceof Error) return failed(stands)
    if (!stands) return bookingChanged(joinsEntryId)
  }
  // The copy reads as its source does: categorizing the row (again after a
  // storno) checks the seller's VAT on the row's document, a reverse charge
  // on an invoice that charged moms is refused, and nothing extracts a copy.
  // Read before anything is written, so a failed read leaves no copy on a
  // verifikat, where it would stay for good.
  const source = await readSourceReading(supabase, companyId, documentId)
  if ('error' in source) {
    log.error('attach document: reading the source failed', { cause: errorCauseTag(source.error) })
    return failed(source.error)
  }
  let copyId: string
  // How the copy takes its source's reading (writeCopyReading), or not at all.
  let reading: { onlyIfUnread: boolean } | null
  // This attempt linked a new copy onto the verifikat, which is never undone.
  let linkedNow = false
  try {
    if (joinsEntryId) {
      const linked = await linkDocumentCopyToVoucher(
        supabase,
        companyId,
        userId,
        { document_id: documentId, journal_entry_id: joinsEntryId },
        // The caller pinned this document to the bank row its verifikat books.
        { linkBasis: linkBasisColumns('user_confirmed', { rule_id: 'bank_row_document_pin' }) },
      )
      if (!linked.ok) {
        if (linked.code === 'PERIOD_LOCKED') return lockedYearRefusal(joinsEntryId)
        return linked.code === 'NOT_FOUND' ? DOC_NOT_FOUND : { ok: false, code: 'UNKNOWN_ERROR', details: { reason: linked.code } }
      }
      copyId = linked.document.id
      linkedNow = !linked.reused
      // A document of these bytes already on the verifikat keeps its own reading.
      reading = { onlyIfUnread: true }
    } else {
      const copy = await archiveDocumentCopy(supabase, companyId, userId, documentId, rowCopyScope(transactionId))
      if (!copy) return DOC_NOT_FOUND
      copyId = copy.id
      // This row's copy is only ever read from its source, so it takes the
      // reading as it is now and a retry brings a corrected one along. One
      // that followed an earlier booking of the row is that verifikat's, and
      // the pin below refuses it.
      reading = copy.journal_entry_id ? null : { onlyIfUnread: false }
    }
  } catch (error) {
    log.error('attach document: archiving the copy failed', { cause: errorCauseTag(error) })
    return failed(error)
  }
  // The verifikat the linked copy is on: the row's booking, or its
  // correction when a storno took that booking while the copy was linked.
  let copyOnEntryId = joinsEntryId
  // A link onto a verifikat is never undone, so a write that fails after it
  // leaves that copy unread: the attach fails, and a retry reuses the copy
  // and fills it (onlyIfUnread). A failure after this attempt linked the copy
  // names it (partialPostedIds), so a staged approval lands in failed_partial,
  // not rejected (#842); the error was logged here or where it happened.
  const afterLink = (failure: Failure): Failure => {
    if (!linkedNow || !copyOnEntryId) return failure
    const { error: _logged, ...refusal } = failure
    const linkedCopy = { journal_entry_id: copyOnEntryId, document_id: copyId }
    return { ...refusal, details: { ...(failure.details ?? {}), ...linkedCopy }, partialPostedIds: linkedCopy }
  }
  // A correction that took the verifikat between the check above and this
  // link may have moved its underlag to the corrected one without this copy.
  // A storno marks the verifikat reversed before it moves anything
  // (storno-service.ts), so one that still stands now has not moved its
  // underlag yet, and the copy goes where the rest goes. One that no longer
  // stands is refused before the pin, and a copy this attempt linked onto it
  // is sent after the rest by the storno's own move (followCorrection); a
  // retry reads the row's booking again and reuses that copy. A reversal with
  // no correction has nowhere to send it: the copy stays with the verifikat
  // the row was booked on. An unmatch that unbooks the row while its
  // verifikat stands is not seen here: the copy stays on that verifikat, as
  // a plain attach's link does.
  if (joinsEntryId) {
    const stands = await entryStands(supabase, companyId, joinsEntryId)
    if (stands instanceof Error) return afterLink(failed(stands))
    if (!stands) {
      if (!linkedNow) return bookingChanged(joinsEntryId)
      copyOnEntryId = await followCorrection(ctx, joinsEntryId)
      const refusal = afterLink(bookingChanged(joinsEntryId))
      // details.journal_entry_id stays the reversed one; the copy is named where it is now.
      return { ...refusal, details: { ...refusal.details, journal_entry_id: joinsEntryId, copy_journal_entry_id: copyOnEntryId } }
    }
  }
  const readingError = reading && source.reading
    ? await writeCopyReading(supabase, companyId, copyId, source.reading, reading)
    : null
  if (readingError) {
    log.error('attach document: copying the reading failed', { cause: errorCauseTag(readingError) })
    return afterLink(failed(readingError))
  }
  if (sourceHeldByRow) {
    const refusal = await releaseFromOtherRows(ctx, documentId, [{ transactionId, pinned: false, journalEntryId: null }])
    if (refusal) return afterLink(refusal)
  }
  // The copy is held by nothing else, so it is pinned the ordinary way (on a
  // booked row beside a pin that is already the verifikat's underlag); it was
  // judged against the row as the source it is a copy of. On a booked row it
  // is on the verifikat that books the row, however that booking is anchored.
  const outcome = await attachDocument(ctx, transactionId, copyId, {}, joinsEntryId)
  if (!outcome.ok) {
    if (linkedNow && outcome.error) log.error('attach document: pinning the linked copy failed', { cause: errorCauseTag(outcome.error) })
    return afterLink(outcome)
  }
  if (outcome.dryRun) return outcome
  return {
    ok: true,
    data: { ...outcome.data, journal_entry_id: outcome.data.journal_entry_id ?? joinsEntryId, copy_of_document_id: documentId },
  }
}

/** Whether the verifikat still stands (posted, not reversed by a storno). */
async function entryStands(
  supabase: OperationContext['supabase'],
  companyId: string,
  entryId: string,
): Promise<boolean | Error> {
  const { data, error } = await supabase
    .from('journal_entries')
    .select('status')
    .eq('id', entryId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) return new Error(error.message)
  return (data as { status?: string } | null)?.status === 'posted'
}

/**
 * A copy linked onto a verifikat a correction has just reversed goes to the
 * corrected verifikat the way the rest of its underlag did: the storno's own
 * move (relink_documents_to_correction), which checks the chain (source
 * reversed, target posted and its correction) and moves whatever is still on
 * the reversed one. Run twice, the second moves nothing. Only one posted
 * correction is followed: two are a pair of corrections racing, and the one
 * that lost is cancelled. Returns the verifikat the copy is on; a failed
 * move is logged and leaves it where it is.
 */
async function followCorrection(ctx: OperationContext, reversedEntryId: string): Promise<string> {
  const { supabase, companyId, userId, log } = ctx
  const { data: corrections, error } = await supabase
    .from('journal_entries')
    .select('id')
    .eq('company_id', companyId)
    .eq('correction_of_id', reversedEntryId)
    .eq('status', 'posted')
    .limit(2)
  if (error) {
    log.error('attach document: reading the correction failed', { cause: errorCauseTag(error) })
    return reversedEntryId
  }
  const found = (corrections ?? []) as Array<{ id: string }>
  if (found.length !== 1) return reversedEntryId
  const correctionId = found[0].id
  const { error: moveError } = await supabase.rpc('relink_documents_to_correction', {
    p_user_id: userId,
    p_from_entry_id: reversedEntryId,
    p_to_entry_id: correctionId,
  })
  if (moveError) {
    log.error('attach document: moving the copy to the correction failed', { cause: errorCauseTag(moveError) })
    return reversedEntryId
  }
  return correctionId
}

/** The verifikat that books the row no longer stands: retried, the attach reads the booking again. */
function bookingChanged(journalEntryId: string): Failure {
  return { ok: false, code: 'DOC_ATTACH_BOOKING_CHANGED', details: { journal_entry_id: journalEntryId } }
}

/** The columns a copy takes from its source to read as it does. */
interface CopyReading {
  extracted_data: unknown
  extracted_at: unknown
  extraction_model: unknown
  model_reading: unknown
}

/**
 * The source's reading (extracted_data and what it came from), for its copy:
 * the same bytes say the same thing. A correction (a person's marked fields,
 * or an agent's reading) lands on the source's inbox item first and reaches
 * the document only when its mirror can write
 * (mirrorCorrectedReadingToDocument: never in a locked period, and a failure
 * is only logged), so the item's reading is taken when it is a correction,
 * and the model's own reading is kept beside it as the mirror would have kept
 * it. Any other item reading (the model's, or an unread item's skeleton) is
 * the document's too, so the document's is taken. The item is the newest
 * carrying the document, as a document's reading is loaded
 * (lib/documents/reading/load.ts). A source not read gives null.
 */
async function readSourceReading(
  supabase: OperationContext['supabase'],
  companyId: string,
  sourceId: string,
): Promise<{ reading: CopyReading | null } | { error: unknown }> {
  const [{ data: source, error }, { data: item, error: itemError }] = await Promise.all([
    supabase
      .from('document_attachments')
      .select('extracted_data, extracted_at, extraction_model, model_reading')
      .eq('id', sourceId)
      .eq('company_id', companyId)
      .maybeSingle(),
    supabase
      .from('invoice_inbox_items')
      .select('extracted_data')
      .eq('company_id', companyId)
      .eq('document_id', sourceId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
  ])
  if (error) return { error }
  if (itemError) return { error: itemError }
  if (!source) return { reading: null }
  const itemReading = (item as { extracted_data?: unknown } | null)?.extracted_data ?? null
  const corrected = carriedPersonFields(itemReading) || isAgentReading(itemReading) ? itemReading : null
  const extracted = corrected ?? source.extracted_data
  if (extracted == null) return { reading: null }
  const kept = corrected != null ? modelReadingToKeep(source as DocumentReadingRow) : undefined
  return {
    reading: {
      extracted_data: extracted,
      extracted_at: source.extracted_at,
      extraction_model: source.extraction_model,
      model_reading: kept ?? source.model_reading,
    },
  }
}

/**
 * The source's reading onto its copy. With `onlyIfUnread` a copy that reads
 * something keeps it; otherwise the copy takes it only while it is on no
 * verifikat, so a row booked between the archive and this write keeps the
 * reading its verifikat was booked with. Not räkenskapsinformation, so no
 * immutability trigger guards it; a verifikat in a locked period was refused
 * before the copy was made.
 */
async function writeCopyReading(
  supabase: OperationContext['supabase'],
  companyId: string,
  copyId: string,
  reading: CopyReading,
  { onlyIfUnread }: { onlyIfUnread: boolean },
): Promise<unknown> {
  const update = supabase
    .from('document_attachments')
    .update({
      extracted_data: reading.extracted_data,
      extracted_at: reading.extracted_at,
      extraction_model: reading.extraction_model,
      model_reading: reading.model_reading,
    })
    .eq('id', copyId)
    .eq('company_id', companyId)
  const { error } = await (onlyIfUnread ? update.is('extracted_data', null) : update.is('journal_entry_id', null))
  return error ?? null
}

/**
 * Point the document at the verifikat that books its bank row. The request
 * scope (linkBasisColumns) says who confirmed it; the audit trigger on
 * document_attachments keeps when. Returns the write error, or null.
 */
async function linkToBookedEntry(
  supabase: OperationContext['supabase'],
  companyId: string,
  documentId: string,
  journalEntryId: string,
  evidence: LinkEvidence,
): Promise<unknown> {
  const { error } = await supabase
    .from('document_attachments')
    .update({ journal_entry_id: journalEntryId, ...linkBasisColumns('user_confirmed', evidence) })
    .eq('id', documentId)
    .eq('company_id', companyId)
  return error ?? null
}

/**
 * A verifikat in a locked or closed year takes no document; nothing was
 * written. The code is the PERIOD_LOCKED this operation publishes; the
 * sentences are the ones every document door gives (DOC_UPLOAD_PERIOD_LOCKED),
 * not PERIOD_LOCKED's advice to move an entry date, and the next step is this
 * operation's own for a locked year (DOC_ATTACH_PERIOD_LOCKED): the document
 * is already stored, so no new upload.
 */
function lockedYearRefusal(journalEntryId: string): Extract<OperationOutcome<AttachDocumentResult>, { ok: false }> {
  const answer = getErrorEntry('DOC_UPLOAD_PERIOD_LOCKED')!
  return {
    ok: false,
    code: 'PERIOD_LOCKED',
    details: { journal_entry_id: journalEntryId },
    messageSv: answer.message_sv,
    messageEn: answer.message_en,
    remediation: getErrorEntry('DOC_ATTACH_PERIOD_LOCKED')!.remediation,
  }
}

/**
 * Add a document to the verifikat of a booked row whose pinned document is
 * already that verifikat's underlag: a second receipt, the invoice beside a
 * payment confirmation. The pin stays and the posted entry is untouched; the
 * verifikat gains one more underlag (BFL 5 kap 6-7 §§), linked with who
 * confirmed it. The link is written first, so a closed or locked period
 * refuses with nothing written. The inbox item the document came from then
 * reads matched and handled, as after a pin.
 */
async function attachBesidePin(
  ctx: OperationContext,
  transactionId: string,
  documentId: string,
  docJournalEntryId: string | null,
  journalEntryId: string,
  movedFrom: string[],
): Promise<OperationOutcome<AttachDocumentResult>> {
  const { supabase, companyId, log } = ctx
  if (docJournalEntryId !== journalEntryId) {
    const linkErr = await linkToBookedEntry(supabase, companyId, documentId, journalEntryId, { rule_id: 'bank_row_extra_underlag' })
    if (linkErr) {
      if (isPeriodLockRefusal(linkErr)) return lockedYearRefusal(journalEntryId)
      log.error('attach document: adding underlag to the verifikat failed', { cause: errorCauseTag(linkErr) })
      return failed(linkErr)
    }
  }

  // Best-effort, as for a pin: the link above is the legally relevant write.
  const { error: inboxLinkErr } = await supabase
    .from('invoice_inbox_items')
    .update({ matched_transaction_id: transactionId })
    .eq('document_id', documentId)
    .eq('company_id', companyId)
    .is('matched_transaction_id', null)
    .is('created_supplier_invoice_id', null)
  if (inboxLinkErr) {
    log.error('attach document: inbox back-link failed', { cause: errorCauseTag(inboxLinkErr) })
  }
  await completeInboxItemsForBookedTransaction(supabase, companyId, transactionId, {
    directJournalEntryId: journalEntryId,
  })

  return {
    ok: true,
    data: {
      transaction_id: transactionId,
      document_id: documentId,
      // Nothing was replaced: the pin stays beside the added document.
      previous_document_id: null,
      journal_entry_id: journalEntryId,
      moved_from_transaction_ids: movedFrom,
      copy_of_document_id: null,
    },
  }
}

/**
 * Take the document off a transaction that is not booked against it. A
 * transaction with no document answers success (nothing to detach).
 */
export async function detachDocumentFromTransaction(
  ctx: OperationContext,
  transactionId: string,
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<DetachDocumentResult>> {
  const { supabase, companyId, log } = ctx

  const { data: tx, error: fetchError } = await supabase
    .from('transactions')
    .select('id, document_id')
    .eq('id', transactionId)
    .eq('company_id', companyId)
    .maybeSingle()
  const txReadFailure = readFailure(fetchError, TX_NOT_FOUND)
  if (txReadFailure) return txReadFailure
  if (!tx) return TX_NOT_FOUND

  const pinnedDocumentId = (tx.document_id as string | null) ?? null
  if (pinnedDocumentId) {
    const { data: doc, error: docError } = await supabase
      .from('document_attachments')
      .select('journal_entry_id')
      .eq('id', pinnedDocumentId)
      .eq('company_id', companyId)
      .maybeSingle()
    if (docError) return failed(docError)
    if (doc?.journal_entry_id) {
      return { ok: false, code: 'DOC_DETACH_POSTED', details: { document_id: pinnedDocumentId } }
    }
  }

  if (options.dryRun) {
    const { data: inboxItems, error: inboxError } = await supabase
      .from('invoice_inbox_items')
      .select('id')
      .eq('company_id', companyId)
      .eq('matched_transaction_id', transactionId)
      .is('created_journal_entry_id', null)
    if (inboxError) return failed(inboxError)
    return {
      ok: true,
      dryRun: true,
      preview: {
        transaction_id: transactionId,
        document_id: pinnedDocumentId,
        would_detach: pinnedDocumentId != null,
        released_inbox_item_ids: ((inboxItems ?? []) as Array<{ id: string }>).map((i) => i.id),
      },
    }
  }

  // Step 1: release the inbox back-link BEFORE the pin. Otherwise the item
  // still says matched_transaction_id = this transaction, and the next
  // categorize/book anchors the DETACHED document onto the new verifikat as
  // immutable underlag (BFL 5 kap 7 §). Items already consumed by a verifikat
  // stay. Not best-effort: a stale back-link is the defect this prevents.
  const { error: inboxUnlinkErr } = await supabase
    .from('invoice_inbox_items')
    .update({ matched_transaction_id: null })
    .eq('company_id', companyId)
    .eq('matched_transaction_id', transactionId)
    .is('created_journal_entry_id', null)
  if (inboxUnlinkErr) {
    // Coded cause only: raw driver messages can quote row values.
    log.error('detach document: inbox unlink failed', { cause: errorCauseTag(inboxUnlinkErr) })
    return { ok: false, code: 'DOC_DETACH_INBOX_UNLINK_FAILED' }
  }

  // Step 2: clear the pin only if it is still the document read above (or
  // still empty). A concurrent attach wins; this detach then did not happen.
  let clearPin = supabase
    .from('transactions')
    .update({ document_id: null })
    .eq('id', transactionId)
    .eq('company_id', companyId)
  clearPin = pinnedDocumentId ? clearPin.eq('document_id', pinnedDocumentId) : clearPin.is('document_id', null)
  const { data: cleared, error: updateError } = await clearPin.select('id').maybeSingle()
  if (updateError) {
    // The enforce_transactions_document_immutability trigger's stable prefix.
    if (isImmutabilityError(updateError)) {
      return { ok: false, code: 'DOC_DETACH_POSTED', details: { document_id: pinnedDocumentId } }
    }
    log.error('detach document: transaction update failed', { cause: errorCauseTag(updateError) })
    return failed(updateError)
  }
  if (!cleared) return { ok: false, code: 'DOC_DETACH_CONCURRENT' }

  return {
    ok: true,
    data: { transaction_id: transactionId, document_id: null, detached_document_id: pinnedDocumentId },
  }
}
