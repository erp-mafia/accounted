import type { SupabaseClient } from '@supabase/supabase-js'
import type { SupabaseDataClient } from '@/lib/supabase/data-client'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { dbError } from '@/lib/errors/db-error'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { chunk } from '@/lib/utils'
import { invoiceNumberOf, type InvoiceNumbers } from '@/lib/bookkeeping/invoice-number'
import { NON_ISSUED_INVOICE_STATUSES_FILTER } from '@/lib/bookkeeping/matchable-statuses'
import { bookedTripCounts } from '@/lib/core/documents/mileage-underlag'
import { paymentUnderlagDocuments } from '@/lib/core/documents/payment-underlag'
import { MAX_CHAIN_WALK, correctedOriginalOf } from './correction-chain'

/**
 * A followable reference from a verifikation back to its underlag: the customer
 * or supplier invoice that identifies what the affärshändelse avser and who the
 * motpart is, the lönekörning that computed it, or the körjournal trips a
 * milersättning verifikat was booked from.
 *
 * Surfacing these makes the verifieringskedja traceable from the verifikat side,
 * not only from the invoice side (BFL 5 kap 7§: hänvisning till underlag;
 * BFNAR 2013:2: the verification chain must be followable in both directions).
 *
 * Bank transactions are deliberately excluded: a bank line is the trace of the
 * affärshändelse, not its underlag. Counting it as underlag would wrongly silence
 * the "saknar underlag" warning for expenses that still genuinely need a kvitto.
 */
export type UnderlagReferenceType = 'invoice' | 'supplier_invoice' | 'salary_run' | 'mileage'

export interface UnderlagReference {
  type: UnderlagReferenceType
  id: string
  /**
   * The invoice's number (invoiceNumberOf) / supplier_invoice_number, the
   * salary run's period as `YYYY-MM`, or for 'mileage' the number of booked
   * körjournal trips behind the verifikat (its id is then the verifikat's
   * own): the UI builds the label from this. NULL for a supplier invoice
   * without the supplier's number.
   */
  number: string | null
  /**
   * Retained source document owned by a referenced supplier invoice, if any.
   *
   * Set ONLY when the document is anchored to a journal entry
   * (document_attachments.journal_entry_id IS NOT NULL), because that is the
   * exact condition every missing-underlag surface uses: the
   * verifikat_without_documents / transactions_without_documents RPCs,
   * /api/documents/counts and the transactions list all require an anchored
   * doc, since only anchored docs sit behind the WORM deletion guards. Handing
   * out a floating doc here made the verifikat view display an underlag while
   * the list kept warning "Underlag saknas" on the same row (support case
   * 2026-07-27). The reference itself is still returned either way, so the
   * verifieringskedja stays followable; only the attachment claim is withheld.
   *
   * For an invoice this verifikat PAYS, an invoice without an anchored file
   * of its own hands over the first current document on its registration
   * verifikat instead (paymentUnderlagDocuments), as the missing-underlag
   * surfaces count it.
   */
  document_id?: string
}

/**
 * The source_type every entry `createSalaryRunEntries()` posts carries, with
 * `source_id` = the `salary_runs` row that produced it (lib/salary/salary-entries.ts).
 * Same shortcut as {@link INVOICE_SOURCED_ENTRY_TYPES}: the entry's own source
 * columns ARE the link, so this arm needs no join and no salary-side scan.
 */
const SALARY_RUN_ENTRY_TYPE = 'salary_payment'

interface InvoiceRow extends InvoiceNumbers {
  id: string
}

interface SupplierInvoiceRow {
  id: string
  supplier_invoice_number: string | null
  document_id?: string | null
  registration_journal_entry_id?: string | null
  /** Embedded document row; see UnderlagReference.document_id for why. */
  document?: { journal_entry_id: string | null } | { journal_entry_id: string | null }[] | null
}

/** Columns every supplier-invoice lookup below needs, incl. the anchor check. */
const SUPPLIER_INVOICE_COLUMNS =
  'id, supplier_invoice_number, document_id, registration_journal_entry_id, document:document_attachments(journal_entry_id)'

