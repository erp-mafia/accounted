import type { SupabaseClient } from '@supabase/supabase-js'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { issuedInvoiceCopiesAmong } from '@/lib/documents/issued-invoice-copy'
import { searchUnlinkedDocumentIds } from '@/lib/documents/read/search'
import { NOT_STRUCTURED_MIME_FILTER } from '@/lib/documents/read/types'
import { dbError } from '@/lib/errors/db-error'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { documentsHeldByOpenExpenseReports } from '@/lib/documents/expense-report-hold'
import { isInboxItemTaken, type StageFields } from '@/lib/documents/inbox-item-state'

/**
 * The archived documents a person can put on a verifikat as they are: on no
 * verifikat yet, the current version, not made by Accounted itself, and the
 * underlag of nothing else that is booked in its own flow. What the "Arkiv"
 * tab of InboxDocumentPicker lists (GET /api/arkiv/documents?loose=true).
 *
 * A link is permanent (a document row holds one verifikat for good,
 * enforce_document_journal_entry_immutability), so a document that a bank
 * row, a supplier invoice, an utlägg, a spend expense, an employee's open
 * expense report, a signed stock count or a matched or booked inbox item holds
 * is left out: linked here, it would be missing from the verifikat its own
 * record books later. So is a document that a proposal waiting for approval
 * names: approving a customer loss posts its verifikat, and evidence linked
 * elsewhere meanwhile would be missing from it. So is the PDF of an invoice the company issued, sent
 * from Accounted or imported from the previous system
 * (lib/documents/issued-invoice-copy.ts): under kontantmetoden it waits on no
 * verifikat until the payment is booked (anchorCustomerInvoiceDocument). And
 * so is every file Accounted archived itself (upload_source 'system'). A
 * document still open in the Inkorg is listed: the link stamps its inbox item
 * (linkDocumentToVoucher), whichever tab it was picked in.
 *
 * Not fetchUnlinkedDocuments (lib/documents/unlinked-documents.ts): that one
 * counts what nothing at all refers to, and takes a failed lookup for no hold.
 */

/**
 * How many documents without a verifikat are read to find the loose ones:
 * the held ones are dropped after the read, so reading only as many as are
 * asked for would hide older loose documents behind them.
 */
const LOOSE_DOCUMENT_SCAN = 500

interface Candidate {
  id: string
  created_at: string
}

/**
 * The ids of the company's loose documents, newest first, at most `limit`:
 * found among the newest LOOSE_DOCUMENT_SCAN documents without a verifikat,
 * or with `q` among as many that match it by file name or by page text. A
 * failed read throws with its SQLSTATE (dbError): an unknown hold never reads
 * as loose.
 */
export async function readLooseDocumentIds(
  supabase: SupabaseClient,
  companyId: string,
  options: { q?: string; limit: number },
): Promise<string[]> {
  const { q, limit } = options
  const candidates = () =>
    supabase
      .from('document_attachments')
      .select('id, created_at')
      .eq('company_id', companyId)
      .is('journal_entry_id', null)
      .is('journal_entry_line_id', null)
      .eq('is_current_version', true)
      .in('admission_state', ['admitted', 'held'])
      .or(NOT_STRUCTURED_MIME_FILTER)
      .or('upload_source.is.null,upload_source.neq.system')
      .order('created_at', { ascending: false })
      .limit(LOOSE_DOCUMENT_SCAN)
  const reads = q
    ? await Promise.all([
        candidates().ilike('file_name', `%${q.replace(/[%_]/g, ' ')}%`),
        searchUnlinkedDocumentIds(supabase, companyId, q, LOOSE_DOCUMENT_SCAN).then((ids) =>
          readInSlices<Candidate>(ids, (slice) => candidates().in('id', slice)),
        ),
      ])
    : [await candidates()]
  const found = new Map<string, Candidate>()
  for (const read of reads) {
    if (read.error) throw dbError(read.error, 'loose documents: document read failed')
    for (const candidate of (read.data ?? []) as Candidate[]) found.set(candidate.id, candidate)
  }
  if (found.size === 0) return []

  const held = await documentsHeldElsewhere(supabase, companyId, [...found.keys()])
  return [...found.values()]
    .filter((d) => !held.has(d.id))
    .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0))
    .slice(0, limit)
    .map((d) => d.id)
}

