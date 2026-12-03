/**
 * A wrongly linked underlag: the link is struck, nothing moves, nothing is
 * deleted, and the right verifikat gets a copy.
 *
 * A document row keeps the verifikat it was linked to for good
 * (enforce_document_journal_entry_immutability) and a document on a posted
 * verifikat is never deleted (block_document_deletion, BFL 7 kap 2 §). An
 * underlag attached to the wrong verifikat is therefore corrected the way a
 * line is struck inside its verifikat, a rättelse of the verifikation
 * (BFL 5 kap 9 §; BFNAR 2013:2 punkt 5.15):
 *
 *   1. the right verifikat gets a byte-identical copy (linkDocumentCopyToVoucher:
 *      every link rule for that verifikat, the bytes checked against the
 *      source's SHA-256, idempotent per document and verifikat);
 *   2. the link on the wrong verifikat is struck on the document's own row:
 *      link_struck_at (when), link_struck_by (who), link_struck_reason (why)
 *      and link_struck_copy_id, set once.
 *
 * The copy comes first: when the strike fails after it (a lock taken in
 * between), the right verifikat already has its underlag and a second try
 * reuses the copy. The rules mirror enforce_document_link_strike (migration
 * 20261127160000), which stays the authority: the session's own user and the
 * database clock are what it writes, whatever the request sends, and a
 * strike that races past these checks is refused there.
 *
 * The window is the one of every rättelse in the same verifikat: a posted
 * verifikat whose date is in an open, unlocked period after the company's
 * lock date (resolvePeriodStatusForDate). A document a bank transaction or a
 * supplier invoice holds as its own underlag is refused here, as
 * detach_underlag_duplicate refuses it: that register keeps it on the
 * verifikat (document-attach.ts never replaces the pin of a posted one).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'
import { resolvePeriodStatusForDate } from '@/lib/core/bookkeeping/period-status'
import { checkDocumentLink, linkDocumentCopyToVoucher, type LinkDocumentRefusal } from '@/lib/documents/link-document'

/** The longest reason the database takes (document_attachments_link_strike_check). */
export const STRIKE_REASON_MAX_LENGTH = 500

export interface StrikeLinkInput {
  document_id: string
  /** The verifikat the underlag belongs to: it gets a byte-identical copy. */
  journal_entry_id: string
  /** Why the link is struck, as the person writes it. */
  reason: string
  /**
   * The verifikat the caller saw the document on. When given, the strike is
   * refused if the document is on another one now: a correction of that
   * verifikat carries its underlag on to the correction, and a staged strike
   * approved after it would strike the link there instead.
   */
  holder_journal_entry_id?: string | null
}

export type StrikeLinkRefusalCode =
  | 'DOC_STRIKE_NOT_LINKED'
  | 'DOC_STRIKE_HOLDER_CHANGED'
  | 'DOC_STRIKE_ALREADY_STRUCK'
  | 'DOC_STRIKE_NOT_CURRENT'
  | 'DOC_STRIKE_NOT_POSTED'
  | 'DOC_STRIKE_PERIOD_LOCKED'
  | 'DOC_STRIKE_PINNED_TRANSACTION'
  | 'DOC_STRIKE_PINNED_SUPPLIER_INVOICE'
  | 'DOC_STRIKE_SAME_VERIFIKAT'
  | 'DOC_STRIKE_TARGET_NOT_POSTED'
  | 'DOC_STRIKE_TARGET_PERIOD_LOCKED'
  | 'DOC_STRIKE_REASON_REQUIRED'
  | 'DOC_STRIKE_ACTOR_REQUIRED'
  | 'DOC_STRIKE_COPY_INVALID'

export type StrikeLinkRefusal =
  | { ok: false; code: 'NOT_FOUND'; resource: 'document' | 'journal_entry' }
  | { ok: false; code: StrikeLinkRefusalCode }

export interface StruckDocument {
  id: string
  file_name: string
  journal_entry_id: string
  link_struck_at: string
  link_struck_by: string
  link_struck_reason: string
  link_struck_copy_id: string | null
}

