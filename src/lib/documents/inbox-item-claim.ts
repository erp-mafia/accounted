/**
 * The one compare-and-set every door uses to settle an inbox item (Underlag)
 * on a verifikat (accounted#14).
 *
 * created_journal_entry_id is the item's "booked" mark. A booking door reads
 * it, posts a verifikat and then writes it. Read-then-write alone lets two
 * concurrent calls for the same item (a double click, a retry, an agent and a
 * person at once) both pass the read and both post a verifikat. No constraint
 * catches that: the race is two UPDATEs of the same row, and several items
 * may legitimately back one verifikat (migration 20260911120500 dropped the
 * UNIQUE for that reason). The guard is the predicate on the write itself:
 * the stamp lands only while the pointer still holds the value the door read
 * (NULL, or a stale pointer at a reversed verifikat the door may replace) and
 * no supplier invoice has claimed the item, so exactly one caller wins.
 *
 * The engine assigns the voucher number when it posts, so the claim can only
 * run after the verifikat exists. A door that loses takes its own verifikat
 * back out of the books through the storno service, the compensation the
 * bank row has (reverseOrphanedJournalEntry); it never edits or
 * deletes it. A write that answers no row is not a loss by itself: the row
 * policy hides the item from a session whose active company was switched in
 * another tab, and the write then matches nothing though nobody holds the
 * item. Who holds it is read before anything is reversed. The document link and any other follow-up must run after a won
 * claim, never before, or a loser would move the underlag onto its reversed
 * verifikat.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { reverseOrphanedJournalEntry } from '@/lib/bookkeeping/cancel-orphaned-entry'
import { INBOX_ITEM_DOCUMENT_HOLD, SPENT_ENTRY_STATUSES, withDocumentHold, type DocumentHoldRow } from '@/lib/documents/inbox-item-state'
import { createLogger } from '@/lib/logger'
import { removeCopiesOfBooked } from '@/lib/operations/inbox-copy'
import type { BusinessEventDraft } from '@/lib/posting/types'
import { readInSlices } from '@/lib/supabase/read-in-slices'

const log = createLogger('documents/inbox-item-claim')

/** Gap note used only when the storno itself fails after its number was allocated. */
const LOSER_GAP_EXPLANATION =
  'Verifikation för ett underlag som redan var bokfört; den kunde inte återföras automatiskt. Stäm av den för hand.'

export type InboxItemClaim =
  | { status: 'claimed' }
  /** Another verifikat or a supplier invoice holds the item: read from the item, never inferred. */
  | { status: 'taken' }
  /** The write errored and the item is free: the claim did not land. */
  | { status: 'failed'; error: { message: string; code?: string } }
  /**
   * The claim is not known to have landed and nobody is known to hold the
   * item: the write answered no row and the item is free (the session may no
   * longer write in this company), or the item could not be read.
   */
  | { status: 'unsettled'; error: { message: string; code?: string } }

/**
 * A claim made by a door that has posted its verifikat. `entryStands` says
 * what became of that verifikat: true while it is posted (its storno did not
 * go through, or none was made), false once it is reversed. An answer may say
 * "reversed" only when it is false.
 */
export type InboxItemBookingClaim =
  | { status: 'claimed' }
  | (Exclude<InboxItemClaim, { status: 'claimed' }> & { entryStands: boolean })

export interface ClaimOptions {
  /**
   * The pointer value the door read and may replace: NULL (the default), or
   * a stale pointer at a reversed verifikat. The write lands only while the
   * row still holds exactly this value.
   */
  expected?: string | null
  /** Columns that belong to the same terminal write (the bank row book-direct settled). */
  also?: { matched_transaction_id?: string | null }
  /**
   * Stamp even when a supplier invoice holds the item. Only for a door that
   * posts nothing itself (the v1 stamp of an existing verifikat), which has
   * always allowed it; a booking door never sets this.
   */
  ignoreSupplierInvoice?: boolean
  /**
   * The posting port's event for the storno a lost claim makes (step 2e),
   * from a door that posted its verifikat through the port: the storno then
   * goes through the port too (reverseOrphanedJournalEntry). Read only while
   * POSTING_EVENTS is on.
   */
  stornoEvent?: () => BusinessEventDraft
}

