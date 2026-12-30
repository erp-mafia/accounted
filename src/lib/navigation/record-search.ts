/**
 * The reads behind the command palette's record search (GET
 * /api/search/records): a few verifikat, customer and supplier invoices,
 * customers and suppliers of one company that a typed needle names, each as
 * a title, a muted line and the record's own page. Read-only.
 *
 * Every read filters on the company and asks for a handful of rows, newest
 * first: exact reads on indexed columns where the needle is a number (the
 * voucher number, an org number), ILIKE on short columns of the company's
 * rows otherwise. The verifikat text and amount match is the verifikat
 * list's own (applyVerifikatSearch), bounded to the fiscal year in the
 * sidebar as the list is: an amount is read only inside one year
 * (isBoundedVerifikatScope).
 *
 * Documents are read by search_documents_by_reading (a trigram index over the
 * file name, seller and invoice number read off them, and an index on the
 * read total), and each hit opens where the document is now: its verifikat,
 * the Inkorg or Dokument (lib/inkorg/underlag-place.ts).
 */
import type { SupabaseDataClient } from '@/lib/supabase/data-client'
import { dbError } from '@/lib/errors/db-error'
import { formatCurrency, formatDate } from '@/lib/utils'
import {
  applyVerifikatSearch,
  readVerifikatQuerySearch,
  verifikatSearchJoins,
  type VerifikatSearch,
} from '@/lib/bookkeeping/verifikat-search'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { voucherDisplayAmount, type VoucherAmountLine } from '@/lib/bookkeeping/voucher-display-amount'
import { getDisplayTotal } from '@/lib/bookkeeping/invoice-rounding'
import { supplierInvoiceDisplayFigures } from '@/lib/bookkeeping/supplier-invoice-display-figures'
import { supplierInvoiceMatchesSearch } from '@/lib/supplier-invoices/list-search'
import { formatOrgNumberDisplay } from '@/lib/invariants/org-number'
import { documentTitle, fileStem, underlagPayload } from '@/lib/arkiv/documents/title'
import { placeLinksFor, readDocumentPlaces } from '@/lib/inkorg/underlag-place-read'
import {
  DOCUMENT_WORD_MIN_LENGTH,
  RECORD_HITS_PER_GROUP,
  capRecordHits,
  invoiceNumberMatches,
  joinParts,
  orgNumberSpellings,
  rankByName,
  readRecordSearch,
  recordHref,
  uniqueById,
  type RecordHit,
  type RecordSearchKind,
  type RecordSearchNeedle,
} from './record-search-query'

/**
 * Rows one read asks for. Above the hits a group keeps, so the matches a
 * read cannot tell apart in SQL (a typed OCR matched by the end of a number,
 * a name that contains the needle rather than starts with it) leave room.
 */
const FETCH_LIMIT = 10

/** The verifikat the list shows: posted, and reversed (makulerade) ones; never drafts or cancelled ones. */
const LISTED_VOUCHER_STATUSES = ['posted', 'reversed']

const VOUCHER_SELECT =
  'id, voucher_series, voucher_number, entry_date, description, source_type, lines:journal_entry_lines(account_number, debit_amount, credit_amount)'

const INVOICE_SELECT =
  'id, invoice_number, invoice_date, total, currency, ore_rounding, credited_ore_rounding, customer:customers(name)'
const INVOICE_BY_CUSTOMER_SELECT =
  'id, invoice_number, invoice_date, total, currency, ore_rounding, credited_ore_rounding, customer:customers!inner(name)'

const SUPPLIER_INVOICE_SELECT =
  'id, supplier_invoice_number, fortnox_number, arrival_number, payment_reference, invoice_date, total, currency, ore_rounding, supplier:suppliers(name)'
const SUPPLIER_INVOICE_BY_SUPPLIER_SELECT =
  'id, supplier_invoice_number, fortnox_number, arrival_number, payment_reference, invoice_date, total, currency, ore_rounding, supplier:suppliers!inner(name)'

interface VoucherRow {
  id: string
  voucher_series: string | null
  voucher_number: number | null
  entry_date: string
  description: string | null
  source_type: string | null
  lines: VoucherAmountLine[] | null
}