export type StrikeLinkResult =
  | {
      ok: true
      document: StruckDocument
      /** The copy the right verifikat holds now; reused when it already held these bytes. */
      copy: { id: string; journal_entry_id: string; reused: boolean }
    }
  | StrikeLinkRefusal

/** The trigger's refusals, by the code its message starts with: what changed since the checks above. */
const TRIGGER_REFUSALS: Readonly<Record<string, StrikeLinkRefusalCode>> = {
  DOC_STRIKE_PERMANENT: 'DOC_STRIKE_ALREADY_STRUCK',
  DOC_STRIKE_NOT_LINKED: 'DOC_STRIKE_NOT_LINKED',
  DOC_STRIKE_NOT_CURRENT: 'DOC_STRIKE_NOT_CURRENT',
  DOC_STRIKE_NOT_POSTED: 'DOC_STRIKE_NOT_POSTED',
  DOC_STRIKE_PERIOD_LOCKED: 'DOC_STRIKE_PERIOD_LOCKED',
  DOC_STRIKE_REASON_REQUIRED: 'DOC_STRIKE_REASON_REQUIRED',
  DOC_STRIKE_ACTOR_REQUIRED: 'DOC_STRIKE_ACTOR_REQUIRED',
  DOC_STRIKE_COPY_INVALID: 'DOC_STRIKE_COPY_INVALID',
}

/** The trigger's refusal of a strike, read from its message; null for any other failure. */
function triggerRefusal(message: string): StrikeLinkRefusalCode | null {
  const code = /\b(DOC_STRIKE_[A-Z_]+)\b/.exec(message)?.[1]
  if (!code) return null
  // One code for both registers; the message names which one holds it.
  if (code === 'DOC_STRIKE_PINNED') {
    return /supplier invoice/.test(message) ? 'DOC_STRIKE_PINNED_SUPPLIER_INVOICE' : 'DOC_STRIKE_PINNED_TRANSACTION'
  }
  return TRIGGER_REFUSALS[code] ?? null
}

/** `.maybeSingle()` found no row (PGRST116) or the id is no UUID (22P02): no row can match. */
function isLookupMiss(error: { code?: string | null } | null): boolean {
  return !error || error.code === 'PGRST116' || error.code === '22P02'
}

/** A verifikat as the strike names it to a person: its number, or null when it has none. */
export interface StrikeVerifikat {
  journal_entry_id: string
  voucher_series: string | null
  voucher_number: number | null
}

/** What a strike would do, from the same rules as the strike itself: nothing is written. */
export interface StrikeLinkPreview {
  document_id: string
  file_name: string
  /** The verifikat the document is on now: its link is struck there. */
  struck_on: StrikeVerifikat
  /** The verifikat the document belongs to: it gets a byte-identical copy. */
  copy_to: StrikeVerifikat
  reason: string
}

type StrikeCheck =
  | {
      ok: true
      doc: { id: string; file_name: string; journal_entry_id: string }
      holder: StrikeVerifikat
      target: StrikeVerifikat
      reason: string
    }
  | StrikeLinkRefusal