/**
 * A supplier invoice's document only counts as this verifikation's underlag
 * when it is anchored to a journal entry: an unanchored doc is outside the WORM
 * deletion guards, so the missing-underlag surfaces refuse to accept it and
 * this resolver must refuse too.
 */
function anchoredDocumentId(row: SupplierInvoiceRow): string | undefined {
  if (!row.document_id) return undefined
  const document = Array.isArray(row.document) ? row.document[0] : row.document
  return document?.journal_entry_id ? row.document_id : undefined
}

/**
 * Resolve every customer/supplier invoice linked to a verifikation, across all
 * the deterministic FK paths the engine uses to book one:
 *   - invoices.journal_entry_id                    (faktureringsmetod registration / direct)
 *   - invoice_payments.journal_entry_id            (kontantmetod inbetalning / delbetalning)
 *   - supplier_invoices.registration_journal_entry_id / payment_journal_entry_id
 *   - supplier_invoice_payments.journal_entry_id   (delbetalning)
 *
 * Plus the lönekörning that posted the entry, read off the entry's own
 * source_type / source_id (SALARY_RUN_ENTRY_TYPE): the payslip basis lives in
 * the salary module, so without this arm a salary verifikat offered a reader no
 * route to its underlag at all.
 *
 * Plus the körjournal: a milersättning verifikat booked from the körjournal
 * (bookMileagePeriod) has the BOOKED trips linked to it as its underlag
 * (bookedTripCounts, the same verdict as the missing-underlag surfaces). One
 * 'mileage' reference per verifikat, carrying the trip count. A booked trip
 * cannot be repointed, so after a rättelse the trips stay on the verifikat
 * they were booked with: a correction names them through the one it corrects.
 *
 * Every query is company-scoped (defense in depth alongside RLS). Results are
 * deduplicated by id, so an invoice reachable via several paths appears once.
 *
 * A failed salary read rejects, so a reader can offer a retry. With
 * `salaryRunBestEffort` (the PDF export) it gives no salary reference instead:
 * a document already printed with the other references must not stop at it.
 */