/**
 * Stamp `journalEntryId` on the item when, and only when, its pointer still
 * holds `expected` and no supplier invoice has claimed it.
 */
export async function claimInboxItemForEntry(
  supabase: SupabaseClient,
  companyId: string,
  inboxItemId: string,
  journalEntryId: string,
  options: ClaimOptions = {},
): Promise<InboxItemClaim> {
  const expected = options.expected ?? null
  const base = supabase
    .from('invoice_inbox_items')
    // A literal payload (no spread) so the column guard checks both columns; an
    // absent matched_transaction_id is undefined and drops out of the JSON body.
    .update({ created_journal_entry_id: journalEntryId, matched_transaction_id: options.also?.matched_transaction_id })
    .eq('id', inboxItemId)
    .eq('company_id', companyId)
  const guarded = expected === null
    ? base.is('created_journal_entry_id', null)
    : base.eq('created_journal_entry_id', expected)
  const { data, error } = await (
    options.ignoreSupplierInvoice ? guarded : guarded.is('created_supplier_invoice_id', null)
  ).select('id')
  if (!error && data && data.length > 0) return won(supabase, companyId, inboxItemId)

  const holder = await readInboxItemHolder(supabase, companyId, inboxItemId, journalEntryId, options)
  switch (holder.holder) {
    case 'this_entry':
      return won(supabase, companyId, inboxItemId)
    case 'another':
      return { status: 'taken' }
    case 'nobody':
      return error
        ? { status: 'failed', error }
        : { status: 'unsettled', error: { message: 'The inbox item is free, but the write to it matched no row' } }
    case 'unknown':
      return { status: 'unsettled', error: error ?? holder.error }
  }
}

/**
 * A won claim. The item is booked now, so an open copy of it, read before it
 * was booked, leaves the Inkorg too (lib/operations/inbox-copy.ts). Never throws.
 */
async function won(supabase: SupabaseClient, companyId: string, inboxItemId: string): Promise<InboxItemClaim> {
  await removeCopiesOfBooked(supabase, companyId, inboxItemId)
  return { status: 'claimed' }
}

type InboxItemHolder =
  | { holder: 'this_entry' | 'another' | 'nobody' }
  | { holder: 'unknown'; error: { message: string; code?: string } }

/**
 * Who holds the item now, asked after a claim write that answered no row or
 * an error. Members read the items of all their companies, so a session whose
 * active company was switched still gets an answer here.
 */
async function readInboxItemHolder(
  supabase: SupabaseClient,
  companyId: string,
  inboxItemId: string,
  journalEntryId: string,
  options: ClaimOptions,
): Promise<InboxItemHolder> {
  try {
    const { data, error } = await supabase
      .from('invoice_inbox_items')
      .select('created_journal_entry_id, created_supplier_invoice_id, matched_transaction_id')
      .eq('id', inboxItemId)
      .eq('company_id', companyId)
      .maybeSingle()
    if (error) return { holder: 'unknown', error }
    if (!data) return { holder: 'unknown', error: { message: 'The inbox item could not be read after the write to it' } }
    const item = data as {
      created_journal_entry_id?: string | null
      created_supplier_invoice_id?: string | null
      matched_transaction_id?: string | null
    }
    const pointer = item.created_journal_entry_id ?? null
    if (pointer === journalEntryId) {
      // Won only when the whole write is there, the bank row it carried too.
      const bankRow = options.also?.matched_transaction_id
      return bankRow && item.matched_transaction_id !== bankRow
        ? { holder: 'unknown', error: { message: 'The inbox item names this verifikat but not the bank row settled with it' } }
        : { holder: 'this_entry' }
    }
    if (pointer !== (options.expected ?? null) || (item.created_supplier_invoice_id && !options.ignoreSupplierInvoice)) {
      return { holder: 'another' }
    }
    return { holder: 'nobody' }
  } catch (err) {
    return { holder: 'unknown', error: { message: err instanceof Error ? err.message : String(err) } }
  }
}

/**
 * Undo a claim that may have landed, keyed on this verifikat's own id so a
 * winner's stamp is never touched, restoring the value the door replaced.
 * Used after an errored claim write: the UPDATE can commit before the
 * connection drops, and an item left pointing at a verifikat that is about to
 * be reversed would read as booked for good. Never throws; a failure is
 * logged with what an operator needs.
 */
