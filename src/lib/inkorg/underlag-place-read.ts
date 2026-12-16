import type { SupabaseClient } from '@supabase/supabase-js'
import { isArkivSectionEnabled } from '@/lib/arkiv/flag'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { createLogger } from '@/lib/logger'
import type { DuplicateItemState } from '@/lib/documents/inbox-item-state'
import type { SupabaseDataClient } from '@/lib/supabase/data-client'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { isInkorgV2Enabled } from './flag'
import { readEarlierItems, readPlaces, type ItemRow } from './unsaved-arrivals'
import {
  documentPlace,
  inboxPlace,
  placeOfEarlierCopy,
  voucherPlace,
  type PlaceLinks,
  type UnderlagPlace,
} from './underlag-place'

const log = createLogger('underlag-place')

/**
 * The reads behind ./underlag-place.ts: where an inbox item or a document is
 * now. Every query filters by company_id beside RLS. Throws on a failed read.
 */

/** The company's pages, from its rollouts. */
export function placeLinksFor(companyId: string): PlaceLinks {
  return { inkorgV2: isInkorgV2Enabled(companyId), arkivSection: isArkivSectionEnabled(companyId) }
}

/** Where the company's inbox item is now; null when it has no such item. */
export async function readItemPlace(
  supabase: SupabaseClient,
  companyId: string,
  itemId: string,
  links: PlaceLinks,
): Promise<UnderlagPlace | null> {
  const items = await readEarlierItems(supabase, companyId, [itemId])
  const item = items.get(itemId)
  if (!item) return null
  const earlier = (await readPlaces(supabase, companyId, [item])).get(itemId)?.earlier
  return earlier ? placeOfEarlierCopy(earlier, links) : null
}

/** A verifikat a document sits on that still names it: posted or reversed, with a number. */
const NAMING_ENTRY_STATUSES: ReadonlySet<string> = new Set(['posted', 'reversed'])

/**
 * Where each document is now: where its inbox item stands (the first one
 * filed for it), else the verifikat it sits on, else Dokument. A document
 * with an item reads through the item, so a booked receipt is named by its
 * verifikat and one Arkiv took is in Dokument, as the upload answer says.
 */
export async function readDocumentPlaces(
  supabase: SupabaseClient | SupabaseDataClient,
  companyId: string,
  docs: ReadonlyArray<{ id: string; journal_entry_id: string | null }>,
  links: PlaceLinks,
): Promise<Map<string, UnderlagPlace>> {
  const client = supabase as SupabaseClient
  const places = new Map<string, UnderlagPlace>()
  if (docs.length === 0) return places
  const ids = [...new Set(docs.map((doc) => doc.id))]

  const items = await readInSlices<ItemRow & { created_at: string }>(ids, (slice) =>
    client
      .from('invoice_inbox_items')
      // The columns readPlaces reads (unsaved-arrivals.ts readEarlierItems), and the filing order.
      .select('id, document_id, resend_email_id, status, matched_transaction_id, created_supplier_invoice_id, created_journal_entry_id, routed_to_arkiv_at, created_at')
      .eq('company_id', companyId)
      .in('document_id', slice)
      .order('created_at', { ascending: true }),
  )
  if (items.error) throw new Error(`document place read: item read failed: ${items.error.message}`)
  // One document, one item (crm#1413); where an older pair exists, the first one filed.
  const itemOf = new Map<string, ItemRow>()
  for (const item of items.data) if (item.document_id && !itemOf.has(item.document_id)) itemOf.set(item.document_id, item)

  const [itemPlaces, entries] = await Promise.all([
    readPlaces(client, companyId, [...itemOf.values()]),
    readNamingEntries(
      client,
      companyId,
      docs.filter((doc) => !itemOf.has(doc.id) && doc.journal_entry_id).map((doc) => doc.journal_entry_id as string),
    ),
  ])

  for (const doc of docs) {
    const item = itemOf.get(doc.id)
    const earlier = item ? itemPlaces.get(item.id)?.earlier : undefined
    if (earlier) {
      places.set(doc.id, placeOfEarlierCopy(earlier, links))
      continue
    }
    const entry = doc.journal_entry_id ? entries.get(doc.journal_entry_id) : undefined
    places.set(doc.id, entry ? voucherPlace(entry.id, entry.voucher) : documentPlace(doc.id, links))
  }
  return places
}

/** The verifikat among `ids` that name a document they hold, by id. */
async function readNamingEntries(
  supabase: SupabaseClient,
  companyId: string,
  ids: string[],
): Promise<Map<string, { id: string; voucher: string }>> {
  const named = new Map<string, { id: string; voucher: string }>()
  if (ids.length === 0) return named
  const read = await readInSlices<{ id: string; voucher_series: string | null; voucher_number: number | null; status: string | null }>(
    [...new Set(ids)],
    (slice) => supabase.from('journal_entries').select('id, voucher_series, voucher_number, status').eq('company_id', companyId).in('id', slice),
  )
  if (read.error) throw new Error(`document place read: entry read failed: ${read.error.message}`)
  for (const entry of read.data) {
    if (!NAMING_ENTRY_STATUSES.has(entry.status ?? '') || !(entry.voucher_number && entry.voucher_number > 0)) continue
    named.set(entry.id, { id: entry.id, voucher: formatVoucher(entry) })
  }
  return named
}

/** What the inbox's upload answered, as far as its place goes. */
export interface UploadAnswerFields {
  inbox_item_id: string
  duplicate?: boolean
  duplicate_of?: { state?: DuplicateItemState | string } | null
  already_on_verifikat?: boolean
}

/** Where an earlier item is by its state alone, when its place could not be read: no link but the inbox's. */
function placeByState(answer: UploadAnswerFields, links: PlaceLinks): UnderlagPlace {
  const state = answer.duplicate_of?.state
  if (answer.already_on_verifikat || state === 'booked') return { kind: 'booked', voucher: null, href: null }
  if (state === 'arkiv') return documentPlace(null, links)
  return inboxPlace(answer.inbox_item_id, links)
}

/**
 * Where the upload answer sends the person (`place` on the inbox's upload
 * answer): a new file is in the inbox, where it is read; a file the company
 * already had joined the earlier item, which is wherever it is now. Never
 * throws: a failed read of the earlier item answers by its state, so the
 * upload, which has already landed, never fails over the answer.
 */
export async function uploadAnswerPlace(
  supabase: SupabaseClient,
  companyId: string,
  answer: UploadAnswerFields,
  links: PlaceLinks = placeLinksFor(companyId),
): Promise<UnderlagPlace> {
  if (!answer.duplicate && !answer.already_on_verifikat) return inboxPlace(answer.inbox_item_id, links)
  try {
    return (await readItemPlace(supabase, companyId, answer.inbox_item_id, links)) ?? placeByState(answer, links)
  } catch (err) {
    log.warn('upload answer: the earlier item could not be placed, answered by its state', {
      item: answer.inbox_item_id,
      err: err instanceof Error ? err.message : String(err),
    })
    return placeByState(answer, links)
  }
}

/** The upload answer with its place, for the inbox's upload routes. */
export async function withUploadPlace<Answer extends UploadAnswerFields>(
  supabase: SupabaseClient,
  companyId: string,
  answer: Answer,
): Promise<Answer & { place: UnderlagPlace }> {
  return { ...answer, place: await uploadAnswerPlace(supabase, companyId, answer) }
}
