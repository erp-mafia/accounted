import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'

/**
 * Marking webshop order rows as booked outside the integration (Markera som
 * bokförd): the row leaves Att bokföra without a verifikat. One order
 * (POST /api/webshop-orders/[id]/mark-booked) and several at once
 * (POST /api/webshop-orders/bulk-mark-booked) mark by the same rules, here.
 */

/** The columns of a webshop_orders row the mark decides on, with the number a report names it by. */
export interface MarkCandidate {
  id: string
  order_number: string | null
  row_type: 'order' | 'refund'
  status: string
  refunded_total: number
  journal_entry_id: string | null
  invoice_id: string | null
  manually_booked_at: string | null
  manually_voided: boolean | null
  hidden_at: string | null
  legacy_transaction_id: string | null
}

/** Why a row is not marked: a code of the structured-error registry. */
export interface MarkRefusal {
  code: string
  details?: Record<string, unknown>
}

export type MarkOutcome =
  | { ok: true; alreadyMarked: boolean; linkUpdated: boolean }
  | { ok: false; refusal: MarkRefusal }

/**
 * Why a row takes neither mark, booked outside or voided: it names a
 * verifikat or an invoice, or it is hidden (Dölj) until Visa igen shows it.
 */
export function closedOrderRefusal(
  order: Pick<MarkCandidate, 'journal_entry_id' | 'invoice_id' | 'hidden_at'>,
): MarkRefusal | null {
  if (order.journal_entry_id) {
    return { code: 'WEBSHOP_ORDER_ALREADY_BOOKED', details: { journal_entry_id: order.journal_entry_id } }
  }
  if (order.invoice_id) {
    return { code: 'WEBSHOP_ORDER_ALREADY_INVOICED', details: { invoice_id: order.invoice_id } }
  }
  if (order.hidden_at) return { code: 'WEBSHOP_ORDER_HIDDEN' }
  return null
}

/** Why a row cannot be marked as booked outside: it is closed, or voided until the void is undone. */
export function markOrderRefusal(
  order: Pick<MarkCandidate, 'journal_entry_id' | 'invoice_id' | 'hidden_at' | 'manually_voided'>,
): MarkRefusal | null {
  return closedOrderRefusal(order) ?? (order.manually_voided ? { code: 'WEBSHOP_ORDER_VOIDED' } : null)
}

/**
 * Why a verifikat cannot be named as the one that covers the orders: it must
 * be a real, posted entry in this company. Linking a draft or cancelled entry
 * would assert underlag that does not exist in the ledger. Throws when the
 * read fails.
 */
export async function markLinkRefusal(
  supabase: SupabaseClient,
  companyId: string,
  journalEntryId: string,
): Promise<MarkRefusal | null> {
  const { data: entry, error } = await supabase
    .from('journal_entries')
    .select('id, status')
    .eq('id', journalEntryId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) throw dbError(error, 'webshop order mark: verifikat lookup')
  if (!entry) {
    return { code: 'WEBSHOP_ORDER_MARK_ENTRY_NOT_FOUND', details: { journal_entry_id: journalEntryId } }
  }
  if (entry.status !== 'posted') {
    return {
      code: 'WEBSHOP_ORDER_MARK_ENTRY_NOT_POSTED',
      details: { journal_entry_id: journalEntryId, status: entry.status },
    }
  }
  return null
}

/**
 * Mark one order/refund row as booked outside the integration.
 * `journalEntryId` is the verifikat that covers it, already checked with
 * markLinkRefusal, or null. `markedAt` is the moment the person marked: rows
 * marked in one go share it, since which of an order's two sources was marked
 * first decides where its later rows book (same-order.ts). Throws when the
 * database fails.
 */
export async function markOrderBooked(
  supabase: SupabaseClient,
  { companyId, userId, markedAt }: { companyId: string; userId: string; markedAt: string },
  order: MarkCandidate,
  journalEntryId: string | null,
): Promise<MarkOutcome> {
  const refusal = markOrderRefusal(order)
  if (refusal) return { ok: false, refusal }

  // Same open-twin gate as the book/create-invoice routes (skeptic
  // finding): when the money event also sits as an OPEN row in the legacy
  // transactions inbox, marking the order would hide the twin while it is
  // still bookable there, so the sale could reach the ledger twice. The
  // user must book or ignore the feed row first; an ignored or booked feed
  // row unlocks the mark (no open path to a duplicate remains).
  if (order.legacy_transaction_id) {
    const { data: legacyTxn, error: legacyError } = await supabase
      .from('open_bank_rows')
      .select('id')
      .eq('id', order.legacy_transaction_id)
      .eq('company_id', companyId)
      .maybeSingle()
    // Unread is not "no open twin": the mark would hide a row still bookable there.
    if (legacyError) throw dbError(legacyError, 'webshop order mark: legacy feed lookup')
    if (legacyTxn) {
      return {
        ok: false,
        refusal: {
          code: 'WEBSHOP_ORDER_LEGACY_TRANSACTION_OPEN',
          details: { transaction_id: legacyTxn.id },
        },
      }
    }
  }

  if (order.manually_booked_at) {
    // Idempotent for a bare re-mark (mirrors the transactions ignore
    // route). A re-mark WITH a verifikat reference updates the link
    // instead of silently dropping it (skeptic finding): the row is only
    // marked, not booked, so refining the informational link is safe.
    if (!journalEntryId) return { ok: true, alreadyMarked: true, linkUpdated: false }
    const { data: linked, error: linkError } = await supabase
      .from('webshop_orders')
      .update({ manually_booked_journal_entry_id: journalEntryId })
      .eq('id', order.id)
      .eq('company_id', companyId)
      .is('journal_entry_id', null)
      .is('invoice_id', null)
      // Still marked: a mark undone since the read must not get a verifikat.
      .not('manually_booked_at', 'is', null)
      .eq('manually_voided', false)
      .select('id')
    if (linkError) throw dbError(linkError, 'webshop order mark: verifikat link')
    if (!linked || linked.length === 0) return { ok: false, refusal: { code: 'WEBSHOP_ORDER_MARK_RACED' } }
    return { ok: true, alreadyMarked: true, linkUpdated: true }
  }

  // Conditional claim: a concurrent book/create-invoice between the read
  // and this update must win cleanly (zero rows matched here).
  const claim = supabase
    .from('webshop_orders')
    .update({
      manually_booked_at: markedAt,
      manually_booked_by: userId,
      manually_booked_journal_entry_id: journalEntryId,
    })
    .eq('id', order.id)
    .eq('company_id', companyId)
    .is('journal_entry_id', null)
    .is('invoice_id', null)
    .is('manually_booked_at', null)
    .is('hidden_at', null)
  // A legacy twin the sync linked since the read has not been through the
  // open-twin gate above, so the claim leaves the row alone.
  const { data: marked, error: markError } = await (
    order.legacy_transaction_id ? claim : claim.is('legacy_transaction_id', null)
  ).select('id')
  if (markError) throw dbError(markError, 'webshop order mark')
  // Raced: booked, invoiced, marked, hidden or linked to a legacy twin since the read.
  if (!marked || marked.length === 0) {
    return { ok: false, refusal: { code: 'WEBSHOP_ORDER_MARK_RACED' } }
  }
  return { ok: true, alreadyMarked: false, linkUpdated: false }
}