export async function releaseInboxItemClaim(
  supabase: SupabaseClient,
  companyId: string,
  inboxItemId: string,
  journalEntryId: string,
  restoreTo: string | null = null,
): Promise<void> {
  try {
    const { error } = await supabase
      .from('invoice_inbox_items')
      .update({ created_journal_entry_id: restoreTo })
      .eq('id', inboxItemId)
      .eq('company_id', companyId)
      .eq('created_journal_entry_id', journalEntryId)
    if (error) {
      log.error('failed to release inbox item claim (item may point at a reversed verifikat)', error, {
        companyId,
        inboxItemId,
        journalEntryId,
      })
    }
  } catch (err) {
    log.error('unexpected failure releasing inbox item claim', err as Error, {
      companyId,
      inboxItemId,
      journalEntryId,
    })
  }
}

/**
 * For a door that has just posted `journalEntryId` for the item: claim it,
 * and when another booking holds the item, or the write failed with the item
 * free, reverse that verifikat (storno) so the books hold one booking of the
 * underlag. An 'unsettled' claim reverses nothing: the verifikat may be the
 * only booking of the underlag, and a posted verifikat is never reversed on a
 * guess. The caller reads `entryStands` before it says what is in the books:
 * a storno can fail too.
 */
export async function claimInboxItemOrReverseEntry(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  inboxItemId: string,
  journalEntryId: string,
  options: ClaimOptions = {},
): Promise<InboxItemBookingClaim> {
  const claim = await claimInboxItemForEntry(supabase, companyId, inboxItemId, journalEntryId, options)
  if (claim.status === 'claimed') return claim
  if (claim.status === 'unsettled') {
    log.error('inbox item not claimed and not known to be held; the verifikat posted for it stands', new Error(claim.error.message), {
      companyId,
      inboxItemId,
      journalEntryId,
    })
    return { ...claim, entryStands: true }
  }
  if (claim.status === 'failed') {
    await releaseInboxItemClaim(supabase, companyId, inboxItemId, journalEntryId, options.expected ?? null)
  }
  log.warn('inbox item claim lost; reversing the verifikat posted for it', {
    companyId,
    inboxItemId,
    journalEntryId,
    outcome: claim.status,
  })
  const storno = options.stornoEvent
    ? await reverseOrphanedJournalEntry(supabase, companyId, userId, journalEntryId, LOSER_GAP_EXPLANATION, options.stornoEvent)
    : await reverseOrphanedJournalEntry(supabase, companyId, userId, journalEntryId, LOSER_GAP_EXPLANATION)
  return { ...claim, entryStands: storno === 'stands' }
}

export type InboxItemBookingState =
  | { state: 'missing' }
  /** Bookable. `replaces` is a stale pointer at a reversed verifikat, or null. */
  | {
      state: 'open'
      replaces: string | null
      /** The item's extracted underlag, for a door's own checks (readInboxItemBookingState only). */
      extracted_data?: unknown
      /** The item's own document: the underlag a door that books the item links (readInboxItemBookingState only). */
      document_id?: string
    }
  | { state: 'booked'; journal_entry_id: string | null; supplier_invoice_id: string | null }
  | { state: 'error'; error: { message: string } }

/**
 * Whether the item may be booked, read before posting. Booked means a
 * supplier invoice holds it, or a verifikat that still books it (anything but
 * reversed or cancelled) does: its pointer's, or the one its document sits on,
 * stamp or not (lib/documents/inbox-item-state.ts). A pointer at a reversed verifikat is
 * stale: the door may replace exactly that value, as a bank row whose pointer
 * names a reversed verifikat may be booked again.
 */