export async function getJournalEntryUnderlagReferences(
  supabase: SupabaseClient,
  companyId: string,
  journalEntryId: string,
  options: { salaryRunBestEffort?: boolean } = {},
): Promise<UnderlagReference[]> {
  // --- Customer invoices ---------------------------------------------------
  const invoices = new Map<string, string | null>()

  // Direct link (faktureringsmetod registration, or invoices.journal_entry_id).
  // Issued invoices only: a draft or cancelled invoice is no underlag, and the
  // verifikat page counts these references as underlag (same verdict as the
  // missing-underlag surfaces: NON_ISSUED_INVOICE_STATUSES).
  const directInvoices = await fetchAllRows<InvoiceRow>(({ from, to }) =>
    supabase.from('invoices').select('id, invoice_number, external_invoice_number')
      .eq('company_id', companyId).eq('journal_entry_id', journalEntryId)
      .not('status', 'in', NON_ISSUED_INVOICE_STATUSES_FILTER)
      .order('id', { ascending: true }).range(from, to),
  )

  for (const inv of (directInvoices ?? []) as InvoiceRow[]) {
    invoices.set(inv.id, invoiceNumberOf(inv))
  }

  // Payment rows (kontantmetod inbetalning, partial payments) → invoice_payments.
  const paymentRows = await fetchAllRows<{ id: string; invoice_id: string | null }>(({ from, to }) =>
    supabase.from('invoice_payments').select('id, invoice_id')
      .eq('journal_entry_id', journalEntryId).order('id', { ascending: true }).range(from, to),
  )

  const paymentInvoiceIds = new Set<string>()
  for (const row of (paymentRows ?? []) as { invoice_id: string | null }[]) {
    if (row.invoice_id && !invoices.has(row.invoice_id)) paymentInvoiceIds.add(row.invoice_id)
  }

  // In slices of LINK_LOOKUP_CHUNK: one batch-match verifikat pays up to
  // MAX_BANK_ROW_SPLIT invoices, and the ids travel in the GET query string,
  // which the gateway refuses past its limit.
  for (const ids of chunk(Array.from(paymentInvoiceIds), LINK_LOOKUP_CHUNK)) {
    const paidInvoices = await fetchAllRows<InvoiceRow>(({ from, to }) =>
      supabase.from('invoices').select('id, invoice_number, external_invoice_number')
        .eq('company_id', companyId).in('id', ids)
        .not('status', 'in', NON_ISSUED_INVOICE_STATUSES_FILTER)
        .order('id', { ascending: true }).range(from, to),
    )

    for (const inv of (paidInvoices ?? []) as InvoiceRow[]) {
      invoices.set(inv.id, invoiceNumberOf(inv))
    }
  }

  // --- Supplier invoices ---------------------------------------------------
  const supplierInvoices = new Map<string, { number: string | null; documentId?: string }>()

  // Registration booking (accrual) on the invoice itself.
  const registrationLinks = await fetchAllRows<SupplierInvoiceRow>(({ from, to }) =>
    supabase.from('supplier_invoices').select(SUPPLIER_INVOICE_COLUMNS)
      .eq('company_id', companyId).eq('registration_journal_entry_id', journalEntryId)
      .order('id', { ascending: true }).range(from, to),
  )

  for (const si of (registrationLinks ?? []) as SupplierInvoiceRow[]) {
    const documentId = anchoredDocumentId(si)
    supplierInvoices.set(si.id, {
      number: si.supplier_invoice_number,
      ...(documentId ? { documentId } : {}),
    })
  }

  // Payment booking on the invoice itself.
  const paymentLinks = await fetchAllRows<SupplierInvoiceRow>(({ from, to }) =>
    supabase.from('supplier_invoices').select(SUPPLIER_INVOICE_COLUMNS)
      .eq('company_id', companyId).eq('payment_journal_entry_id', journalEntryId)
      .order('id', { ascending: true }).range(from, to),
  )

  // The invoices this verifikat pays: an invoice without an anchored file of
  // its own may hand over its registration verifikat's document instead.
  const paidInvoices = new Map<string, SupplierInvoiceRow>()
  for (const si of (paymentLinks ?? []) as SupplierInvoiceRow[]) {
    const documentId = anchoredDocumentId(si)
    supplierInvoices.set(si.id, {
      number: si.supplier_invoice_number,
      ...(documentId ? { documentId } : {}),
    })
    paidInvoices.set(si.id, si)
  }

  // Partial-payment rows → supplier_invoice_payments.
  const supplierPaymentRows = await fetchAllRows<{ id: string; supplier_invoice_id: string | null }>(
    ({ from, to }) => supabase.from('supplier_invoice_payments').select('id, supplier_invoice_id')
      .eq('journal_entry_id', journalEntryId).order('id', { ascending: true }).range(from, to),
  )

  const supplierPaymentIds = new Set<string>()
  for (const row of (supplierPaymentRows ?? []) as { supplier_invoice_id: string | null }[]) {
    if (row.supplier_invoice_id && !supplierInvoices.has(row.supplier_invoice_id)) {
      supplierPaymentIds.add(row.supplier_invoice_id)
    }
  }

  // Sliced like the customer arm: a batch match pays supplier invoices too.
  for (const ids of chunk(Array.from(supplierPaymentIds), LINK_LOOKUP_CHUNK)) {
    const paidSupplierInvoices = await fetchAllRows<SupplierInvoiceRow>(({ from, to }) =>
      supabase.from('supplier_invoices').select(SUPPLIER_INVOICE_COLUMNS)
        .eq('company_id', companyId).in('id', ids)
        .order('id', { ascending: true }).range(from, to),
    )

    for (const si of (paidSupplierInvoices ?? []) as SupplierInvoiceRow[]) {
      const documentId = anchoredDocumentId(si)
      supplierInvoices.set(si.id, {
        number: si.supplier_invoice_number,
        ...(documentId ? { documentId } : {}),
      })
      paidInvoices.set(si.id, si)
    }
  }

  // A paid invoice without an anchored file of its own hands over its
  // registration verifikat's first document (read only when one exists).
  if (paidInvoices.size > 0) {
    const backing = await paymentUnderlagDocuments(
      supabase,
      companyId,
      [...paidInvoices.values()].map((si) => ({
        id: si.id,
        anchoredDocumentId: anchoredDocumentId(si),
        registrationJournalEntryId: si.registration_journal_entry_id ?? null,
      })),
    )
    for (const [invoiceId, documentId] of backing) {
      const entry = supplierInvoices.get(invoiceId)
      if (entry) entry.documentId = documentId
    }
  }

  // --- Salary runs ---------------------------------------------------------
  // Runs LAST so the fixed `.from()` order the queued test mocks depend on
  // stays stable above it. Two point reads, both company-scoped: the entry's
  // own source columns, then the run they name. The second read is what makes
  // the reference honest: a source_id whose run was deleted (or belongs to
  // another company) yields no reference rather than a dead link.
  let salaryRun: UnderlagReference | null = null

  // A failed read throws like the reads above: the verifikat page counts
  // these references as underlag, so a dropped one reads as missing (the
  // caller then offers a retry); only a read that finds no row means none.
  const { data: entryRow, error: entryError } = await supabase
    .from('journal_entries')
    .select('source_type, source_id, correction_of_id')
    .eq('company_id', companyId)
    .eq('id', journalEntryId)
    .maybeSingle()
  if (entryError && !options.salaryRunBestEffort) throw dbError(entryError, 'underlag references: verifikat source')

  const entrySource = entryRow as {
    source_type?: string | null
    source_id?: string | null
    correction_of_id?: string | null
  } | null
  if (entrySource?.source_type === SALARY_RUN_ENTRY_TYPE && entrySource.source_id) {
    const { data: runRow, error: runError } = await supabase
      .from('salary_runs')
      .select('id, period_year, period_month')
      .eq('company_id', companyId)
      .eq('id', entrySource.source_id)
      .maybeSingle()
    if (runError && !options.salaryRunBestEffort) throw dbError(runError, 'underlag references: salary run')

    const run = runRow as { id: string; period_year: number; period_month: number } | null
    if (run) {
      salaryRun = {
        type: 'salary_run',
        id: run.id,
        number: `${run.period_year}-${String(run.period_month).padStart(2, '0')}`,
      }
    }
  }

  // --- Körjournal -----------------------------------------------------------
  // Runs after the salary arm, so the `.from()` order above stays stable for
  // the queued test mocks. A correction reads the trips of the verifikat it
  // corrects, where they stay; every other entry costs no extra read.
  const correctionOf = entrySource?.correction_of_id ?? null
  const bookedWith = correctionOf
    ? await correctedOriginalOf(supabase, companyId, { id: journalEntryId, correction_of_id: correctionOf })
    : null
  const tripsOf = bookedWith?.id ?? journalEntryId
  const tripCount = (await bookedTripCounts(supabase, companyId, [tripsOf])).get(tripsOf)

  // --- Assemble ------------------------------------------------------------
  const references: UnderlagReference[] = []
  for (const [id, number] of invoices) references.push({ type: 'invoice', id, number })
  for (const [id, supplierInvoice] of supplierInvoices) {
    references.push({
      type: 'supplier_invoice',
      id,
      number: supplierInvoice.number,
      ...(supplierInvoice.documentId ? { document_id: supplierInvoice.documentId } : {}),
    })
  }
  if (salaryRun) references.push(salaryRun)
  if (tripCount) references.push({ type: 'mileage', id: journalEntryId, number: String(tripCount) })
  return references
}

