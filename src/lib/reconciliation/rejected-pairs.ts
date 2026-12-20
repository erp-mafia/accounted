import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { dbError } from '@/lib/errors/db-error'
import { voucherKey } from '@/lib/documents/voucher-ref-resolver'

/** Per bank row, what a person has turned down for it: verifikat, or supplier invoices (per verifikat in readRejectedInvoicesOfVouchers). */
export type RejectedPairs = ReadonlyMap<string, ReadonlySet<string>>

interface RejectionRow {
  transaction_id: string
  supplier_invoice_id: string | null
  previous_state: { potential_journal_entry_id?: string | null } | null
}

/**
 * What a person has turned down for these bank rows. Turning a proposal down
 * clears it from the row and leaves a 'suggestion_cleared' row in the
 * behandlingshistorik that names what it proposed: the verifikat
 * (rejectJournalEntrySuggestions, suggestions.ts) or the supplier invoice
 * (dismissSupplierInvoiceSuggestion, lib/invoices). Nothing else writes that
 * action, and each of the two readers of the log below takes its own kind.
 *
 * Only rows that carry the company count. The log takes a row without one from
 * any signed-in user, about any company's bank row, so one says nothing about
 * what a person here turned down. Rejections from before 2026-12-18 carry none:
 * such a proposal comes once more. Reads every page and throws on a failed
 * read: a pair missed here would be proposed again.
 */
async function readRejected(
  supabase: SupabaseClient,
  companyId: string,
  transactionIds: readonly string[],
  turnedDown: (row: RejectionRow) => string | null | undefined,
): Promise<RejectedPairs> {
  const { data, error } = await readInSlices<RejectionRow>(transactionIds, async (slice) => ({
    data: await fetchAllRows<RejectionRow>(({ from, to }) =>
      supabase
        .from('payment_match_log')
        .select('transaction_id, supplier_invoice_id, previous_state')
        .eq('company_id', companyId)
        .eq('action', 'suggestion_cleared')
        .in('transaction_id', slice)
        .order('id', { ascending: true })
        .range(from, to),
    ),
    error: null,
  }))
  if (error) throw dbError(error, null)
  const rejected = new Map<string, Set<string>>()
  for (const row of data) {
    const id = turnedDown(row)
    if (!id) continue
    const ids = rejected.get(row.transaction_id) ?? new Set<string>()
    rejected.set(row.transaction_id, ids.add(id))
  }
  return rejected
}

/** The verifikat a person has turned down for each bank row. */
export async function readRejectedPairs(
  supabase: SupabaseClient,
  companyId: string,
  transactionIds: readonly string[],
): Promise<RejectedPairs> {
  return readRejected(supabase, companyId, transactionIds, (row) => row.previous_state?.potential_journal_entry_id)
}

/** The supplier invoices a person has turned down for each bank row. */
export async function readRejectedSupplierInvoices(
  supabase: SupabaseClient,
  companyId: string,
  transactionIds: readonly string[],
): Promise<RejectedPairs> {
  return readRejected(supabase, companyId, transactionIds, (row) => row.supplier_invoice_id)
}

/**
 * Per bank row, the verifikat that paid a supplier invoice a person has turned
 * down for that row: linking the two would pair the row with the invoice after
 * all. The bank matcher (runReconciliation) and the invoice door
 * (autoReconcileTransactionForLinkedVoucher) leave these out. A person can
 * still link them by hand. Which verifikat paid an invoice is what its payment
 * rows say: marking it paid and linking it to a verifikat write one, and a
 * rättelse moves it. When a year is imported again by SIE the row stays on the
 * reversed copy, so the live copy of that verifikat counts as well
 * (readLiveCopies). Throws on a failed read, as above: nothing is linked on an
 * unknown answer.
 */
export async function readVouchersOfRejectedInvoices(
  supabase: SupabaseClient,
  companyId: string,
  transactionIds: readonly string[],
): Promise<RejectedPairs> {
  const invoicesByRow = await readRejectedSupplierInvoices(supabase, companyId, transactionIds)
  if (invoicesByRow.size === 0) return invoicesByRow
  const invoiceIds = [...new Set([...invoicesByRow.values()].flatMap((ids) => [...ids]))]
  const { data, error } = await readInSlices<{ supplier_invoice_id: string; journal_entry_id: string }>(
    invoiceIds,
    async (slice) => ({
      data: await fetchAllRows<{ supplier_invoice_id: string; journal_entry_id: string }>(({ from, to }) =>
        supabase
          .from('supplier_invoice_payments')
          .select('supplier_invoice_id, journal_entry_id')
          .eq('company_id', companyId)
          .in('supplier_invoice_id', slice)
          .not('journal_entry_id', 'is', null)
          .order('id', { ascending: true })
          .range(from, to),
      ),
      error: null,
    }),
  )
  if (error) throw dbError(error, null)
  const liveCopies = await readLiveCopies(supabase, companyId, [...new Set(data.map((row) => row.journal_entry_id))])
  const vouchers = new Map<string, Set<string>>()
  for (const [transactionId, invoices] of invoicesByRow) {
    const paidBy = data
      .filter((row) => invoices.has(row.supplier_invoice_id))
      .flatMap((row) => [row.journal_entry_id, ...(liveCopies.get(row.journal_entry_id) ?? [])])
    if (paidBy.length > 0) vouchers.set(transactionId, new Set(paidBy))
  }
  return vouchers
}