interface InvoiceRow {
  id: string
  invoice_number: string | null
  invoice_date: string
  total: number | string
  currency: string | null
  ore_rounding: boolean | null
  credited_ore_rounding: number | null
  customer: { name: string | null } | null
}

interface SupplierInvoiceRow {
  id: string
  supplier_invoice_number: string | null
  fortnox_number: string | null
  arrival_number: number | null
  payment_reference: string | null
  invoice_date: string
  total: number | string
  currency: string | null
  ore_rounding: boolean | null
  supplier: { name: string | null } | null
}

interface PartyRow {
  id: string
  name: string | null
  org_number: string | null
}

type Read = PromiseLike<{ data: unknown; error: unknown }>

async function rowsOf<T>(query: Read): Promise<T[]> {
  const { data, error } = await query
  if (error) throw dbError(error, 'record search read failed')
  return (data as T[] | null) ?? []
}

// ── Verifikat ────────────────────────────────────────────────────────

async function searchVouchers(
  supabase: SupabaseDataClient,
  companyId: string,
  needle: RecordSearchNeedle,
  periodId: string | null,
): Promise<RecordHit[]> {
  const reads: Promise<VoucherRow[]>[] = []

  // The voucher the number names: an equality read on the voucher index.
  if (needle.voucher) {
    let byNumber = supabase
      .from('journal_entries')
      .select(VOUCHER_SELECT)
      .eq('company_id', companyId)
      .in('status', LISTED_VOUCHER_STATUSES)
      .eq('voucher_number', needle.voucher.number)
    if (needle.voucher.series) byNumber = byNumber.eq('voucher_series', needle.voucher.series)
    if (periodId) byNumber = byNumber.eq('fiscal_period_id', periodId)
    reads.push(
      rowsOf<VoucherRow>(byNumber.order('entry_date', { ascending: false }).limit(RECORD_HITS_PER_GROUP)),
    )
  }

  // The verifikat list's text match and, inside one year, its amount match.
  // The voucher label is read above, an account number or a date lists every
  // verifikat that has one: neither names a record.
  const { amount } = readVerifikatQuerySearch(needle.text, { periodId })
  if (needle.hasLetter || amount !== null) {
    const listNeedle: VerifikatSearch = { voucher: null, account: null, amount, dates: null }
    let byText = supabase
      .from('journal_entries')
      .select(`${VOUCHER_SELECT}${verifikatSearchJoins(listNeedle)}`)
      .eq('company_id', companyId)
      .in('status', LISTED_VOUCHER_STATUSES)
    if (periodId) byText = byText.eq('fiscal_period_id', periodId)
    byText = applyVerifikatSearch(byText, needle.text, listNeedle)
    reads.push(
      rowsOf<VoucherRow>(
        byText
          .order('entry_date', { ascending: false })
          .order('voucher_number', { ascending: false })
          .limit(RECORD_HITS_PER_GROUP),
      ),
    )
  }
  if (reads.length === 0) return []

  const [found, moneyAccounts] = await Promise.all([
    Promise.all(reads).then((lists) => uniqueById(lists.flat())),
    // A ledger the company keeps a cash account on counts as money, as in the list's Belopp.
    rowsOf<{ ledger_account: string | null }>(
      supabase.from('cash_accounts').select('ledger_account').eq('company_id', companyId),
    ).then((rows) => new Set(rows.map((row) => row.ledger_account).filter((a): a is string => !!a))),
  ])

  return found.map((entry) => ({
    kind: 'voucher' as const,
    id: entry.id,
    title: joinParts([formatVoucher(entry), entry.description]),
    subtitle: joinParts([
      formatDate(entry.entry_date),
      formatCurrency(voucherDisplayAmount(entry, moneyAccounts).amount),
    ]),
    href: recordHref('voucher', entry.id),
  }))
}

// ── Kundfakturor ─────────────────────────────────────────────────────