/** Every rule of a strike that can be read before anything is written. */
async function checkStrike(supabase: SupabaseClient, companyId: string, input: StrikeLinkInput): Promise<StrikeCheck> {
  const reason = input.reason.trim()
  if (!reason) return { ok: false, code: 'DOC_STRIKE_REASON_REQUIRED' }

  const { data: docRow, error: docError } = await supabase
    .from('document_attachments')
    .select('id, file_name, journal_entry_id, is_current_version, link_struck_at')
    .eq('id', input.document_id)
    .eq('company_id', companyId)
    .maybeSingle()
  if (!isLookupMiss(docError)) throw dbError(docError, 'document strike: document lookup failed')
  const doc = (docError ? null : docRow) as {
    id: string
    file_name: string
    journal_entry_id: string | null
    is_current_version: boolean
    link_struck_at: string | null
  } | null
  if (!doc) return { ok: false, code: 'NOT_FOUND', resource: 'document' }
  if (!doc.journal_entry_id) return { ok: false, code: 'DOC_STRIKE_NOT_LINKED' }
  // A uuid is the same in either case, and the database answers lower case:
  // compared as written, an upper-case id would read as another verifikat.
  const holderId = doc.journal_entry_id.toLowerCase()
  if (input.holder_journal_entry_id && holderId !== input.holder_journal_entry_id.toLowerCase()) {
    return { ok: false, code: 'DOC_STRIKE_HOLDER_CHANGED' }
  }
  if (doc.link_struck_at) return { ok: false, code: 'DOC_STRIKE_ALREADY_STRUCK' }
  if (!doc.is_current_version) return { ok: false, code: 'DOC_STRIKE_NOT_CURRENT' }
  if (holderId === input.journal_entry_id.toLowerCase()) return { ok: false, code: 'DOC_STRIKE_SAME_VERIFIKAT' }

  const [holderRes, targetRes, txPinRes, siPinRes] = await Promise.all([
    supabase
      .from('journal_entries')
      .select('id, status, entry_date, voucher_series, voucher_number')
      .eq('id', doc.journal_entry_id)
      .eq('company_id', companyId)
      .maybeSingle(),
    supabase
      .from('journal_entries')
      .select('id, status, voucher_series, voucher_number')
      .eq('id', input.journal_entry_id)
      .eq('company_id', companyId)
      .maybeSingle(),
    supabase.from('transactions').select('id').eq('company_id', companyId).eq('document_id', doc.id).limit(1),
    supabase.from('supplier_invoices').select('id').eq('company_id', companyId).eq('document_id', doc.id).limit(1),
  ])
  if (!isLookupMiss(holderRes.error)) throw dbError(holderRes.error, 'document strike: verifikat lookup failed')
  if (!isLookupMiss(targetRes.error)) throw dbError(targetRes.error, 'document strike: target verifikat lookup failed')
  if (txPinRes.error) throw dbError(txPinRes.error, 'document strike: transaction pin lookup failed')
  if (siPinRes.error) throw dbError(siPinRes.error, 'document strike: supplier invoice lookup failed')

  type EntryRow = { id: string; status: string; voucher_series: string | null; voucher_number: number | null }
  const holder = (holderRes.error ? null : holderRes.data) as (EntryRow & { entry_date: string }) | null
  if (!holder || holder.status !== 'posted') return { ok: false, code: 'DOC_STRIKE_NOT_POSTED' }
  const target = (targetRes.error ? null : targetRes.data) as EntryRow | null
  if (!target) return { ok: false, code: 'NOT_FOUND', resource: 'journal_entry' }
  if (target.status !== 'posted') return { ok: false, code: 'DOC_STRIKE_TARGET_NOT_POSTED' }
  if (((txPinRes.data ?? []) as unknown[]).length > 0) return { ok: false, code: 'DOC_STRIKE_PINNED_TRANSACTION' }
  if (((siPinRes.data ?? []) as unknown[]).length > 0) return { ok: false, code: 'DOC_STRIKE_PINNED_SUPPLIER_INVOICE' }

  // Fails closed: a period that cannot be read is reported locked.
  const period = await resolvePeriodStatusForDate(supabase, companyId, holder.entry_date)
  if (period.status !== 'open') return { ok: false, code: 'DOC_STRIKE_PERIOD_LOCKED' }

  const named = (row: EntryRow): StrikeVerifikat => ({
    journal_entry_id: row.id,
    voucher_series: row.voucher_series ?? null,
    voucher_number: row.voucher_number ?? null,
  })
  return {
    ok: true,
    doc: { id: doc.id, file_name: doc.file_name, journal_entry_id: doc.journal_entry_id },
    holder: named(holder),
    target: named(target),
    reason,
  }
}

/** A refusal of the copy onto the right verifikat, as the strike answers it. */
function copyRefusal(copied: LinkDocumentRefusal): StrikeLinkRefusal {
  if (copied.code === 'PERIOD_LOCKED') return { ok: false, code: 'DOC_STRIKE_TARGET_PERIOD_LOCKED' }
  if (copied.code === 'NOT_FOUND') {
    return { ok: false, code: 'NOT_FOUND', resource: copied.details.resource === 'document' ? 'document' : 'journal_entry' }
  }
  // A copy never refuses for "held elsewhere", and no line was named.
  throw new Error(`document strike: unexpected copy refusal ${copied.code}`)
}