/**
 * Batch form of the customer-invoice arm above, for the surfaces that decide
 * "saknar underlag" for many verifikat at once: which register invoices point
 * at each of the given journal entries, through the two links the register
 * keeps (invoices.journal_entry_id for the registration booking,
 * invoice_payments.journal_entry_id for a kontantmetod inbetalning, a
 * delbetalning, or "matcha mot befintligt verifikat").
 *
 * An entry that appears in the result is backed by that invoice under BFL
 * 5 kap 7 § (hänvisning till underlag): the invoice Accounted issued is the
 * verifikation for the sale, and the payment row identifies the inbetalning.
 * This is the TS mirror of the customer arm in the verifikat_without_documents
 * / transactions_without_documents RPCs (migration 20260906135702, #2298):
 * every TS surface (documents/counts, the transactions list) must reach the
 * same verdict as the dashboard badge, the MCP tools and the journal list's
 * filter (the list_verifikat_missing_underlag RPC, crm#1390).
 *
 * Values are invoice ids per journal entry id, direct link first and then
 * payment rows in id order, deduplicated. Only entries with at least one link
 * to an ISSUED invoice are present: a draft or cancelled invoice is no
 * document, so it cannot back a verifikat (NON_ISSUED_INVOICE_STATUSES, the
 * counterpart of the anchored-document requirement on the supplier arm).
 * Every query is company-scoped (defense in depth alongside RLS).
 *
 * Callers pass at most one PostgREST `.in()` chunk (the ~150-id URL-length
 * convention in lib/worklist/categories.ts). The two queries run in a fixed
 * order (invoices, then invoice_payments) so queued test mocks stay simple.
 */