async function searchInvoices(
  supabase: SupabaseDataClient,
  companyId: string,
  needle: RecordSearchNeedle,
): Promise<RecordHit[]> {
  // A number read needs a digit to look for; a name read a letter.
  if (!needle.hasDigit && !needle.hasLetter) return []
  let numberRows: Promise<InvoiceRow[]> = Promise.resolve([])
  if (needle.hasDigit) {
    let numberQuery = supabase
      .from('invoices')
      .select(INVOICE_SELECT)
      .eq('company_id', companyId)
      .eq('document_type', 'invoice')
      .not('invoice_number', 'is', null)
    // Digits only are safe in the filter list as they are: the number holds
    // them, or ends in the digits a typed OCR reference names (a series prefix
    // is not in the reference). invoiceNumberMatches keeps the right ones.
    numberQuery = needle.digits
      ? numberQuery.or(
          [
            `invoice_number.ilike.%${needle.digits}%`,
            ...needle.ocrInvoiceDigits.map((digits) => `invoice_number.ilike.%${digits}`),
          ].join(','),
        )
      : numberQuery.ilike('invoice_number', needle.pattern)
    numberRows = rowsOf<InvoiceRow>(numberQuery.order('invoice_date', { ascending: false }).limit(FETCH_LIMIT))
  }
  let customerRows: Promise<InvoiceRow[]> = Promise.resolve([])
  if (needle.hasLetter) {
    customerRows = rowsOf<InvoiceRow>(
      supabase
        .from('invoices')
        .select(INVOICE_BY_CUSTOMER_SELECT)
        .eq('company_id', companyId)
        .eq('document_type', 'invoice')
        .not('invoice_number', 'is', null)
        .ilike('customer.name', needle.pattern)
        .order('invoice_date', { ascending: false })
        .limit(RECORD_HITS_PER_GROUP),
    )
  }

  const [byNumber, byCustomer, settings] = await Promise.all([
    numberRows,
    customerRows,
    supabase.from('company_settings').select('ore_rounding').eq('company_id', companyId).maybeSingle(),
  ])
  if (settings.error) throw dbError(settings.error, 'record search read failed')
  const company = { ore_rounding: (settings.data as { ore_rounding: boolean | null } | null)?.ore_rounding ?? true }

  const found = uniqueById([
    ...byNumber.filter((row) => invoiceNumberMatches(row.invoice_number, needle)),
    ...byCustomer,
  ])
  return found.map((invoice) => {
    const shown = getDisplayTotal(
      { ...invoice, total: Number(invoice.total), currency: invoice.currency ?? 'SEK' },
      company,
    )
    return {
      kind: 'invoice' as const,
      id: invoice.id,
      title: joinParts([invoice.invoice_number, invoice.customer?.name]),
      subtitle: joinParts([formatDate(invoice.invoice_date), formatCurrency(shown.displayed, invoice.currency)]),
      href: recordHref('invoice', invoice.id),
    }
  })
}

// ── Leverantörsfakturor ──────────────────────────────────────────────

