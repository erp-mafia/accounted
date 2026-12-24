/**
 * Bank rows that are open work and linked to nothing, dated on or before a
 * day (scripts/checks/one-definition/bank-row-linked-to-nothing.mjs): the
 * rows a company may set aside in one press because their books are kept
 * elsewhere. Two doors use it: the rows the previous system already booked
 * (lib/transactions/previous-system-rows.ts) and the rows from before the
 * books start here (lib/transactions/books-start-rows.ts).
 *
 * Open work is public.open_bank_rows: no live verifikat, not ignored, not
 * private. Of those only rows never triaged (is_business null) and linked to
 * nothing count: no pointer (a stale one goes to the one-row door, which logs
 * the unlink), no customer or supplier invoice, no pinned underlag or
 * receipt, no proposed match to a verifikat, and no voucher link or payment
 * row of any kind (LINK_TABLES). A booked, linked or triaged row is never
 * touched.
 *
 * Setting them aside is the ignore flag the one-row door sets
 * (lib/transactions/ignore.ts): no verifikat, nothing deleted, a locked
 * period does not block it, and each row comes back one by one under Alla,
 * Ignorerade. The write leaves one record of the press in the
 * behandlingshistorik (lib/transactions/bulk-ignore-record.ts).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { recordBulkIgnore, type BulkIgnoredRow, type BulkIgnorePress } from '@/lib/transactions/bulk-ignore-record'

/**
 * The tables that link a bank row to something besides its own columns. A
 * link that books the row already keeps it out of open_bank_rows; these
 * reads catch the rest (a supplementary voucher link, a payment row whose
 * verifikat is gone).
 */
const LINK_TABLES = ['transaction_voucher_links', 'invoice_payments', 'supplier_invoice_payments'] as const

export interface UnlinkedOpenRow {
  id: string
  date: string
  amount: number
  currency: string | null
  cash_account_id: string | null
  import_source: string | null
}

interface RowFilter {
  eq(column: string, value: unknown): RowFilter
  is(column: string, value: null): RowFilter
  lte(column: string, value: unknown): RowFilter
}

/**
 * The selection on a row's own columns, the same on the read and on the
 * write: a row categorized, linked or given a proposed match between the two
 * is not written.
 */
function onOrBeforeAndUnlinked<Q>(query: Q, companyId: string, through: string): Q {
  return (query as unknown as RowFilter)
    .eq('company_id', companyId)
    .is('is_business', null)
    .lte('date', through)
    .is('journal_entry_id', null)
    .is('invoice_id', null)
    .is('supplier_invoice_id', null)
    .is('document_id', null)
    .is('receipt_id', null)
    .is('potential_journal_entry_id', null) as unknown as Q
}

/** The ids among `ids` that any link table names. Throws on a failed read: the selection would be a guess. */
async function linkedIds(supabase: SupabaseClient, companyId: string, ids: string[]): Promise<Set<string>> {
  const linked = new Set<string>()
  for (let i = 0; i < ids.length; i += ID_READ_CHUNK) {
    const part = ids.slice(i, i + ID_READ_CHUNK)
    const answers = await Promise.all(
      LINK_TABLES.map((table) =>
        supabase.from(table).select('transaction_id').eq('company_id', companyId).in('transaction_id', part),
      ),
    )
    for (const { data, error } of answers) {
      if (error) throw dbError(error, null)
      for (const row of (data ?? []) as Array<{ transaction_id: string | null }>) {
        if (row.transaction_id) linked.add(row.transaction_id)
      }
    }
  }
  return linked
}

/**
 * The open rows dated on or before `through` that are linked to nothing,
 * oldest first; only one bank account's when `cashAccountId` is given. Read
 * only; throws on a failed read.
 */
export async function findUnlinkedOpenRows(
  supabase: SupabaseClient,
  companyId: string,
  through: string,
  options: { cashAccountId?: string } = {},
): Promise<UnlinkedOpenRow[]> {
  const open = await fetchAllRows<UnlinkedOpenRow>(({ from, to }) => {
    let query = onOrBeforeAndUnlinked(
      supabase.from('open_bank_rows').select('id, date, amount, currency, cash_account_id, import_source'),
      companyId,
      through,
    )
    if (options.cashAccountId) query = query.eq('cash_account_id', options.cashAccountId)
    return query
      .order('date', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to)
  })
  if (open.length === 0) return []
  const linked = await linkedIds(
    supabase,
    companyId,
    open.map((row) => row.id),
  )
  return open.filter((row) => !linked.has(row.id))
}

/**
 * Set the ignore flag on the rows among `ids` that still match the selection
 * on their own columns, dated on or before `through` and on the press's bank
 * account when it names one; answers the ids written. Throws on a database failure; rows written by an earlier chunk
 * stay written, and a retry skips them. What was written is recorded as one
 * press, also when a later chunk throws.
 */
export async function ignoreUnlinkedOpenRows(
  supabase: SupabaseClient,
  companyId: string,
  through: string,
  ids: readonly string[],
  press: BulkIgnorePress,
): Promise<string[]> {
  const written: BulkIgnoredRow[] = []
  try {
    for (let i = 0; i < ids.length; i += ID_READ_CHUNK) {
      const part = ids.slice(i, i + ID_READ_CHUNK)
      let write = onOrBeforeAndUnlinked(supabase.from('transactions').update({ is_ignored: true }), companyId, through)
        .in('id', part)
        .eq('is_ignored', false)
      // The account the record names: a row moved off it since the read is not written.
      if (press.cashAccountId) write = write.eq('cash_account_id', press.cashAccountId)
      const { data, error } = await write.select('id, date, amount, currency')
      if (error) throw dbError(error, null)
      written.push(...((data ?? []) as BulkIgnoredRow[]))
    }
  } finally {
    await recordBulkIgnore(companyId, press, true, written)
  }
  return written.map((row) => row.id)
}
