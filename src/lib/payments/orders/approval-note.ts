/**
 * Whose approval an API call relays: a byrå's portal where the client attests
 * its payments approves them in Accounted with the byrå's own key, so the
 * key's user is the approver on record (approved_by). The approve call may
 * name the person in the caller's own system as free text. It is kept in the
 * order's history (the 'approved' event's detail, append-only) and shown on
 * the Betalningar page for the order's latest approval; it never replaces
 * approved_by.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import { fetchAllRows } from '@/lib/supabase/fetch-all'

export const APPROVAL_NOTE_MAX_LENGTH = 200

/** One line of text, trimmed, 1 to 200 characters. */
export const ApprovalNoteSchema = z
  .string()
  .trim()
  .min(1)
  .max(APPROVAL_NOTE_MAX_LENGTH)
  .refine((value) => !/[\u0000-\u001f\u007f-\u009f]/.test(value), 'One line, no control characters')

/** The key the note is kept under in the 'approved' event's detail. */
export const APPROVAL_NOTE_DETAIL_KEY = 'approval_note'

/**
 * The note of each order's latest approval, for the orders given. An order
 * approved with a note, taken back and approved again without one has none:
 * only the latest 'approved' event counts.
 */
export async function latestApprovalNotes(
  supabase: SupabaseClient,
  companyId: string,
  orderIds: readonly string[],
): Promise<Map<string, string>> {
  const notes = new Map<string, string>()
  if (orderIds.length === 0) return notes
  const events = await fetchAllRows<{ payment_order_id: string; detail: Record<string, unknown> | null }>(({ from, to }) =>
    supabase
      .from('payment_order_events')
      .select('payment_order_id, detail')
      .eq('company_id', companyId)
      .eq('event_type', 'approved')
      .in('payment_order_id', [...orderIds])
      .order('occurred_at', { ascending: false })
      .order('id', { ascending: false })
      .range(from, to),
  )
  const seen = new Set<string>()
  for (const event of events) {
    if (seen.has(event.payment_order_id)) continue
    seen.add(event.payment_order_id)
    const note = event.detail?.[APPROVAL_NOTE_DETAIL_KEY]
    if (typeof note === 'string' && note.length > 0) notes.set(event.payment_order_id, note)
  }
  return notes
}