async function searchSupplierInvoices(
  supabase: SupabaseDataClient,
  companyId: string,
  needle: RecordSearchNeedle,
): Promise<RecordHit[]> {
  // A number read needs a digit to look for; a name read a letter.
  if (!needle.hasDigit && !needle.hasLetter) return []
  let numberRows: Promise<SupplierInvoiceRow[]> = Promise.resolve([])
  if (needle.hasDigit) {
    let numberQuery = supabase.from('supplier_invoices').select(SUPPLIER_INVOICE_SELECT).eq('company_id', companyId)
    // Digits only are safe in the filter list as they are.
    numberQuery = needle.digits
      ? numberQuery.or(
          [
            `supplier_invoice_number.ilike.%${needle.digits}%`,
            `fortnox_number.ilike.%${needle.digits}%`,
            `payment_reference.ilike.%${needle.digits}%`,
            ...(needle.voucher && !needle.voucher.series ? [`arrival_number.eq.${needle.voucher.number}`] : []),
          ].join(','),
        )
      : numberQuery.ilike('supplier_invoice_number', needle.pattern)
    numberRows = rowsOf<SupplierInvoiceRow>(numberQuery.order('invoice_date', { ascending: false }).limit(FETCH_LIMIT))
  }
  const supplierRows: Promise<SupplierInvoiceRow[]> = needle.hasLetter
    ? rowsOf<SupplierInvoiceRow>(
        supabase
          .from('supplier_invoices')
          .select(SUPPLIER_INVOICE_BY_SUPPLIER_SELECT)
          .eq('company_id', companyId)
          .ilike('supplier.name', needle.pattern)
          .order('invoice_date', { ascending: false })
          .limit(RECORD_HITS_PER_GROUP),
      )
    : Promise.resolve([])

  const [byNumber, bySupplier] = await Promise.all([numberRows, supplierRows])
  // What the supplier invoice list's search finds, and nothing else.
  const found = uniqueById([...byNumber, ...bySupplier]).filter(
    (row) => supplierInvoiceMatchesSearch(row, needle.text) !== null,
  )

  return found.map((invoice) => {
    const { toPay } = supplierInvoiceDisplayFigures({
      total: Number(invoice.total),
      currency: invoice.currency ?? 'SEK',
      ore_rounding: invoice.ore_rounding,
    })
    return {
      kind: 'supplier_invoice' as const,
      id: invoice.id,
      title:
        joinParts([invoice.supplier_invoice_number, invoice.supplier?.name]) ||
        (invoice.arrival_number !== null ? String(invoice.arrival_number) : ''),
      subtitle: joinParts([formatDate(invoice.invoice_date), formatCurrency(toPay, invoice.currency)]),
      href: recordHref('supplier_invoice', invoice.id),
    }
  })
}

// ── Kunder och leverantörer ──────────────────────────────────────────

async function searchCustomers(
  supabase: SupabaseDataClient,
  companyId: string,
  needle: RecordSearchNeedle,
): Promise<RecordHit[]> {
  if (!needle.orgKey && !needle.hasLetter) return []
  let query = supabase.from('customers').select('id, name, org_number').eq('company_id', companyId).is('archived_at', null)
  query = needle.orgKey ? query.in('org_number', orgNumberSpellings(needle.orgKey)) : query.ilike('name', needle.pattern)
  const rows = await rowsOf<PartyRow>(query.order('name', { ascending: true }).limit(FETCH_LIMIT))
  return rows.map((party) => partyHit('customer', party))
}

async function searchSuppliers(
  supabase: SupabaseDataClient,
  companyId: string,
  needle: RecordSearchNeedle,
): Promise<RecordHit[]> {
  if (!needle.orgKey && !needle.hasLetter) return []
  let query = supabase.from('suppliers').select('id, name, org_number').eq('company_id', companyId).is('archived_at', null)
  query = needle.orgKey ? query.in('org_number', orgNumberSpellings(needle.orgKey)) : query.ilike('name', needle.pattern)
  const rows = await rowsOf<PartyRow>(query.order('name', { ascending: true }).limit(FETCH_LIMIT))
  return rows.map((party) => partyHit('supplier', party))
}

// ── Dokument ─────────────────────────────────────────────────────────

/** A row of search_documents_by_reading. */
interface DocumentRow {
  id: string
  file_name: string
  created_at: string
  doc_type: string | null
  journal_entry_id: string | null
  supplier_name: string | null
  invoice_number: string | null
  invoice_date: string | null
  total: number | string | null
  currency: string | null
}

