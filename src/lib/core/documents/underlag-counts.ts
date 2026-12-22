import { chunk } from '@/lib/utils'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import type { SupabaseDataClient } from '@/lib/supabase/data-client'
import { getInvoiceReferencesForJournalEntries } from '@/lib/core/bookkeeping/journal-entry-references'
import { paymentUnderlagDocuments, type PaidSupplierInvoice } from '@/lib/core/documents/payment-underlag'

/**
 * Ids per read: the supplier-invoice read puts the ids twice into one
 * PostgREST .or() filter in the URL, and 50 is the size every caller has
 * used since the counts route capped it there.
 */
export const UNDERLAG_COUNTS_CHUNK = 50

export interface UnderlagCounts {
  /** Distinct underlag documents per journal entry id; entries with none are absent. */
  counts: Record<string, number>
  /** Customer invoices referencing each journal entry id; entries with none are absent. */
  invoice_references: Record<string, number>
  /**
   * Booked körjournal trips linked to each journal entry id (the milersättning
   * verifikat they back); entries with none are absent.
   */
  mileage_references: Record<string, number>
  /** Entries marked "Inget underlag krävs", with the reason given; entries not marked are absent. */
  no_doc_required: Record<string, string | null>
  /**
   * The first of each entry's counted documents, in the order the verifikat
   * page lists them (its newest attached file, else a supplier invoice's
   * document): what the list's paperclip previews on hover.
   */
  first_document: Record<string, string>
}

/**
 * The underlag the verifikat list shows per entry, for any number of ids
 * (read in chunks of UNDERLAG_COUNTS_CHUNK). The ids must already be
 * validated UUIDs: they go into a PostgREST .or() filter.
 *
 * `counts` counts BOTH direct attachments (document_attachments.journal_entry_id,
 * a struck link left out) and documents retained on a supplier invoice that
 * references the entry
 * (registration/payment FK or a supplier_invoice_payments row). BFL 5 kap 7 §
 * accepts underlag via hänvisning, and the expanded-row view
 * (JournalEntryAttachments) already lists referenced docs: counting only
 * direct links made the list warning disagree with the opened row.
 * A referenced doc counts only when ANCHORED to a journal entry
 * (journal_entry_id set): unanchored docs sit outside the WORM deletion
 * guards, so they must not silence the missing-underlag warning (mirrors the
 * verifikat_without_documents RPC). A payment of an invoice whose own file
 * is missing or floating is backed by the first current document on the
 * invoice's registration verifikat instead (paymentUnderlagDocuments,
 * lib/core/documents/payment-underlag.ts), where the invoice page's underlag
 * list puts the files it adds. Documents are deduplicated per entry so a
 * doc that is both directly linked and referenced counts once.
 *
 * `invoice_references` counts, per entry, the customer invoices that point at
 * it (invoices.journal_entry_id or an invoice_payments row): the
 * customer-side hänvisning (#2298). Kept apart from `counts` because a
 * register invoice is not a document row: the list must not offer a
 * paperclip with nothing behind it, but it must stop warning "Underlag
 * saknas" for an entry the verifikat page already lists an invoice on.
 *
 * `mileage_references` counts, per entry, the BOOKED körjournal trips linked
 * to it (mileage_trips.journal_entry_id): a milersättning verifikat booked
 * from the körjournal has those trips as its underlag, frozen while it stands
 * (enforce_booked_mileage_trip_immutability). Kept apart from `counts` for
 * the same reason as invoice_references: a trip is not a document row. A
 * draft trip backs nothing (mirrors the verifikat_without_documents RPC).
 *
 * `no_doc_required` holds the entries the user marked "Inget underlag
 * krävs" (journal_entry_no_doc_required), with their reason: the third input
 * of the missing-underlag warning. The list used to read every exemption of
 * the company on each mount to mark the rows on screen, which past a bulk
 * exemption after a migration was up to 25 sequential pages (24 000 rows).
 *
 * Throws the first read error.
 */
export async function countUnderlagForJournalEntries(
  supabase: SupabaseDataClient,
  companyId: string,
  journalEntryIds: readonly string[],
): Promise<UnderlagCounts> {
  const out: UnderlagCounts = {
    counts: {},
    invoice_references: {},
    mileage_references: {},
    no_doc_required: {},
    first_document: {},
  }
  const chunks = chunk(journalEntryIds, UNDERLAG_COUNTS_CHUNK)
  const results = await Promise.all(chunks.map((ids) => countChunk(supabase, companyId, ids)))
  for (const r of results) {
    Object.assign(out.counts, r.counts)
    Object.assign(out.invoice_references, r.invoice_references)
    Object.assign(out.mileage_references, r.mileage_references)
    Object.assign(out.no_doc_required, r.no_doc_required)
    Object.assign(out.first_document, r.first_document)
  }
  return out
}

