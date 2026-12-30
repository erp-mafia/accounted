/**
 * The posted verifikat an open receipt or invoice looks booked on already
 * (lib/inkorg/purchase-on-entry.ts holds the rule): the read behind "Ser redan
 * bokförd ut", for one opened item.
 *
 * The verifikat are searched from journal_entries, inside a span of days
 * around the document, by the document's number in the verifikat's text or on
 * a line (typed in groups too, as the comparison reads it), and by a credit
 * line of its total. The lines are joined under an alias and filtered, never
 * read through a journal_entries!inner embed, so the database probes the lines
 * of the company's own verifikat in those days and no others
 * (lib/bookkeeping/entry-lines.ts says why).
 *
 * A supplier invoice's own verifikat that released its underlag with a credit
 * no longer books the purchase, as for the same file (lib/inkorg/same-file.ts).
 *
 * Read only. Every query filters by company_id beside RLS. Throws on a failed
 * read.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchLinesByEntryIds } from '@/lib/bookkeeping/entry-lines'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { addDaysIso } from '@/lib/dates/iso'
import type { PurchaseSource } from '@/lib/documents/same-purchase-reading'
import {
  findPurchaseOnEntry,
  NUMBER_DAYS,
  purchaseToFind,
  searchableNumber,
  SELLER_AMOUNT_DAYS,
  type EntryToCompare,
  type PurchaseOnEntry,
  type PurchaseToFind,
} from '@/lib/inkorg/purchase-on-entry'
import type { ReleasedEntries } from '@/lib/inkorg/same-file'
import { referencePattern } from '@/lib/invariants/reference-number'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readLockedJournalEntryIds } from '@/lib/transactions/inbox-underlag'
import { chunk } from '@/lib/utils'

/** Ids per `in` filter, so the list stays well inside a request URL. */
const IDS_PER_READ = 100

type EntryRow = Omit<EntryToCompare, 'lines' | 'underlag'>
type LineRow = EntryToCompare['lines'][number] & { id: string; journal_entry_id: string }

/** The company's posted verifikat that could book the purchase, found by its number or its total. */
async function readCandidates(supabase: SupabaseClient, companyId: string, purchase: PurchaseToFind): Promise<EntryRow[]> {
  const posted = (days: number) =>
    supabase
      .from('journal_entries')
      .select('id, voucher_series, voucher_number, entry_date, description, status, source_type')
      .eq('company_id', companyId)
      .eq('status', 'posted')
      .gte('entry_date', addDaysIso(purchase.date, -days))
      .lte('entry_date', addDaysIso(purchase.date, days))
      .order('id', { ascending: true })
  const postedWithLine = (days: number) =>
    supabase
      .from('journal_entries')
      .select('id, voucher_series, voucher_number, entry_date, description, status, source_type, line_match:journal_entry_lines()')
      .eq('company_id', companyId)
      .eq('status', 'posted')
      .gte('entry_date', addDaysIso(purchase.date, -days))
      .lte('entry_date', addDaysIso(purchase.date, days))
      .not('line_match', 'is', null)
      .order('id', { ascending: true })

  const reads: Array<Promise<EntryRow[]>> = []
  const number = searchableNumber(purchase)
  const pattern = number && referencePattern(number)
  if (pattern) {
    reads.push(
      fetchAllRows<EntryRow>(({ from, to }) => posted(NUMBER_DAYS).filter('description', 'imatch', pattern).range(from, to).returns<EntryRow[]>()),
      fetchAllRows<EntryRow>(({ from, to }) => postedWithLine(NUMBER_DAYS).filter('line_match.line_description', 'imatch', pattern).range(from, to).returns<EntryRow[]>()),
    )
  }
  if (purchase.kronor && purchase.seller) {
    reads.push(
      fetchAllRows<EntryRow>(({ from, to }) =>
        postedWithLine(SELLER_AMOUNT_DAYS).eq('line_match.credit_amount', purchase.total).range(from, to).returns<EntryRow[]>(),
      ),
    )
  }
  return [...new Map((await Promise.all(reads)).flat().map((entry) => [entry.id, entry])).values()]
}

interface ReadingColumns {
  number: string | null
  date: string | null
}
const READING_COLUMNS = 'number:extracted_data->invoice->>invoiceNumber, date:extracted_data->invoice->>invoiceDate'