export async function readInboxItemBookingState(
  supabase: SupabaseClient,
  companyId: string,
  inboxItemId: string,
): Promise<InboxItemBookingState> {
  const { data: item, error } = await supabase
    .from('invoice_inbox_items')
    .select(`created_journal_entry_id, created_supplier_invoice_id, document_id, extracted_data, ${INBOX_ITEM_DOCUMENT_HOLD}`)
    .eq('id', inboxItemId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) return { state: 'error', error }
  if (!item) return { state: 'missing' }
  const booking = await bookingStateOfItem(supabase, companyId, withDocumentHold(item as unknown as InboxItemBookingRow))
  if (booking.state !== 'open') return booking
  const { extracted_data: extracted, document_id: documentId } = item as { extracted_data?: unknown; document_id?: string | null }
  return {
    ...booking,
    ...(extracted != null ? { extracted_data: extracted } : {}),
    ...(documentId ? { document_id: documentId } : {}),
  }
}

export interface InboxItemBookingRow extends DocumentHoldRow {
  created_journal_entry_id: string | null
  created_supplier_invoice_id: string | null
}

type HeldInboxItem = Omit<InboxItemBookingRow, 'document_hold'> & { document_journal_entry_id: string | null }

/**
 * The one reading of what holds an item: `pointerStatus` is the status of the
 * verifikat created_journal_entry_id names, null when there is none to read.
 */
function bookingVerdict(
  item: HeldInboxItem,
  pointerStatus: string | null,
): Extract<InboxItemBookingState, { state: 'open' | 'booked' }> {
  const pointer = item.created_journal_entry_id ?? null
  const supplierInvoiceId = item.created_supplier_invoice_id ?? null
  if (supplierInvoiceId) {
    return { state: 'booked', journal_entry_id: pointer, supplier_invoice_id: supplierInvoiceId }
  }
  if (pointer && !(pointerStatus && SPENT_ENTRY_STATUSES.has(pointerStatus))) {
    return { state: 'booked', journal_entry_id: pointer, supplier_invoice_id: null }
  }
  const heldBy = item.document_journal_entry_id
  return heldBy
    ? { state: 'booked', journal_entry_id: heldBy, supplier_invoice_id: null }
    : { state: 'open', replaces: pointer }
}

/** readInboxItemBookingState for a door that read the row itself, INBOX_ITEM_DOCUMENT_HOLD included. */
export async function bookingStateOfItem(
  supabase: SupabaseClient,
  companyId: string,
  item: HeldInboxItem,
): Promise<InboxItemBookingState> {
  const pointer = item.created_journal_entry_id ?? null
  if (!pointer || item.created_supplier_invoice_id) return bookingVerdict(item, null)

  const { data: entry, error: entryError } = await supabase
    .from('journal_entries')
    .select('status')
    .eq('id', pointer)
    .eq('company_id', companyId)
    .maybeSingle()
  if (entryError) return { state: 'error', error: entryError }
  return bookingVerdict(item, (entry?.status as string | undefined) ?? null)
}

/**
 * Of these items, the ones readInboxItemBookingState answers 'booked', read in
 * slices for a list of items at once. A missing item is not among them. Throws
 * on a failed read, so an unread item is never taken for a booked one.
 */
export async function readBookedInboxItemIds(
  supabase: SupabaseClient,
  companyId: string,
  inboxItemIds: readonly string[],
): Promise<Set<string>> {
  const items = await readInSlices<InboxItemBookingRow & { id: string }>([...new Set(inboxItemIds)], (slice) =>
    supabase
      .from('invoice_inbox_items')
      .select(`id, created_journal_entry_id, created_supplier_invoice_id, ${INBOX_ITEM_DOCUMENT_HOLD}`)
      .eq('company_id', companyId)
      .in('id', slice),
  )
  if (items.error) throw new Error(`invoice_inbox_items read failed: ${items.error.message}`)

  const pointers = [...new Set(items.data.flatMap((item) => (item.created_journal_entry_id ? [item.created_journal_entry_id] : [])))]
  const entries = await readInSlices<{ id: string; status: string | null }>(pointers, (slice) =>
    supabase.from('journal_entries').select('id, status').eq('company_id', companyId).in('id', slice),
  )
  if (entries.error) throw new Error(`journal_entries read failed: ${entries.error.message}`)
  const statusOf = new Map(entries.data.map((entry) => [entry.id, entry.status]))

  return new Set(
    items.data
      .filter((item) => {
        const pointer = item.created_journal_entry_id
        return bookingVerdict(withDocumentHold(item), pointer ? (statusOf.get(pointer) ?? null) : null).state === 'booked'
      })
      .map((item) => item.id),
  )
}