async function countChunk(supabase: SupabaseDataClient, companyId: string, ids: string[]): Promise<UnderlagCounts> {
  const inList = `(${ids.join(',')})`
  // Every read is independent of the others: one round trip, not two.
  const [directRes, siRes, sipRes, exemptRes, invoiceRefs, trips] = await Promise.all([
    supabase
      .from('document_attachments')
      .select('id, journal_entry_id')
      .eq('company_id', companyId)
      .eq('is_current_version', true)
      // A struck link is not the verifikat's underlag (the document was on the
      // wrong verifikat): as in verifikat_without_documents.
      .is('link_struck_at', null)
      .in('journal_entry_id', ids)
      // Newest first, as the verifikat page lists them: the first is the one a hover previews.
      .order('created_at', { ascending: false }),
    // Every invoice that references an asked entry, with or without a file of
    // its own: a payment of one without falls back to its registration's document.
    supabase
      .from('supplier_invoices')
      .select(
        'id, document_id, registration_journal_entry_id, payment_journal_entry_id, document:document_attachments(journal_entry_id)',
      )
      .eq('company_id', companyId)
      .or(
        `registration_journal_entry_id.in.${inList},payment_journal_entry_id.in.${inList}`,
      ),
    supabase
      .from('supplier_invoice_payments')
      .select(
        'journal_entry_id, supplier_invoice:supplier_invoices(id, document_id, registration_journal_entry_id, document:document_attachments(journal_entry_id))',
      )
      .eq('company_id', companyId)
      .in('journal_entry_id', ids),
    supabase
      .from('journal_entry_no_doc_required')
      .select('journal_entry_id, reason')
      .eq('company_id', companyId)
      .in('journal_entry_id', ids),
    getInvoiceReferencesForJournalEntries(supabase, companyId, ids),
    // The booked körjournal trips behind a milersättning verifikat; a draft
    // trip backs nothing. Paged: a year's körjournal booked at once can pass
    // the 1,000 rows one read returns, and a capped read could hide another
    // asked entry's trips.
    fetchAllRows<{ journal_entry_id: string | null }>(({ from, to }) =>
      supabase
        .from('mileage_trips')
        .select('id, journal_entry_id')
        .eq('company_id', companyId)
        .eq('status', 'booked')
        .in('journal_entry_id', ids)
        .order('id', { ascending: true })
        .range(from, to),
    ),
  ])

  if (directRes.error) throw directRes.error
  if (siRes.error) throw siRes.error
  if (sipRes.error) throw sipRes.error
  if (exemptRes.error) throw exemptRes.error

  // Distinct doc ids per entry: a supplier invoice's document referenced from
  // both FK paths, or already directly linked, must not double count.
  const docsByEntry = new Map<string, Set<string>>()
  const add = (journalEntryId: string | null | undefined, documentId: string | null | undefined) => {
    if (!journalEntryId || !documentId) return
    let set = docsByEntry.get(journalEntryId)
    if (!set) {
      set = new Set<string>()
      docsByEntry.set(journalEntryId, set)
    }
    set.add(documentId)
  }

  for (const row of (directRes.data ?? []) as { id: string; journal_entry_id: string | null }[]) {
    add(row.journal_entry_id, row.id)
  }
  type InvoiceRow = {
    id: string
    document_id: string | null
    registration_journal_entry_id: string | null
    document: { journal_entry_id: string | null } | null
  }
  // A referenced doc counts only when ANCHORED: unanchored docs sit outside
  // the WORM deletion guards.
  const anchoredDocument = (invoice: InvoiceRow): string | undefined =>
    invoice.document_id && invoice.document?.journal_entry_id ? invoice.document_id : undefined

  // The payment verifikat asked about, with the invoice each one pays.
  const payments: { journalEntryId: string; invoice: InvoiceRow }[] = []
  for (const row of (siRes.data ?? []) as unknown as (InvoiceRow & { payment_journal_entry_id: string | null })[]) {
    add(row.registration_journal_entry_id, anchoredDocument(row))
    if (row.payment_journal_entry_id) payments.push({ journalEntryId: row.payment_journal_entry_id, invoice: row })
  }
  for (const row of (sipRes.data ?? []) as unknown as {
    journal_entry_id: string | null
    supplier_invoice: InvoiceRow | null
  }[]) {
    if (row.journal_entry_id && row.supplier_invoice) {
      payments.push({ journalEntryId: row.journal_entry_id, invoice: row.supplier_invoice })
    }
  }
  if (payments.length > 0) {
    const invoices = new Map<string, PaidSupplierInvoice>()
    for (const { invoice } of payments) {
      invoices.set(invoice.id, {
        id: invoice.id,
        anchoredDocumentId: anchoredDocument(invoice),
        registrationJournalEntryId: invoice.registration_journal_entry_id,
      })
    }
    const backing = await paymentUnderlagDocuments(supabase, companyId, [...invoices.values()])
    for (const { journalEntryId, invoice } of payments) add(journalEntryId, backing.get(invoice.id))
  }

  // Referenced entries outside the requested set (an SI FK can point at an
  // entry the caller didn't ask about) must not leak into the response.
  const requested = new Set(ids)
  const counts: Record<string, number> = {}
  const first_document: Record<string, string> = {}
  for (const [journalEntryId, docIds] of docsByEntry) {
    if (!requested.has(journalEntryId)) continue
    counts[journalEntryId] = docIds.size
    // A Set keeps the order the documents were added in: attached files first.
    const [first] = docIds
    if (first) first_document[journalEntryId] = first
  }
  const invoice_references: Record<string, number> = {}
  for (const [journalEntryId, invoiceIds] of invoiceRefs) {
    if (requested.has(journalEntryId)) invoice_references[journalEntryId] = invoiceIds.length
  }
  const mileage_references: Record<string, number> = {}
  for (const row of trips) {
    if (row.journal_entry_id && requested.has(row.journal_entry_id)) {
      mileage_references[row.journal_entry_id] = (mileage_references[row.journal_entry_id] ?? 0) + 1
    }
  }
  const no_doc_required: Record<string, string | null> = {}
  for (const row of (exemptRes.data ?? []) as { journal_entry_id: string; reason: string | null }[]) {
    if (requested.has(row.journal_entry_id)) no_doc_required[row.journal_entry_id] = row.reason
  }
  return { counts, invoice_references, mileage_references, no_doc_required, first_document }
}