export async function getInvoiceReferencesForJournalEntries(
  supabase: SupabaseDataClient,
  companyId: string,
  journalEntryIds: readonly string[],
): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>()
  if (journalEntryIds.length === 0) return result
  const ids = [...journalEntryIds]

  const add = (journalEntryId: string | null | undefined, invoiceId: string | null | undefined) => {
    if (!journalEntryId || !invoiceId) return
    const list = result.get(journalEntryId)
    if (!list) result.set(journalEntryId, [invoiceId])
    else if (!list.includes(invoiceId)) list.push(invoiceId)
  }

  const direct = await fetchAllRows<{ id: string; journal_entry_id: string | null }>(
    ({ from, to }) =>
      supabase.from('invoices').select('id, journal_entry_id')
        .eq('company_id', companyId).in('journal_entry_id', ids)
        .not('status', 'in', NON_ISSUED_INVOICE_STATUSES_FILTER)
        .order('id', { ascending: true }).range(from, to),
  )
  for (const row of direct) add(row.journal_entry_id, row.id)

  // The invoice's status rides along as an inner embed so the filter drops
  // payment rows of non-issued invoices server-side (one query, no id list).
  const payments = await fetchAllRows<{
    id: string
    invoice_id: string | null
    journal_entry_id: string | null
  }>(({ from, to }) =>
    supabase.from('invoice_payments').select('id, invoice_id, journal_entry_id, invoices!inner(status)')
      .eq('company_id', companyId).in('journal_entry_id', ids)
      .not('invoices.status', 'in', NON_ISSUED_INVOICE_STATUSES_FILTER)
      .order('id', { ascending: true }).range(from, to),
  )
  for (const row of payments) add(row.journal_entry_id, row.invoice_id)

  return result
}

/**
 * Source types the invoice engine writes with `source_id` = the id of the
 * register invoice (an `invoices` row; credit notes are rows there too) that
 * the entry books: issuance and payment under faktureringsmetoden, the
 * kontantmetod inbetalning, a credit note, and a reminder fee. For these the
 * entry's own source columns are the link; no invoice-side row is needed.
 * `rot_rut_payout` is deliberately absent: its source_id is the ROT/RUT
 * request, not an invoice.
 */
export const INVOICE_SOURCED_ENTRY_TYPES: ReadonlySet<string> = new Set([
  'invoice_created',
  'invoice_paid',
  'invoice_cash_payment',
  'credit_note',
  'reminder_fee',
])

/**
 * The same for supplier_invoices (supplier credit notes are rows there too):
 * the verifikat that book the purchase itself. A payment
 * (`supplier_invoice_paid`) has the invoice as its source as well, but books
 * no purchase, so it is no explanation of one.
 */
export const SUPPLIER_INVOICE_PURCHASE_TYPES: ReadonlySet<string> = new Set([
  'supplier_invoice_registered',
  'supplier_invoice_cash_payment',
  'supplier_invoice_privately_paid',
  'supplier_credit_note',
])

/** Ids per PostgREST `.in()` filter: the one slice size, ID_READ_CHUNK. */
export const LINK_LOOKUP_CHUNK = ID_READ_CHUNK

