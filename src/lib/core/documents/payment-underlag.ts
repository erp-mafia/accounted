import type { SupabaseDataClient } from '@/lib/supabase/data-client'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { isEmptyFile } from '@/lib/core/documents/empty-file'
import { chunk } from '@/lib/utils'

/**
 * The underlag a supplier invoice's PAYMENT verifikat refers to (BFL 5 kap
 * 7 §, hänvisning till underlag): the payment of an invoice has no receipt of
 * its own, its underlag is the invoice.
 *
 * Two places hold an invoice's underlag. The invoice's own file
 * (supplier_invoices.document_id), and the registration verifikat, where the
 * invoice page's underlag list links every file it adds (and where a user
 * links one from the verifikat page). An invoice registered without its file
 * keeps document_id NULL, so a payment that only looked at document_id
 * warned "Underlag saknas" while the contract or invoice sat on the
 * registration verifikat it pays.
 *
 * One direction only: a document on a payment verifikat (often the bank's
 * receipt) is not the invoice, so it never backs the registration.
 *
 * The SQL mirror is the registration arm of verifikat_without_documents,
 * list_verifikat_missing_underlag and transactions_without_documents
 * (migration 20261209151347): every surface reaches the same verdict.
 */

/** A supplier invoice as a payment verifikat reaches it. */
export interface PaidSupplierInvoice {
  id: string
  /** The invoice's own document, only when anchored to a journal entry (else undefined). */
  anchoredDocumentId?: string
  registrationJournalEntryId: string | null
}

interface DocumentVersion {
  id: string
  original_id: string | null
  is_current_version: boolean
}

interface DocumentVersionRow extends DocumentVersion {
  journal_entry_id: string
  file_size_bytes: number | null
}

/**
 * One verifikat's documents, each as the version that counts today, in the
 * order their first version came: replacing a file never puts an attachment
 * before it. `versions` holds every version, oldest first.
 */
export function currentDocumentsInOrder<T extends DocumentVersion>(versions: readonly T[]): T[] {
  const documents = new Map<string, T | null>()
  for (const version of versions) {
    const root = version.original_id ?? version.id
    if (version.is_current_version) documents.set(root, version)
    else if (!documents.has(root)) documents.set(root, null)
  }
  return [...documents.values()].filter((version) => version !== null)
}

/**
 * The first current document on each verifikat, by upload time (then id):
 * what a hänvisning to that verifikat hands over. A superseded version is no
 * underlag, and neither is a struck link (lib/documents/strike-link.ts) or an
 * empty file (lib/core/documents/empty-file.ts). A document replaced by a new
 * version keeps its place (currentDocumentsInOrder). Only the company's own
 * documents. Throws the first read error.
 */
export async function firstDocumentOnEntries(
  supabase: SupabaseDataClient,
  companyId: string,
  entryIds: readonly string[],
): Promise<Map<string, string>> {
  const first = new Map<string, string>()
  const ids = [...new Set(entryIds)]
  if (ids.length === 0) return first
  const pages = await Promise.all(
    chunk(ids, ID_READ_CHUNK).map((slice) =>
      fetchAllRows<DocumentVersionRow>(({ from, to }) =>
        supabase
          .from('document_attachments')
          .select('id, original_id, journal_entry_id, is_current_version, file_size_bytes, created_at')
          .eq('company_id', companyId)
          .is('link_struck_at', null)
          .in('journal_entry_id', slice)
          .order('created_at', { ascending: true })
          .order('id', { ascending: true })
          .range(from, to),
      ),
    ),
  )
  const byEntry = new Map<string, DocumentVersionRow[]>()
  for (const doc of pages.flat()) byEntry.set(doc.journal_entry_id, [...(byEntry.get(doc.journal_entry_id) ?? []), doc])
  for (const [entryId, versions] of byEntry) {
    const current = currentDocumentsInOrder(versions).find((version) => !isEmptyFile(version))
    if (current) first.set(entryId, current.id)
  }
  return first
}

/**
 * Per invoice id, the document that backs its payment verifikat: the
 * invoice's own anchored document, else the first current document on its
 * registration verifikat. Invoices with neither are absent. Reads only for
 * the invoices that have no anchored document of their own.
 */
export async function paymentUnderlagDocuments(
  supabase: SupabaseDataClient,
  companyId: string,
  invoices: readonly PaidSupplierInvoice[],
): Promise<Map<string, string>> {
  const result = new Map<string, string>()
  const viaRegistration: PaidSupplierInvoice[] = []
  for (const invoice of invoices) {
    if (invoice.anchoredDocumentId) result.set(invoice.id, invoice.anchoredDocumentId)
    else if (invoice.registrationJournalEntryId) viaRegistration.push(invoice)
  }
  if (viaRegistration.length === 0) return result
  const first = await firstDocumentOnEntries(
    supabase,
    companyId,
    viaRegistration.map((invoice) => invoice.registrationJournalEntryId as string),
  )
  for (const invoice of viaRegistration) {
    const documentId = first.get(invoice.registrationJournalEntryId as string)
    if (documentId) result.set(invoice.id, documentId)
  }
  return result
}

/**
 * The document that shows a supplier invoice: its own file, else the first
 * current document on its registration verifikat, the one its payment refers
 * to. Null when it has neither. An invoice moved in from another system, or
 * registered without its file, keeps document_id NULL while its file sits on
 * the verifikat, so a reader of document_id alone says that it has none.
 * Throws the read error.
 */
