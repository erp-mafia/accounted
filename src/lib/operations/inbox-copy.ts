/**
 * A copy of a purchase the company has booked already leaves the Inkorg as
 * soon as it is read, instead of asking who paid for it.
 *
 * The same receipt reaches a company twice whenever it comes in through two
 * doors: forwarded to the inbox address in October and booked, then read
 * again from the connected mailbox in December. The file check at the door
 * (a byte-identical copy) misses it whenever the sender makes the file anew
 * per mail, so the copy was filed, read, and asked about as a purchase of its
 * own. Read here, by the purchase rule (lib/documents/same-purchase-reading.ts):
 * the same total, and the same supplier and document number, the same mail
 * subject, or the same supplier, day and minute, as an item booked or
 * registered already. A proof that is
 * only likely (the same supplier, price and day) never acts by itself: the
 * list says it (lib/inkorg/same-purchase.ts) and a person decides.
 *
 * Taking it out is the Inkorg's own "Ta bort ur Inkorgen" (deleteInboxItem):
 * the document stays in the archive and the item can be put back from
 * Senast borttagna, recorded as done by the system. Never a half of a
 * purchase whose other half is booked from the same mail: that one is added
 * to the booking (lib/inkorg/pairs.ts, already_booked_with), not removed.
 * Two documents of one mail that the pair rule does not pair, an invoice and
 * its receipt, are one document twice when they carry the same supplier and
 * number: the receipt booked in May with a reading that did not yet say it
 * was a receipt, and the invoice of the same mail read in December, asked how
 * it would be paid. Inside one mail only the number proves it: every file of
 * a mail has its subject and its time.
 *
 * Runs where the inflow sorter runs (sortInboxItem, behind the inflow_sorter
 * switch), once the reading has landed. Best effort: a failure is logged and
 * the item stays, asking as before.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { deleteInboxItem, resolveInboxBookedState } from '@/lib/documents/inbox-item-actions'
import { INBOX_ITEM_DOCUMENT_HOLD, itemStage, withDocumentHold, type DocumentHoldRow } from '@/lib/documents/inbox-item-state'
import { purchaseFingerprint, samePurchaseBasis, SURE_PURCHASE_BASES, type SamePurchaseBasis } from '@/lib/documents/same-purchase-reading'
import { purchaseAgreement, purchaseFacts, type PurchaseFacts } from '@/lib/inkorg/pairs'
import { readArrivalIds } from '@/lib/inkorg/pairs-read'
import { createLogger, type Logger } from '@/lib/logger'

const defaultLog = createLogger('inbox.copy')

/** Who takes a copy out, as Senast borttagna names it. */
export const INBOX_COPY_ACTOR_LABEL = 'inflow-sorter'

const ITEM_COLUMNS = `id, user_id, status, created_at, document_id, kind_hint, email_subject, resend_email_id, extracted_data, routed_to_arkiv_at, matched_transaction_id, created_supplier_invoice_id, created_journal_entry_id, ${INBOX_ITEM_DOCUMENT_HOLD}`

/** The most candidates one amount brings back: a copy is read against at most this many items of the same total. */
const CANDIDATES_READ = 200

interface ItemRow {
  id: string
  user_id: string | null
  status: string | null
  created_at: string | null
  document_id: string | null
  kind_hint: string | null
  email_subject: string | null
  resend_email_id: string | null
  extracted_data: Record<string, unknown> | null
  routed_to_arkiv_at: string | null
  matched_transaction_id: string | null
  created_supplier_invoice_id: string | null
  created_journal_entry_id: string | null
  document_journal_entry_id: string | null
  matched_transaction_journal_entry_id?: string | null
}

export interface CopyRemoved {
  /** The booked or registered item it is a copy of. */
  copyOf: string
  basis: SamePurchaseBasis
}

/** The total as the reading stores it, as the filter compares it: JSON's own text for the number. */
function totalText(reading: Record<string, unknown> | null): string | null {
  const total = (reading?.totals as { total?: unknown } | null | undefined)?.total
  if (typeof total === 'number' && Number.isFinite(total)) return String(total)
  if (typeof total === 'string' && total.trim() !== '' && Number.isFinite(Number(total))) return total.trim()
  return null
}

/** The two are an invoice and its receipt by the pair rule (lib/inkorg/pairs.ts), in either order. */
function invoiceAndReceipt(a: PurchaseFacts | null, b: PurchaseFacts | null): boolean {
  if (!a || !b) return false
  return (purchaseAgreement(a, b) ?? purchaseAgreement(b, a)) !== null
}

/**
 * A booked item of the item's own mail is the pair's when the pair rule pairs
 * the two (the invoice and its receipt: added to that booking, never removed).
 * Otherwise it is a twin only on the number: inside one mail the subject and
 * the time are every file's.
 */