/** The columns {@link getInvoicesExplainingJournalEntries} reads off an entry. */
export interface ExplainableJournalEntry {
  id: string
  source_type: string | null
  source_id: string | null
  /** Storno: the entry this one cancels (reverseEntry / correctEntry). */
  reverses_id?: string | null
  /** Rättelse: the entry this one replaces (correctEntry). */
  correction_of_id?: string | null
}

/** Literal select for the parent rows the chain walk fetches. */
const CHAIN_COLUMNS = 'id, source_type, source_id, reverses_id, correction_of_id'

/** The two ways a register is linked to the entries that book its documents. */
interface RegisterLinks {
  /** Entries whose source_id is the document. */
  sourceTypes: ReadonlySet<string>
  /** Documents whose own columns name the entry, by entry id. */
  linkedTo: (journalEntryIds: string[]) => Promise<Map<string, string[]>>
}

/**
 * Which register invoices explain each of the given journal entries, through
 * every link the register keeps:
 *
 *   1. the engine's own entries: source_id IS the invoice id
 *      (INVOICE_SOURCED_ENTRY_TYPES);
 *   2. the invoice side: invoices.journal_entry_id and
 *      invoice_payments.journal_entry_id (getInvoiceReferencesForJournalEntries);
 *   3. the rättelse chain: a storno or correction carries reverses_id /
 *      correction_of_id and is explained by whatever explains the entry it
 *      cancels or replaces. Neither writer leaves a usable link of its own on
 *      the new entry (reverseEntry copies the original's polymorphic
 *      source_id, correctEntry copies nothing, and the register never points
 *      at a storno), so the chain is walked upwards until an attribution is
 *      found: the same links correctionChainDepth trusts, under the same
 *      MAX_CHAIN_WALK cap.
 *
 * A reader that followed only 1 and 2 kept a reversed original in its totals
 * and dropped the storno that nets it (#2351): a makulerad EU sale stayed in
 * the periodisk sammanställning while the account-based ruta 39 was zero.
 *
 * Values are invoice ids per entry id; an entry is present only when at least
 * one invoice explains it. An engine entry is attributed by its source_id
 * whether or not that invoice still exists (a missing one is a data defect
 * for the caller to report, not a reason for silence), and a chain entry
 * inherits its root's attribution the same way. An explicit link on the entry
 * itself wins over an inherited one. Parents are fetched by id, company
 * scoped and chunked, so the storno of a May invoice booked in June is
 * resolved from June's entries alone.
 */
export async function getInvoicesExplainingJournalEntries(
  supabase: SupabaseClient,
  companyId: string,
  entries: readonly ExplainableJournalEntry[],
): Promise<Map<string, string[]>> {
  return documentsExplaining(supabase, companyId, entries, {
    sourceTypes: INVOICE_SOURCED_ENTRY_TYPES,
    linkedTo: (ids) => getInvoiceReferencesForJournalEntries(supabase, companyId, ids),
  })
}

/**
 * Which supplier invoices (and supplier credit notes) book the purchase in
 * each of the given journal entries: getInvoicesExplainingJournalEntries for
 * the other register, by the same three links. The register's own columns are
 * supplier_invoices.registration_journal_entry_id and, for an invoice booked
 * whole when it was paid, payment_journal_entry_id.
 */
export async function getSupplierInvoicesExplainingJournalEntries(
  supabase: SupabaseClient,
  companyId: string,
  entries: readonly ExplainableJournalEntry[],
): Promise<Map<string, string[]>> {
  return documentsExplaining(supabase, companyId, entries, {
    sourceTypes: SUPPLIER_INVOICE_PURCHASE_TYPES,
    linkedTo: async (ids) => {
      const [registered, paid] = await Promise.all([
        fetchAllRows<{ id: string; registration_journal_entry_id: string }>(({ from, to }) =>
          supabase.from('supplier_invoices').select('id, registration_journal_entry_id')
            .eq('company_id', companyId).in('registration_journal_entry_id', ids)
            .order('id', { ascending: true }).range(from, to),
        ),
        fetchAllRows<{ id: string; payment_journal_entry_id: string }>(({ from, to }) =>
          supabase.from('supplier_invoices').select('id, payment_journal_entry_id')
            .eq('company_id', companyId).in('payment_journal_entry_id', ids)
            .is('registration_journal_entry_id', null)
            .order('id', { ascending: true }).range(from, to),
        ),
      ])
      const links = new Map<string, string[]>()
      const add = (entryId: string, invoiceId: string) => links.set(entryId, [...(links.get(entryId) ?? []), invoiceId])
      for (const row of registered) add(row.registration_journal_entry_id, row.id)
      for (const row of paid) add(row.payment_journal_entry_id, row.id)
      return links
    },
  })
}