export async function supplierInvoiceUnderlagDocument(
  supabase: SupabaseDataClient,
  companyId: string,
  invoice: { document_id: string | null; registration_journal_entry_id: string | null },
): Promise<string | null> {
  const registration = invoice.registration_journal_entry_id
  if (invoice.document_id || !registration) return invoice.document_id ?? null
  return (await firstDocumentOnEntries(supabase, companyId, [registration])).get(registration) ?? null
}

/** A supplier invoice as a payment read embeds it, with its own document's anchor. */
interface PaidInvoiceRow {
  id: string
  document_id: string | null
  registration_journal_entry_id: string | null
  document: { journal_entry_id: string | null } | { journal_entry_id: string | null }[] | null
}

const PAID_INVOICE_COLUMNS =
  'id, document_id, registration_journal_entry_id, document:document_attachments(journal_entry_id)'

/** The invoice's own document, only when it is anchored to a journal entry. */
function anchoredDocumentOf(invoice: PaidInvoiceRow): string | undefined {
  const document = Array.isArray(invoice.document) ? invoice.document[0] : invoice.document
  return invoice.document_id && document?.journal_entry_id ? invoice.document_id : undefined
}

function paidSupplierInvoiceOf(invoice: PaidInvoiceRow): PaidSupplierInvoice {
  return {
    id: invoice.id,
    anchoredDocumentId: anchoredDocumentOf(invoice),
    registrationJournalEntryId: invoice.registration_journal_entry_id,
  }
}

/**
 * Whether every one of these supplier invoices holds an underlag that its
 * payment can refer to (paymentUnderlagDocuments): asked before the payment
 * verifikat exists. Only the company's own invoices. Throws the read error.
 */
export async function supplierInvoicesHoldUnderlag(
  supabase: SupabaseDataClient,
  companyId: string,
  invoiceIds: readonly string[],
): Promise<boolean> {
  const { data, error } = await supabase
    .from('supplier_invoices')
    .select(PAID_INVOICE_COLUMNS)
    .eq('company_id', companyId)
    .in('id', [...invoiceIds])
  if (error) throw error
  const invoices = ((data ?? []) as unknown as PaidInvoiceRow[]).map(paidSupplierInvoiceOf)
  const backing = await paymentUnderlagDocuments(supabase, companyId, invoices)
  return invoiceIds.length > 0 && invoiceIds.every((id) => backing.has(id))
}

/**
 * Per verifikat, the documents that back it as the payment of the supplier
 * invoices it pays (paymentUnderlagDocuments): the invoices whose
 * payment_journal_entry_id is the verifikat, and those a
 * supplier_invoice_payments row ties to it (a part payment, or one bank row
 * paying several). A verifikat that pays no supplier invoice, or only
 * invoices with no underlag, is absent. Only the company's own rows. Throws
 * the first read error.
 */
export async function paymentUnderlagByEntry(
  supabase: SupabaseDataClient,
  companyId: string,
  entryIds: readonly string[],
): Promise<Map<string, Set<string>>> {
  const byEntry = new Map<string, Set<string>>()
  const slices = chunk([...new Set(entryIds)], ID_READ_CHUNK)
  if (slices.length === 0) return byEntry
  const [direct, partial] = await Promise.all([
    Promise.all(
      slices.map((slice) =>
        fetchAllRows<PaidInvoiceRow & { payment_journal_entry_id: string }>(({ from, to }) =>
          supabase
            .from('supplier_invoices')
            .select(`${PAID_INVOICE_COLUMNS}, payment_journal_entry_id`)
            .eq('company_id', companyId)
            .in('payment_journal_entry_id', slice)
            .order('id', { ascending: true })
            .range(from, to),
        ),
      ),
    ),
    Promise.all(
      slices.map((slice) =>
        fetchAllRows<{ journal_entry_id: string; supplier_invoice: PaidInvoiceRow | PaidInvoiceRow[] | null }>(
          ({ from, to }) =>
            supabase
              .from('supplier_invoice_payments')
              .select(`id, journal_entry_id, supplier_invoice:supplier_invoices(${PAID_INVOICE_COLUMNS})`)
              .eq('company_id', companyId)
              .in('journal_entry_id', slice)
              .order('id', { ascending: true })
              .range(from, to),
        ),
      ),
    ),
  ])

  const payments: { entryId: string; invoice: PaidInvoiceRow }[] = []
  for (const row of direct.flat()) payments.push({ entryId: row.payment_journal_entry_id, invoice: row })
  for (const row of partial.flat()) {
    const invoice = Array.isArray(row.supplier_invoice) ? row.supplier_invoice[0] : row.supplier_invoice
    if (invoice) payments.push({ entryId: row.journal_entry_id, invoice })
  }
  if (payments.length === 0) return byEntry

  const invoices = new Map<string, PaidSupplierInvoice>()
  for (const { invoice } of payments) {
    invoices.set(invoice.id, paidSupplierInvoiceOf(invoice))
  }
  const backing = await paymentUnderlagDocuments(supabase, companyId, [...invoices.values()])
  for (const { entryId, invoice } of payments) {
    const documentId = backing.get(invoice.id)
    if (!documentId) continue
    const documents = byEntry.get(entryId) ?? new Set<string>()
    documents.add(documentId)
    byEntry.set(entryId, documents)
  }
  return byEntry
}