/** Every row of a read by id list, all pages of every slice. Throws on a failed read. */
async function readEvery<Row>(
  ids: readonly string[],
  page: (slice: string[], from: number, to: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>,
): Promise<Row[]> {
  const { data, error } = await readInSlices<Row>(ids, async (slice) => ({
    data: await fetchAllRows<Row>(({ from, to }) => page(slice, from, to) as PromiseLike<{ data: Row[] | null; error: { message: string } | null }>),
    error: null,
  }))
  if (error) throw dbError(error, null)
  return data
}

interface SourceVoucherRow {
  id: string
  fiscal_period_id: string
  source_voucher_series: string | null
  source_voucher_number: number | null
}

/**
 * Per reversed verifikat that an SIE import brought in, the posted one a later
 * import of the same year brought in for it: the same source voucher
 * (voucherKey; only an import writes the source series and number). The date
 * and the lines are not compared: a new file that books the voucher otherwise
 * still says it is that voucher.
 */
async function readLiveCopies(
  supabase: SupabaseClient,
  companyId: string,
  entryIds: readonly string[],
): Promise<ReadonlyMap<string, readonly string[]>> {
  const entriesOf = (status: 'reversed' | 'posted') =>
    supabase
      .from('journal_entries')
      .select('id, fiscal_period_id, source_voucher_series, source_voucher_number')
      .eq('company_id', companyId)
      .eq('status', status)
  const keyOf = (row: SourceVoucherRow) =>
    row.source_voucher_number === null ? null : voucherKey(row.fiscal_period_id, row.source_voucher_series ?? '', row.source_voucher_number)
  const reversed = (
    await readEvery<SourceVoucherRow>(entryIds, (slice, from, to) =>
      entriesOf('reversed').in('id', slice).order('id', { ascending: true }).range(from, to),
    )
  ).filter((row) => keyOf(row) !== null)
  const numbers = [...new Set(reversed.map((row) => String(row.source_voucher_number)))]
  const posted = await readEvery<SourceVoucherRow>(numbers, (slice, from, to) =>
    entriesOf('posted').in('source_voucher_number', slice.map(Number)).order('id', { ascending: true }).range(from, to),
  )
  return new Map(reversed.map((row) => [row.id, posted.filter((copy) => keyOf(copy) === keyOf(row)).map((copy) => copy.id)]))
}

/**
 * Per verifikat, the supplier invoices a person has turned down for a bank row
 * it books: the row's money did not pay them, so neither did the verifikat.
 * The unattended link of an open invoice to a verifikat already in the ledger
 * (reconcileSupplierInvoiceVouchers, and the settle phase of a provider
 * migration) leaves these out. A person can still make the link by hand. A row holds a verifikat through its own pointer or through
 * a voucher link. Throws on a failed read, as above.
 */
export async function readRejectedInvoicesOfVouchers(
  supabase: SupabaseClient,
  companyId: string,
  journalEntryIds: readonly string[],
): Promise<RejectedPairs> {
  const [pointers, links] = await Promise.all([
    readEvery<{ id: string; journal_entry_id: string }>(journalEntryIds, (slice, from, to) =>
      supabase
        .from('transactions')
        .select('id, journal_entry_id')
        .eq('company_id', companyId)
        .in('journal_entry_id', slice)
        .order('id', { ascending: true })
        .range(from, to),
    ),
    readEvery<{ transaction_id: string; journal_entry_id: string }>(journalEntryIds, (slice, from, to) =>
      supabase
        .from('transaction_voucher_links')
        .select('id, transaction_id, journal_entry_id')
        .eq('company_id', companyId)
        .in('journal_entry_id', slice)
        .order('id', { ascending: true })
        .range(from, to),
    ),
  ])
  const held = [
    ...pointers.map((row) => ({ rowId: row.id, entryId: row.journal_entry_id })),
    ...links.map((link) => ({ rowId: link.transaction_id, entryId: link.journal_entry_id })),
  ]
  const invoicesByRow = await readRejectedSupplierInvoices(supabase, companyId, [...new Set(held.map((pair) => pair.rowId))])
  const invoicesByVoucher = new Map<string, Set<string>>()
  for (const { rowId, entryId } of held) {
    const invoices = invoicesByRow.get(rowId)
    if (invoices) invoicesByVoucher.set(entryId, new Set([...(invoicesByVoucher.get(entryId) ?? []), ...invoices]))
  }
  return invoicesByVoucher
}

/** The pairs of both, as one answer. */
export function mergeRejectedPairs(a: RejectedPairs, b: RejectedPairs): RejectedPairs {
  if (a.size === 0) return b
  if (b.size === 0) return a
  const merged = new Map(a)
  for (const [transactionId, ids] of b) merged.set(transactionId, new Set([...(merged.get(transactionId) ?? []), ...ids]))
  return merged
}