interface HolderRow {
  document_id: string | null
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g

/**
 * Every id a proposal waiting for approval names. Read off the whole of its
 * params, not field by field: each operation names its documents its own way
 * (document_id, evidence_document_id, attachment_document_ids, links), and a
 * field forgotten here would offer a document the approval needs. A failed
 * read throws (fetchAllRows).
 */
async function idsNamedByWaitingProposals(supabase: SupabaseClient, companyId: string): Promise<Set<string>> {
  const proposals = await fetchAllRows<{ id: string; params: unknown }>((range) =>
    supabase
      .from('pending_operations')
      .select('id, params')
      .eq('company_id', companyId)
      .in('status', ['pending', 'committing'])
      .order('id', { ascending: true })
      .range(range.from, range.to),
  )
  return new Set(proposals.flatMap((proposal) => JSON.stringify(proposal.params ?? null).toLowerCase().match(UUID) ?? []))
}

/** Which of the documents another record holds as its own underlag. */
async function documentsHeldElsewhere(
  supabase: SupabaseClient,
  companyId: string,
  documentIds: readonly string[],
): Promise<Set<string>> {
  const [transactions, supplierInvoices, expenseClaims, spendItems, stockCounts, inboxItems, expenseReports, issuedCopies, proposed] = await Promise.all([
    readInSlices<HolderRow>(documentIds, (ids) =>
      supabase.from('transactions').select('document_id').eq('company_id', companyId).in('document_id', ids),
    ),
    readInSlices<HolderRow>(documentIds, (ids) =>
      supabase.from('supplier_invoices').select('document_id').eq('company_id', companyId).in('document_id', ids),
    ),
    readInSlices<HolderRow>(documentIds, (ids) =>
      supabase.from('expense_claims').select('document_id').eq('company_id', companyId).in('document_id', ids),
    ),
    readInSlices<{ document_ids: string[] }>(documentIds, (ids) =>
      supabase.from('spend_items').select('document_ids').eq('company_id', companyId).overlaps('document_ids', ids),
    ),
    readInSlices<{ signed_document_id: string }>(documentIds, (ids) =>
      supabase.from('inventory_counts').select('signed_document_id').eq('company_id', companyId).in('signed_document_id', ids),
    ),
    readInSlices<HolderRow & StageFields>(documentIds, (ids) =>
      supabase
        .from('invoice_inbox_items')
        .select('document_id, status, matched_transaction_id, created_supplier_invoice_id, created_journal_entry_id')
        .eq('company_id', companyId)
        .in('document_id', ids),
    ),
    readInSlices<string>(documentIds, async (ids) => ({
      data: [...(await documentsHeldByOpenExpenseReports(supabase, companyId, ids))],
      error: null,
    })),
    // On the service role: a member's own session sees only the deliveries they made themselves.
    issuedInvoiceCopiesAmong(createServiceClientNoCookies(), companyId, documentIds),
    idsNamedByWaitingProposals(supabase, companyId),
  ])
  for (const read of [transactions, supplierInvoices, expenseClaims, spendItems, stockCounts, inboxItems, expenseReports]) {
    if (read.error) throw dbError(read.error, 'loose documents: holder read failed')
  }
  const rows: HolderRow[] = [
    ...transactions.data,
    ...supplierInvoices.data,
    ...expenseClaims.data,
    ...inboxItems.data.filter((item) => isInboxItemTaken(item)),
  ]
  return new Set([
    ...rows.map((row) => row.document_id).filter((id): id is string => id !== null),
    ...spendItems.data.flatMap((item) => item.document_ids),
    ...stockCounts.data.map((count) => count.signed_document_id),
    ...expenseReports.data,
    ...issuedCopies,
    ...proposed,
  ])
}