/**
 * Why the strike's update matched no row, read after it: the document is on
 * another verifikat now (a correction carried it on), or a strike made at the
 * same moment won.
 */
async function missedStrike(
  supabase: SupabaseClient,
  companyId: string,
  doc: { id: string; journal_entry_id: string },
): Promise<StrikeLinkRefusalCode> {
  const { data, error } = await supabase
    .from('document_attachments')
    .select('journal_entry_id')
    .eq('id', doc.id)
    .eq('company_id', companyId)
    .maybeSingle()
  if (!isLookupMiss(error)) throw dbError(error, 'document strike: document re-read failed')
  const now = (error ? null : data) as { journal_entry_id: string | null } | null
  return now && now.journal_entry_id !== doc.journal_entry_id ? 'DOC_STRIKE_HOLDER_CHANGED' : 'DOC_STRIKE_ALREADY_STRUCK'
}

/**
 * What striking the link of `input.document_id` would do: every rule the
 * strike reads before it writes, the copy's link rules included, and nothing
 * written. The staged agent tool shows it to the person who approves.
 */
export async function previewDocumentStrike(
  supabase: SupabaseClient,
  companyId: string,
  input: StrikeLinkInput,
): Promise<{ ok: true; preview: StrikeLinkPreview } | StrikeLinkRefusal> {
  const check = await checkStrike(supabase, companyId, input)
  if (!check.ok) return check
  const copy = await checkDocumentLink(
    supabase,
    companyId,
    { document_id: check.doc.id, journal_entry_id: check.target.journal_entry_id },
    { asCopy: true },
  )
  if (!copy.ok) return copyRefusal(copy)
  return {
    ok: true,
    preview: {
      document_id: check.doc.id,
      file_name: check.doc.file_name,
      struck_on: check.holder,
      copy_to: check.target,
      reason: check.reason,
    },
  }
}

/**
 * Strike the link of `input.document_id` on the verifikat that holds it and
 * give `input.journal_entry_id` a copy. `userId` is the person: the uploader
 * of the copy, and who the strike names (the database takes the session's
 * user over it). Throws on a database failure; every rule answers a refusal.
 */
export async function strikeDocumentLink(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  input: StrikeLinkInput,
): Promise<StrikeLinkResult> {
  const check = await checkStrike(supabase, companyId, input)
  if (!check.ok) return check
  const { doc, target, reason } = check

  const copied = await linkDocumentCopyToVoucher(supabase, companyId, userId, {
    document_id: doc.id,
    journal_entry_id: target.journal_entry_id,
  })
  if (!copied.ok) return copyRefusal(copied)

  // The database writes who (the session's user) and when (its own clock);
  // the values here are what a caller without a session asks for.
  const { data: struck, error: strikeError } = await supabase
    .from('document_attachments')
    .update({
      link_struck_at: new Date().toISOString(),
      link_struck_by: userId,
      link_struck_reason: reason,
      link_struck_copy_id: copied.document.id,
    })
    .eq('id', doc.id)
    .eq('company_id', companyId)
    // The verifikat the checks read: a correction that carried the document
    // on while the copy was made matches no row, so its link is not struck.
    .eq('journal_entry_id', doc.journal_entry_id)
    .is('link_struck_at', null)
    .select('id, file_name, journal_entry_id, link_struck_at, link_struck_by, link_struck_reason, link_struck_copy_id')
    .maybeSingle()
  if (strikeError) {
    const refusal = triggerRefusal(strikeError.message ?? '')
    if (refusal) return { ok: false, code: refusal }
    throw dbError(strikeError, 'document strike: update failed')
  }
  if (!struck) return { ok: false, code: await missedStrike(supabase, companyId, doc) }

  return {
    ok: true,
    document: struck as StruckDocument,
    copy: { id: copied.document.id, journal_entry_id: target.journal_entry_id, reused: copied.reused },
  }
}