function sameMailTwin(item: Pick<ItemRow, 'kind_hint' | 'extracted_data'>, twin: Pick<ItemRow, 'kind_hint' | 'extracted_data'>, basis: SamePurchaseBasis): boolean {
  return basis === 'number' && !invoiceAndReceipt(purchaseFacts(item), purchaseFacts(twin))
}

/**
 * The booked item `item` is a copy of, on a sure proof, or null. Reads the
 * company's items of the same total; a booked half of the item's own mail is
 * no twin here (it is the pair's).
 */
export async function bookedTwinOf(
  supabase: SupabaseClient,
  companyId: string,
  item: ItemRow,
): Promise<{ twin: ItemRow; basis: SamePurchaseBasis } | null> {
  const print = purchaseFingerprint(item)
  const total = totalText(item.extracted_data)
  if (!print || total === null) return null

  const { data, error } = await supabase
    .from('invoice_inbox_items')
    .select(ITEM_COLUMNS)
    .eq('company_id', companyId)
    .neq('id', item.id)
    .is('routed_to_arkiv_at', null)
    .eq('extracted_data->totals->>total', total)
    .order('created_at', { ascending: true })
    .limit(CANDIDATES_READ)
  if (error) throw new Error(`copy candidates read failed: ${error.message}`)
  const rows = ((data ?? []) as unknown as Array<ItemRow & DocumentHoldRow>).map(withDocumentHold) as ItemRow[]
  if (rows.length === 0) return null

  const booked = await resolveInboxBookedState(supabase, companyId, rows as unknown as Parameters<typeof resolveInboxBookedState>[2])
  const candidates = rows
    .map((row) => ({ ...row, matched_transaction_journal_entry_id: booked.get(row.id)?.journalEntryId ?? null }))
    .filter((row) => itemStage(row) === 'booked')
    .flatMap((row) => {
      const other = purchaseFingerprint(row)
      const basis = other ? samePurchaseBasis(print, other) : null
      return basis && SURE_PURCHASE_BASES.has(basis) ? [{ twin: row, basis }] : []
    })
  if (candidates.length === 0) return null

  // A booked half of the item's own mail is the pair's (sameMailTwin): added to its booking, never removed as a copy.
  const arrivals = await readArrivalIds(supabase, companyId, [item.id, ...candidates.map((c) => c.twin.id)])
  const own = new Set(arrivals.get(item.id) ?? [])
  const twins = candidates.filter(
    (c) => !(arrivals.get(c.twin.id) ?? []).some((arrival) => own.has(arrival)) || sameMailTwin(item, c.twin, c.basis),
  )
  // The strongest proof, then the oldest booking.
  const rank = { number: 0, subject: 1, time: 2, date: 3 } as const
  twins.sort((a, b) => rank[a.basis] - rank[b.basis])
  return twins[0] ?? null
}

/**
 * Take `inboxItemId` out of the Inkorg when it is a copy of a purchase booked
 * already. Null when it is none, is not open, could not be read, or the
 * removal was refused. Never throws.
 */
export async function removeCopyOfBookedPurchase(
  supabase: SupabaseClient,
  companyId: string,
  inboxItemId: string,
  log: Pick<Logger, 'warn'> = defaultLog,
): Promise<CopyRemoved | null> {
  try {
    const { data, error } = await supabase.from('invoice_inbox_items').select(ITEM_COLUMNS).eq('id', inboxItemId).eq('company_id', companyId).maybeSingle()
    if (error) throw new Error(error.message)
    if (!data) return null
    const item = withDocumentHold(data as unknown as ItemRow & DocumentHoldRow) as ItemRow
    if (item.routed_to_arkiv_at || itemStage(item) !== 'needs_action' || !item.user_id) return null

    const found = await bookedTwinOf(supabase, companyId, item)
    if (!found) return null

    const ctx = { supabase, companyId, userId: item.user_id, log: defaultLog }
    const because = { id: 'copy_of_booked' as const, result: 'pass' as const, detail: found.basis }
    const outcome = await runWithActor({ type: 'system', label: INBOX_COPY_ACTOR_LABEL }, () => deleteInboxItem(ctx, inboxItemId, { because }))
    if (!outcome.ok) {
      log.warn('inbox copy not removed', { inboxItemId, code: outcome.code })
      return null
    }
    defaultLog.info('inbox copy removed', { inboxItemId, copyOf: found.twin.id, basis: found.basis })
    return { copyOf: found.twin.id, basis: found.basis }
  } catch (err) {
    log.warn('inbox copy check failed', { inboxItemId, reason: err instanceof Error ? err.message : String(err) })
    return null
  }
}