/** What each verifikat's underlag was read as: the document's own reading, else its inbox item's. A struck link is no underlag. */
async function readUnderlag(supabase: SupabaseClient, companyId: string, entryIds: string[]): Promise<Map<string, ReadingColumns[]>> {
  const documents = (
    await Promise.all(
      chunk(entryIds, IDS_PER_READ).map((ids) =>
        fetchAllRows<ReadingColumns & { id: string; journal_entry_id: string }>(({ from, to }) =>
          supabase
            .from('document_attachments')
            .select(`id, journal_entry_id, ${READING_COLUMNS}`)
            .eq('company_id', companyId)
            .eq('is_current_version', true)
            .is('link_struck_at', null)
            .in('journal_entry_id', ids)
            .order('id', { ascending: true })
            .range(from, to),
        ),
      ),
    )
  ).flat()
  const unread = documents.filter((doc) => !doc.number && !doc.date).map((doc) => doc.id)
  const items = (
    await Promise.all(
      chunk(unread, IDS_PER_READ).map((ids) =>
        fetchAllRows<ReadingColumns & { id: string; document_id: string }>(({ from, to }) =>
          supabase
            .from('invoice_inbox_items')
            .select(`id, document_id, ${READING_COLUMNS}`)
            .eq('company_id', companyId)
            .in('document_id', ids)
            .order('id', { ascending: true })
            .range(from, to),
        ),
      ),
    )
  ).flat()
  const itemReading = new Map(items.map((item) => [item.document_id, item]))
  const out = new Map<string, ReadingColumns[]>()
  for (const doc of documents) {
    const { number, date } = doc.number || doc.date ? doc : (itemReading.get(doc.id) ?? doc)
    out.set(doc.journal_entry_id, [...(out.get(doc.journal_entry_id) ?? []), { number, date }])
  }
  return out
}

/** Another verifikat, a reversed or cancelled one, keeps the item's document: a link never moves, so it cannot be added to a second. */
async function documentIsHeld(supabase: SupabaseClient, companyId: string, documentId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('document_attachments')
    .select('journal_entry_id')
    .eq('company_id', companyId)
    .eq('id', documentId)
    .maybeSingle()
  if (error) throw new Error(`purchase on a verifikat: document read failed: ${error.message}`)
  return !!(data as { journal_entry_id: string | null } | null)?.journal_entry_id
}

/** The verifikat the item's purchase looks booked on, or null. The caller asks only for an item waiting for its first decision. */
export async function readPurchaseOnEntry(
  supabase: SupabaseClient,
  companyId: string,
  item: Pick<PurchaseSource, 'kind_hint' | 'extracted_data'> & { document_id: string | null },
  releasedEntries: ReleasedEntries,
): Promise<PurchaseOnEntry | null> {
  const purchase = purchaseToFind(item)
  if (!purchase || !item.document_id) return null
  const candidates = await readCandidates(supabase, companyId, purchase)
  if (candidates.length === 0) return null

  const ids = candidates.map((entry) => entry.id)
  const [lines, underlag, released] = await Promise.all([
    fetchLinesByEntryIds<LineRow>(supabase, ids, 'account_number, debit_amount, credit_amount, line_description'),
    readUnderlag(supabase, companyId, ids),
    Promise.all(chunk(ids, IDS_PER_READ).map((some) => releasedEntries(supabase, companyId, some))),
  ])
  const linesOf = new Map<string, LineRow[]>()
  for (const line of lines) linesOf.set(line.journal_entry_id, [...(linesOf.get(line.journal_entry_id) ?? []), line])

  const found = findPurchaseOnEntry(
    purchase,
    candidates
      .filter((entry) => !released.some((some) => some.has(entry.id)))
      .map((entry) => ({ ...entry, lines: linesOf.get(entry.id) ?? [], underlag: underlag.get(entry.id) ?? [] })),
  )
  if (!found) return null
  const { entry, ...rest } = found
  const [locked, held] = await Promise.all([
    readLockedJournalEntryIds(supabase, companyId, [entry.id]),
    documentIsHeld(supabase, companyId, item.document_id),
  ])
  return {
    journal_entry_id: entry.id,
    voucher: formatVoucher(entry),
    date: entry.entry_date,
    ...rest,
    attach: locked.has(entry.id) ? 'locked' : held ? 'held' : 'ok',
  }
}