async function searchDocuments(
  supabase: SupabaseDataClient,
  companyId: string,
  needle: RecordSearchNeedle,
): Promise<RecordHit[]> {
  const pattern = needle.text.length >= DOCUMENT_WORD_MIN_LENGTH ? needle.pattern : null
  if (pattern === null && needle.amount === null) return []
  const rows = await rowsOf<DocumentRow>(
    supabase.rpc('search_documents_by_reading', {
      p_company_id: companyId,
      p_pattern: pattern,
      p_amount: needle.amount,
      p_limit: FETCH_LIMIT,
    }),
  )
  // The word's hits and the amount's come apart: each document once, newest first.
  const found = uniqueById(rows).sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0))
  if (found.length === 0) return []
  const places = await readDocumentPlaces(supabase, companyId, found, placeLinksFor(companyId))

  const typed = needle.text.toLowerCase()
  return found.flatMap((doc) => {
    const place = places.get(doc.id)
    // A document the company has no page for here (Dokument while that section is hidden) is not offered.
    if (!place?.href) return []
    const total = doc.total === null ? null : Number(doc.total)
    const read = {
      supplier: { name: doc.supplier_name },
      invoice: { invoiceNumber: doc.invoice_number, invoiceDate: doc.invoice_date, currency: doc.currency },
      totals: { total },
    }
    const typedTitle = documentTitle({ docType: doc.doc_type, fileName: doc.file_name, payload: underlagPayload(read, doc.doc_type) })
    // A document not typed yet is titled by its file name: the seller read off it says more.
    const title = typedTitle === fileStem(doc.file_name) ? joinParts([doc.supplier_name, doc.invoice_number]) || typedTitle : typedTitle
    return [
      {
        kind: 'document' as const,
        id: doc.id,
        // Found by its file name: the name that was typed, not the title read off it.
        title: !title.toLowerCase().includes(typed) && doc.file_name.toLowerCase().includes(typed) ? doc.file_name : title,
        subtitle:
          total !== null && Number.isFinite(total)
            ? formatCurrency(total, doc.currency ?? 'SEK')
            : formatDate(doc.invoice_date ?? doc.created_at.slice(0, 10)),
        href: place.href,
        place: { kind: place.kind, voucher: place.voucher },
      },
    ]
  })
}

function partyHit(kind: 'customer' | 'supplier', party: PartyRow): RecordHit {
  const orgNumber = party.org_number ? formatOrgNumberDisplay(party.org_number) : null
  return {
    kind,
    id: party.id,
    title: party.name ?? orgNumber ?? '',
    subtitle: orgNumber,
    href: recordHref(kind, party.id),
  }
}

export interface RecordSearchInput {
  /** What was typed, RECORD_SEARCH_MIN_LENGTH to RECORD_SEARCH_MAX_LENGTH characters. */
  q: string
  /** The kinds to read: the ones the person may open. */
  kinds: readonly RecordSearchKind[]
  /** The fiscal year the sidebar shows, or null for every year: it bounds the verifikat. */
  periodId: string | null
}

export interface RecordSearchResult {
  hits: RecordHit[]
  /** Kinds whose reads failed: left out of `hits`, for the caller to log. */
  failed: { kind: RecordSearchKind; error: unknown }[]
}

/**
 * The records `q` names in one company, at most RECORD_HITS_TOTAL, in the
 * palette's group order. A kind whose read fails is left out and reported in
 * `failed`, so one slow read does not empty the others.
 */
export async function searchRecords(
  supabase: SupabaseDataClient,
  companyId: string,
  input: RecordSearchInput,
): Promise<RecordSearchResult> {
  const needle = readRecordSearch(input.q)
  const read = (kind: RecordSearchKind): Promise<RecordHit[]> => {
    switch (kind) {
      case 'voucher':
        return searchVouchers(supabase, companyId, needle, input.periodId)
      case 'invoice':
        return searchInvoices(supabase, companyId, needle)
      case 'supplier_invoice':
        return searchSupplierInvoices(supabase, companyId, needle)
      case 'customer':
        return searchCustomers(supabase, companyId, needle)
      case 'supplier':
        return searchSuppliers(supabase, companyId, needle)
      case 'document':
        return searchDocuments(supabase, companyId, needle)
    }
  }

  const kinds = [...new Set(input.kinds)]
  const settled = await Promise.allSettled(kinds.map(read))
  const hits: RecordHit[] = []
  const failed: RecordSearchResult['failed'] = []
  settled.forEach((outcome, i) => {
    if (outcome.status === 'fulfilled') hits.push(...outcome.value)
    else failed.push({ kind: kinds[i], error: outcome.reason })
  })

  // Customers and suppliers share a group: one ranking over both, by name.
  const isParty = (hit: RecordHit) => hit.kind === 'customer' || hit.kind === 'supplier'
  const parties = rankByName(hits.filter(isParty), needle.text, (hit) => hit.title)
  return { hits: capRecordHits([...hits.filter((hit) => !isParty(hit)), ...parties]), failed }
}