/** The walk both registers share: see getInvoicesExplainingJournalEntries. */
async function documentsExplaining(
  supabase: SupabaseClient,
  companyId: string,
  entries: readonly ExplainableJournalEntry[],
  register: RegisterLinks,
): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>()
  if (entries.length === 0) return result

  // Chain entries waiting for their parent's attribution, by parent id.
  const waitingOn = new Map<string, string[]>()
  // Links between an attributed entry and the root that explains it: 0 for
  // an entry attributed by its own source_id or invoice-side link.
  const depthOf = new Map<string, number>()
  // Every id considered so far (the batch plus fetched parents): a cycle, or
  // a parent shared by several children, is never fetched twice.
  const seen = new Set<string>(entries.map((e) => e.id))

  // Attribute an entry and every descendant waiting on it. Iterative, so a
  // pathological in-batch chain cannot exhaust the stack, and with the depth
  // carried along: a descendant more than MAX_CHAIN_WALK links below the root
  // resolves to "no invoice", the cap the fetched walk below applies, so an
  // in-batch chain and an out-of-batch chain of the same length agree.
  const assign = (entryId: string, invoiceIds: string[], depth: number): void => {
    const queue: [string, number][] = [[entryId, depth]]
    for (let i = 0; i < queue.length; i++) {
      const [id, d] = queue[i]
      if (result.has(id)) continue
      result.set(id, i === 0 ? invoiceIds : [...invoiceIds])
      depthOf.set(id, d)
      if (d >= MAX_CHAIN_WALK) continue
      for (const child of waitingOn.get(id) ?? []) queue.push([child, d + 1])
    }
  }

  let frontier: ExplainableJournalEntry[] = [...entries]
  for (let hop = 0; frontier.length > 0; hop++) {
    const unresolved: ExplainableJournalEntry[] = []
    for (const entry of frontier) {
      if (entry.source_id && register.sourceTypes.has(entry.source_type ?? '')) {
        assign(entry.id, [entry.source_id], 0)
      } else {
        unresolved.push(entry)
      }
    }

    for (const ids of chunk(unresolved.map((e) => e.id), LINK_LOOKUP_CHUNK)) {
      const refs = await register.linkedTo(ids)
      for (const [entryId, invoiceIds] of refs) assign(entryId, invoiceIds, 0)
    }

    const parentIds: string[] = []
    for (const entry of unresolved) {
      if (result.has(entry.id)) continue
      const parentId = entry.correction_of_id ?? entry.reverses_id ?? null
      if (!parentId) continue
      const inherited = result.get(parentId)
      if (inherited) {
        const depth = (depthOf.get(parentId) ?? 0) + 1
        if (depth <= MAX_CHAIN_WALK) assign(entry.id, [...inherited], depth)
        continue
      }
      const waiting = waitingOn.get(parentId)
      if (waiting) waiting.push(entry.id)
      else waitingOn.set(parentId, [entry.id])
      if (!seen.has(parentId)) {
        seen.add(parentId)
        parentIds.push(parentId)
      }
    }
    if (parentIds.length === 0 || hop >= MAX_CHAIN_WALK) break

    frontier = []
    for (const ids of chunk(parentIds, LINK_LOOKUP_CHUNK)) {
      const parents = await fetchAllRows<ExplainableJournalEntry>(({ from, to }) =>
        supabase.from('journal_entries').select(CHAIN_COLUMNS)
          .eq('company_id', companyId).in('id', ids)
          .order('id', { ascending: true }).range(from, to),
      )
      frontier.push(...parents)
    }
  }

  return result
}
