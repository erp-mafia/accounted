/**
 * The reads behind one affär's context bundle (./affar-context.ts), from a
 * bank row or an inbox item, through the links the app already keeps:
 *   - a bank row: the inbox items matched to it (matched_transaction_id) and
 *     the open ones whose match on arrival still proposes it
 *     (bank_match_transaction_id, readInboxBankMatch), its pinned document
 *     and the verifikat that book it (readTransactionWithVouchers);
 *   - an inbox item: its document, the bank row it is matched to or whose
 *     proposal still stands, its supplier invoice and its verifikat.
 *
 * Every section reads through the reader that already exists, and each is
 * best effort: a read that fails gives its section { status: 'unavailable' }
 * and never fails the bundle. Only the anchor itself must be read: an
 * unknown id, or another company's, answers null. Every query filters by
 * company_id (service-role doors have no RLS).
 *
 * Read only: no write, no model call, no bank check run here (the proposal on
 * an item is read as stored, never computed again).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { BookingProposal } from '@/lib/bookkeeping/proposal'
import { buildToBookRows, toBookRowDoor, type ToBookDocument, type ToBookSuggestionSources } from '@/lib/bookkeeping/to-book'
import { isMatchableInvoiceStatus, isMatchableSupplierInvoiceStatus } from '@/lib/bookkeeping/matchable-statuses'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { loadCounterLegTopology, type CounterLegTopology } from '@/lib/cash-accounts/service'
import { currentRegelverk, listFiscalYears, pickCurrentFiscalYear } from '@/lib/company/accounting-framework'
import { isEntityType, legalFormProfile, resolveCompanyEntityType } from '@/lib/company/entity-type'
import { loadGivenFactTexts } from '@/lib/agent-context/remembered-facts'
import { periodLockVerdict, resolvePeriodLockForDate } from '@/lib/core/bookkeeping/period-status'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { readInboxBankMatch, type BankMatch, type BankMatchItemRow } from '@/lib/documents/inbox-bank-match'
import { resolveInboxBookedState } from '@/lib/documents/inbox-item-actions'
import { INBOX_ITEM_DOCUMENT_HOLD, itemStage, whereInboxItemOpen, withDocumentHold, type DocumentHoldRow } from '@/lib/documents/inbox-item-state'
import { resolveInboxKind } from '@/lib/documents/inbox-kind'
import { isCompanyQuestionsEnabled } from '@/lib/env/company-questions-switch'
import { focusDecision, nothingRead } from '@/lib/inkorg/decision'
import { mailSenderOf, type InkorgItem } from '@/lib/inkorg/items'
import type { InboxPairing } from '@/lib/inkorg/pairs'
import { inkorgCompany } from '@/lib/inkorg/startable'
import { MAIL_SOURCES } from '@/lib/intake/arrival-display'
import { intakeSourceForInboxItem } from '@/lib/intake/sources'
import { UUID_RE } from '@/lib/invariants/uuid'
import { createLogger, type Logger } from '@/lib/logger'
import { loadCompanyCapabilities } from '@/lib/modules/capabilities'
import { readRecentRefusals } from '@/lib/pending-operations/recent-refusals'
import { listQuestions } from '@/lib/questions/list'
import type { CompanyQuestion } from '@/lib/questions/types'
import { bookedAs, loadBookingPrecedents, precedentProposal, type PrecedentBooking } from '@/lib/transactions/booking-precedent'
import { factsSpeakingOf, memoryAccountsFor, type MemoryFact } from '@/lib/transactions/memory-account'
import { loadOwnTransferProposals } from '@/lib/transactions/own-transfer'
import { readTransactionWithVouchers, type TransactionWithVouchers } from '@/lib/transactions/read-with-vouchers'
import { sellerCountry } from '@/lib/vat/seller-country'
import type { InboxChannelContext, InvoiceExtractionResult, Transaction } from '@/types'
import {
  AFFAR_MAX_DOCUMENTS,
  AFFAR_MAX_EARLIER,
  AFFAR_MAX_FACTS,
  AFFAR_MAX_LINES,
  completeAffarContext,
  type AffarAnchor,
  type AffarBankRow,
  type AffarCompany,
  type AffarContext,
  type AffarContextCore,
  type AffarCustomerInvoice,
  type AffarDocument,
  type AffarDocumentRole,
  type AffarEvidence,
  type AffarHowYouBook,
  type AffarQuestion,
  type AffarSection,
  type AffarSeller,
  type AffarState,
  type AffarSupplierInvoice,
  type AffarWhy,
} from './affar-context'
import { readInboxPairings } from './inbox-pairings'

const defaultLog = createLogger('operations.affar-context')

/** The inbox items read per link of a bank row (matched, proposed): a purchase has one or two. */
const ITEMS_PER_LINK = 5

/** The question list read to find the questions about the affär: all it holds (open, and ended in 90 days). */
const QUESTIONS_READ = 200

const VAT_RATES_SHOWN = 5

const ITEM_COLUMNS = `id, status, source, created_at, document_id, resend_email_id, channel_context, kind_hint, extracted_data, routed_to_arkiv_at, matched_supplier_id, matched_transaction_id, created_supplier_invoice_id, created_journal_entry_id, email_from, email_subject, email_received_at, error_message, bank_match_transaction_id, bank_match_basis, bank_match_evidence_level, bank_match_source_key, bank_match_no_match_reason, ${INBOX_ITEM_DOCUMENT_HOLD}`

/** An inbox item as read here, its document's hold applied (withDocumentHold). */
interface ItemRow extends BankMatchItemRow {
  id: string
  status: 'received' | 'processing' | 'error'
  source: string
  created_at: string
  document_id: string | null
  resend_email_id: string | null
  channel_context: InboxChannelContext | null
  kind_hint: string | null
  extracted_data: InvoiceExtractionResult | null
  routed_to_arkiv_at: string | null
  matched_transaction_id: string | null
  created_supplier_invoice_id: string | null
  created_journal_entry_id: string | null
  document_journal_entry_id: string | null
  email_from: string | null
  email_subject: string | null
  email_received_at: string | null
  error_message: string | null
}

interface DocumentRow {
  id: string
  file_name: string | null
  extracted_data: InvoiceExtractionResult | null
  upload_source: string | null
}

/** An item that belongs to the affär, with how, and the proposal that ties it to the bank row. */
interface LinkedItem {
  row: ItemRow
  role: AffarDocumentRole
  bankMatch: BankMatch | null
}

export interface LoadAffarContextOptions {
  /**
   * Read the company's recent refusals that name the counterparty. Only for a
   * caller that may list proposals (pending_operations:read), as the
   * briefing's recent_refusals.
   */
  includeRefusals?: boolean
  /** The Stockholm calendar day (yyyy-MM-dd) a due date and the precedent window are judged from. */
  today?: string
  log?: Pick<Logger, 'warn'>
}

const UNAVAILABLE = { status: 'unavailable' } as const

function reason(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** A section read: its answer, or unavailable (logged) when a read in it failed. */
async function section<T>(log: Pick<Logger, 'warn'>, name: string, read: () => Promise<T>): Promise<AffarSection<T>> {
  try {
    const data = await read()
    return { status: 'ok' as const, ...data }
  } catch (err) {
    log.warn('affär context: a section could not be read', { section: name, reason: reason(err) })
    return UNAVAILABLE
  }
}

/** A hint read inside a section, which the section does without, as the Inkorg does. */
async function hint<T>(log: Pick<Logger, 'warn'>, what: string, read: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await read()
  } catch (err) {
    log.warn('affär context: a hint could not be read', { what, reason: reason(err) })
    return fallback
  }
}

const isoDay = (value: unknown): string | null =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : null

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null)

const finite = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null)

function held(data: unknown): ItemRow {
  return withDocumentHold(data as ItemRow & DocumentHoldRow) as unknown as ItemRow
}

async function readItem(supabase: SupabaseClient, companyId: string, itemId: string): Promise<ItemRow | null> {
  const { data, error } = await supabase
    .from('invoice_inbox_items')
    .select(ITEM_COLUMNS)
    .eq('id', itemId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) throw new Error(`inbox item read failed: ${error.message}`)
  return data ? held(data) : null
}

/**
 * The items of a bank row: matched to it, then the open ones whose stored
 * proposal names it and still stands (readInboxBankMatch checks the row is
 * free and the item reads as it did). Throws on a failed read.
 */
async function readItemsOfBankRow(supabase: SupabaseClient, companyId: string, transactionId: string): Promise<LinkedItem[]> {
  const [matched, proposing] = await Promise.all([
    supabase
      .from('invoice_inbox_items')
      .select(ITEM_COLUMNS)
      .eq('company_id', companyId)
      .eq('matched_transaction_id', transactionId)
      .order('created_at', { ascending: true })
      .limit(ITEMS_PER_LINK),
    whereInboxItemOpen(
      supabase
        .from('invoice_inbox_items')
        .select(ITEM_COLUMNS)
        .eq('company_id', companyId)
        .eq('bank_match_transaction_id', transactionId),
    )
      .order('created_at', { ascending: true })
      .limit(ITEMS_PER_LINK),
  ])
  if (matched.error) throw new Error(`matched inbox items read failed: ${matched.error.message}`)
  if (proposing.error) throw new Error(`proposing inbox items read failed: ${proposing.error.message}`)
  const out: LinkedItem[] = ((matched.data ?? []) as unknown[]).map((data) => ({ row: held(data), role: 'matched' as const, bankMatch: null }))
  for (const data of (proposing.data ?? []) as unknown[]) {
    const row = held(data)
    if (out.some((item) => item.row.id === row.id)) continue
    const bankMatch = await readInboxBankMatch(supabase, companyId, row)
    if (bankMatch?.transaction_id === transactionId) out.push({ row, role: 'proposed', bankMatch })
  }
  return out
}

/** The reading of an item: its own, else its document's, as on every item read. */
function readingOf(item: ItemRow | null, document: DocumentRow | undefined): InvoiceExtractionResult | null {
  return item?.extracted_data ?? document?.extracted_data ?? null
}

function sellerOf(reading: InvoiceExtractionResult | null): AffarSeller | null {
  const supplier = reading?.supplier
  if (!supplier) return null
  const seller = {
    name: text(supplier.name),
    org_number: text(supplier.orgNumber),
    vat_number: text(supplier.vatNumber),
    address: text(supplier.address),
    iban: text(supplier.iban),
  }
  if (!Object.values(seller).some(Boolean)) return null
  const { country, region } = sellerCountry({
    vatNumber: seller.vat_number,
    iban: seller.iban,
    orgNumber: seller.org_number,
    address: seller.address,
  })
  return { ...seller, country, region }
}

function lineTexts(reading: InvoiceExtractionResult | null): string[] {
  const items = reading?.lineItems
  if (!Array.isArray(items)) return []
  return items.slice(0, AFFAR_MAX_LINES).flatMap((line) => {
    const description = text(line?.description)
    return description ? [description] : []
  })
}

function vatRates(reading: InvoiceExtractionResult | null): AffarDocument['vat_rates'] {
  const breakdown = reading?.vatBreakdown
  if (!Array.isArray(breakdown)) return []
  return breakdown.slice(0, VAT_RATES_SHOWN).flatMap((entry) => {
    const rate = finite(entry?.rate)
    const base = finite(entry?.base)
    const amount = finite(entry?.amount)
    return rate !== null && base !== null && amount !== null ? [{ rate, base, amount }] : []
  })
}

/** The item as the Inkorg's decision reads it (lib/inkorg/items.ts InkorgItem). */
function inkorgItemOf(
  item: ItemRow,
  reading: InvoiceExtractionResult | null,
  extra: { journalEntryId: string | null; underlag: InkorgItem['underlag_status'] } | undefined,
  bankMatch: BankMatch | null,
  pairing: InboxPairing | null,
): InkorgItem {
  return {
    id: item.id,
    status: item.status,
    source: item.source,
    created_at: item.created_at,
    channel_context: item.channel_context,
    document_id: item.document_id,
    extracted_data: reading,
    kind_hint: item.kind_hint,
    routed_to_arkiv_at: item.routed_to_arkiv_at,
    matched_transaction_id: item.matched_transaction_id,
    created_supplier_invoice_id: item.created_supplier_invoice_id,
    created_journal_entry_id: item.created_journal_entry_id,
    matched_transaction_journal_entry_id: extra?.journalEntryId ?? null,
    underlag_status: extra?.underlag ?? null,
    document_journal_entry_id: item.document_journal_entry_id,
    email_from: item.email_from,
    email_subject: item.email_subject,
    error_message: item.error_message,
    bank_match: bankMatch,
    pairing,
  }
}

function documentOf(
  item: ItemRow | null,
  role: AffarDocumentRole,
  document: DocumentRow | undefined,
  documentId: string | null,
  bankMatch: BankMatch | null,
  inkorgItem: InkorgItem | null,
): AffarDocument {
  const reading = readingOf(item, document)
  const door = item
    ? intakeSourceForInboxItem({
        source: item.source,
        channel_context: (item.channel_context ?? null) as { intake_source?: unknown; channel?: unknown } | null,
        document_upload_source: document?.upload_source ?? null,
        document_file_name: document?.file_name ?? null,
      })
    : null
  const mailed = item !== null && door !== null && MAIL_SOURCES.has(door)
  return {
    document_id: documentId,
    inbox_item_id: item?.id ?? null,
    role,
    kind: resolveInboxKind({ kind_hint: item?.kind_hint ?? null, extracted_data: reading }),
    file_name: document?.file_name ?? null,
    read: !nothingRead(reading),
    seller: sellerOf(reading),
    merchant_category: text(reading?.merchantCategory) && reading?.merchantCategory !== 'other' ? (reading?.merchantCategory ?? null) : null,
    document_date: text(reading?.invoice?.invoiceDate),
    due_date: text(reading?.invoice?.dueDate),
    invoice_number: text(reading?.invoice?.invoiceNumber),
    ocr: text(reading?.invoice?.paymentReference),
    currency: text(reading?.invoice?.currency),
    total: finite(reading?.totals?.total),
    vat_amount: finite(reading?.totals?.vatAmount),
    vat_rates: vatRates(reading),
    payment_method: text(reading?.payment?.method),
    card_last4: text(reading?.payment?.cardLast4),
    lines: lineTexts(reading),
    source: item
      ? {
          door,
          arrived_at: item.created_at,
          mail: mailed
            ? { sender: inkorgItem ? mailSenderOf(inkorgItem) : null, subject: item.email_subject, received_at: item.email_received_at }
            : null,
        }
      : null,
    bank_match: bankMatch,
  }
}

function bankRowOf(tx: TransactionWithVouchers): AffarBankRow {
  return {
    transaction_id: tx.transaction_id,
    date: tx.date,
    amount: tx.amount,
    currency: tx.currency,
    amount_sek: tx.amount_sek,
    bank_text: tx.original_description ?? tx.description,
    merchant_name: tx.merchant_name,
    reference: tx.reference,
    counterparty_account: tx.counterparty_iban ?? tx.counterparty_account,
    cash_account_id: tx.cash_account_id,
  }
}

/** The bank row as the transactions block's readers take one. */
function asTransaction(tx: TransactionWithVouchers): Transaction {
  return { ...tx, id: tx.transaction_id } as unknown as Transaction
}

/** The text a bank row's counterparty is known by, as the counterparty templates read it. */
function bankRowName(tx: TransactionWithVouchers): string | null {
  return text(tx.merchant_name) ?? text(tx.original_description) ?? text(tx.description)
}

/** The counterparty's names the affär knows: the bank row's, then each document's seller. */
function namesOf(tx: TransactionWithVouchers | null, documents: readonly AffarDocument[]): string[] {
  const names = [tx ? bankRowName(tx) : null, ...documents.map((doc) => doc.seller?.name ?? null)]
  return [...new Set(names.filter((name): name is string => !!name))]
}

/**
 * The row the counterparty's earlier bookings are read for when the affär has
 * no bank row: the purchase its document states (money out), named by its
 * seller. None for anything but a receipt or a supplier invoice.
 */
function documentPurchaseRow(itemId: string | null, doc: AffarDocument | null): Transaction | null {
  const seller = doc?.seller?.name ?? null
  if (!itemId || !doc || !seller || (doc.kind !== 'receipt' && doc.kind !== 'supplier_invoice')) return null
  return {
    id: `affar:${itemId}`,
    amount: -Math.abs(doc.total ?? 1),
    merchant_name: seller,
    original_description: null,
    description: seller,
  } as unknown as Transaction
}

/** The facts (or texts) that speak of any of the names, in their own order. */
function speakingOfAny<F extends MemoryFact>(names: readonly string[], facts: readonly F[]): F[] {
  const hit = new Set(names.flatMap((name) => factsSpeakingOf(name, facts).map((fact) => fact.id)))
  return facts.filter((fact) => hit.has(fact.id))
}

/** The answer to a question: the text written, else the option picked; null while open. */
function answerOf(question: CompanyQuestion): string | null {
  if (question.answer_text) return question.answer_text
  if (!question.answer_option) return null
  return question.options.find((option) => option.id === question.answer_option)?.label ?? question.answer_option
}

async function readSupplierInvoice(
  supabase: SupabaseClient,
  companyId: string,
  id: string,
  via: AffarSupplierInvoice['via'],
): Promise<AffarSupplierInvoice | null> {
  const { data, error } = await supabase
    .from('supplier_invoices')
    .select('id, supplier_invoice_number, status, remaining_amount, currency, due_date')
    .eq('id', id)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) throw new Error(`supplier invoice read failed: ${error.message}`)
  const row = data as { id: string; supplier_invoice_number: string | null; status: string | null; remaining_amount: unknown; currency: string | null; due_date: string | null } | null
  if (!row) return null
  const remaining = row.remaining_amount === null || row.remaining_amount === undefined ? null : Number(row.remaining_amount)
  return {
    supplier_invoice_id: row.id,
    number: row.supplier_invoice_number,
    status: row.status,
    remaining,
    currency: row.currency,
    due_date: row.due_date,
    open: isMatchableSupplierInvoiceStatus(row.status) && remaining !== null && remaining > 0,
    via,
  }
}

async function readCustomerInvoice(
  supabase: SupabaseClient,
  companyId: string,
  id: string,
  via: AffarCustomerInvoice['via'],
): Promise<AffarCustomerInvoice | null> {
  const { data, error } = await supabase
    .from('invoices')
    .select('id, invoice_number, status, remaining_amount, currency')
    .eq('id', id)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) throw new Error(`invoice read failed: ${error.message}`)
  const row = data as { id: string; invoice_number: string | null; status: string | null; remaining_amount: unknown; currency: string | null } | null
  if (!row) return null
  const remaining = row.remaining_amount === null || row.remaining_amount === undefined ? null : Number(row.remaining_amount)
  return {
    invoice_id: row.id,
    number: row.invoice_number,
    status: row.status,
    remaining,
    currency: row.currency,
    open: isMatchableInvoiceStatus(row.status) && remaining !== null && remaining > 0,
    via,
  }
}

type EntryRow = { id: string; voucher_series: string | null; voucher_number: number | null; entry_date: string | null; status: string | null }

async function readEntries(supabase: SupabaseClient, companyId: string, ids: readonly string[]): Promise<EntryRow[]> {
  if (ids.length === 0) return []
  const { data, error } = await supabase
    .from('journal_entries')
    .select('id, voucher_series, voucher_number, entry_date, status')
    .eq('company_id', companyId)
    .in('id', [...ids])
  if (error) throw new Error(`journal entries read failed: ${error.message}`)
  return (data ?? []) as EntryRow[]
}

/**
 * One affär's context bundle, or null when the anchor is not one of the
 * company's records. Throws only when the anchor itself cannot be read.
 */
export async function loadAffarContext(
  supabase: SupabaseClient,
  companyId: string,
  anchor: AffarAnchor,
  options: LoadAffarContextOptions = {},
): Promise<AffarContext | null> {
  const log = options.log ?? defaultLog
  const today = options.today ?? todayIsoStockholm()

  // ---------------------------------------------------------------- anchor
  let tx: TransactionWithVouchers | null = null
  let anchorItem: ItemRow | null = null
  if ('transactionId' in anchor) {
    if (!UUID_RE.test(anchor.transactionId)) return null
    tx = await readTransactionWithVouchers(supabase, companyId, anchor.transactionId)
    if (!tx) return null
  } else {
    if (!UUID_RE.test(anchor.inboxItemId)) return null
    anchorItem = await readItem(supabase, companyId, anchor.inboxItemId)
    if (!anchorItem) return null
  }

  // ------------------------------------------------- the records linked to it
  // Whether every link could be read: without them the documents and Att
  // bokföra's row would be judged on half the picture, so neither is told.
  let linksRead = true
  let items: LinkedItem[] = []
  if (tx) {
    try {
      items = await readItemsOfBankRow(supabase, companyId, tx.transaction_id)
    } catch (err) {
      log.warn('affär context: the bank row\'s inbox items could not be read', { reason: reason(err) })
      linksRead = false
    }
  } else if (anchorItem) {
    const bankMatch = anchorItem.matched_transaction_id
      ? null
      : await hint(log, 'the stored bank match', () => readInboxBankMatch(supabase, companyId, anchorItem as ItemRow), null)
    items = [{ row: anchorItem, role: 'anchor', bankMatch }]
    const transactionId = anchorItem.matched_transaction_id ?? bankMatch?.transaction_id ?? null
    if (transactionId) {
      try {
        tx = await readTransactionWithVouchers(supabase, companyId, transactionId)
      } catch (err) {
        log.warn('affär context: the item\'s bank row could not be read', { reason: reason(err) })
        linksRead = false
      }
    }
  }

  const bank: TransactionWithVouchers | null = tx

  // Every document: the items', then the bank row's pin and its verifikat's.
  const wanted: Array<{ item: LinkedItem | null; documentId: string | null; role: AffarDocumentRole }> = items.map((item) => ({
    item,
    documentId: item.row.document_id,
    role: item.role,
  }))
  for (const doc of bank?.documents ?? []) {
    if (wanted.some((w) => w.documentId === doc.document_id)) continue
    wanted.push({ item: null, documentId: doc.document_id, role: doc.pinned_to_transaction ? 'pinned' : 'on_verifikat' })
  }
  const shown = wanted.slice(0, AFFAR_MAX_DOCUMENTS)
  const documentIds = [...new Set(shown.flatMap((w) => (w.documentId ? [w.documentId] : [])))]
  let documentRows = new Map<string, DocumentRow>()
  if (linksRead && documentIds.length > 0) {
    const { data, error } = await supabase
      .from('document_attachments')
      .select('id, file_name, extracted_data, upload_source')
      .eq('company_id', companyId)
      .in('id', documentIds)
    if (error) {
      log.warn('affär context: the documents could not be read', { reason: error.message })
      linksRead = false
    } else {
      documentRows = new Map(((data ?? []) as DocumentRow[]).map((row) => [row.id, row]))
    }
  }

  // The item the Inkorg asks about: the anchor, else the first matched, else the first proposing.
  const primary = items.find((item) => item.role === 'anchor') ?? items.find((item) => item.role === 'matched') ?? items[0] ?? null

  // ------------------------------------------------------------- company facts
  const settingsRead = (async () => {
    const { data, error } = await supabase
      .from('company_settings')
      .select('entity_type, accounting_method, vat_registered, moms_period')
      .eq('company_id', companyId)
      .maybeSingle()
    if (error) throw new Error(`company settings read failed: ${error.message}`)
    return (data ?? null) as { entity_type: string | null; accounting_method: string | null; vat_registered: boolean | null; moms_period: string | null } | null
  })()
  // Read once; each section that needs it waits on it, and logs or fails with its error there.
  void settingsRead.catch(() => undefined) // the sections below handle the error, this only marks it handled

  // ---------------------------------------------------------- the Inkorg item
  const primaryEnrichment = primary
    ? await (async () => {
        const reading = readingOf(primary.row, primary.row.document_id ? documentRows.get(primary.row.document_id) : undefined)
        const [booked, pairing, capabilities, settings] = await Promise.all([
          resolveInboxBookedState(supabase, companyId, [primary.row]).then((map) => map.get(primary.row.id)),
          hint(log, 'the pairing', async () => (await readInboxPairings(supabase, companyId, [primary.row], { readDeliveries: true })).get(primary.row.id) ?? null, null),
          hint(log, 'the package switches', () => loadCompanyCapabilities(supabase, companyId, { obligations: false }), null),
          hint(log, 'the company settings', () => settingsRead, null),
        ])
        const { startable } = inkorgCompany(capabilities, { entityType: settings?.entity_type ?? null, accountingMethod: settings?.accounting_method ?? null })
        const inkorgItem = inkorgItemOf(primary.row, reading, booked, primary.bankMatch, pairing)
        return { inkorgItem, decision: focusDecision(inkorgItem, { bankMatch: primary.bankMatch, startable, today }) }
      })().catch((err: unknown) => {
        log.warn('affär context: the Inkorg decision could not be made', { reason: reason(err) })
        return null
      })
    : null

  // ---------------------------------------------------------------- evidence
  const evidence: AffarSection<AffarEvidence> = linksRead
    ? {
        status: 'ok',
        bank_row: bank ? bankRowOf(bank) : null,
        documents: shown.map((w) =>
          documentOf(
            w.item?.row ?? null,
            w.role,
            w.documentId ? documentRows.get(w.documentId) : undefined,
            w.documentId,
            w.item?.bankMatch ?? null,
            w.item && w.item === primary ? (primaryEnrichment?.inkorgItem ?? null) : null,
          ),
        ),
      }
    : UNAVAILABLE
  const documents = evidence.status === 'ok' ? evidence.documents : []
  const primaryDocument = documents.find((doc) => doc.inbox_item_id === primary?.row.id) ?? documents[0] ?? null

  const date = bank?.date ?? isoDay(primaryDocument?.document_date) ?? isoDay(anchorItem?.created_at) ?? null
  const counterparty = (bank ? bankRowName(bank) : null) ?? documents.find((doc) => doc.seller?.name)?.seller?.name ?? null
  const names = namesOf(bank, documents)

  // ------------------------------------------------------------- the sections
  const companyRead = section<AffarCompany>(log, 'company', async () => {
    const settings = await settingsRead
    const entityType = await resolveCompanyEntityType(supabase, companyId, settings?.entity_type)
    const day = date ?? today
    const [framework, years] = await Promise.all([
      currentRegelverk(supabase, companyId, entityType, day),
      listFiscalYears(supabase, companyId),
    ])
    const year = pickCurrentFiscalYear(years, day)
    return {
      entity_type: entityType,
      legal_form: legalFormProfile(entityType).label,
      vat_registered: settings ? settings.vat_registered ?? false : null,
      moms_period: settings?.moms_period ?? null,
      accounting_method: settings?.accounting_method ?? null,
      accounting_framework: framework,
      fiscal_year: year
        ? {
            fiscal_period_id: year.id,
            period_start: year.period_start,
            period_end: year.period_end,
            status: periodLockVerdict(day, null, year).status.status,
            holds_date: year.period_start <= day && day <= year.period_end,
          }
        : null,
    }
  })

  const howRead = section<AffarHowYouBook>(log, 'how_you_book', async () => {
    const settings = await hint(log, 'the company settings', () => settingsRead, null)
    const entityType = isEntityType(settings?.entity_type) ? settings.entity_type : undefined
    // The row the precedents are read for: the bank row, else the purchase its
    // document states (money out), named by its seller.
    const asked: Transaction | null = bank ? asTransaction(bank) : documentPurchaseRow(primary?.row.id ?? null, primaryDocument)
    const [bookings, facts] = await Promise.all([
      asked ? loadBookingPrecedents(supabase, companyId, [asked], today).then((map) => map.get(asked.id) ?? []) : Promise.resolve([] as PrecedentBooking[]),
      loadGivenFactTexts(supabase, companyId),
    ])
    const savedAccount = bank ? ((await memoryAccountsFor(supabase, companyId, [asTransaction(bank)], facts)).get(bank.transaction_id) ?? null) : null
    const lastTime = asked ? precedentProposal(asked, bookings, entityType) : null
    const booking = lastTime?.booking ?? null
    const lastBooking = booking?.kind === 'account' ? booking : null
    return {
      as_last_time: lastBooking ? { account: lastBooking.account, vat_treatment: lastBooking.vat_treatment, seen_count: lastTime?.seen_count ?? 1 } : null,
      earlier: bookings.slice(0, AFFAR_MAX_EARLIER).map((earlier) => {
        const as = bookedAs(earlier)
        return {
          transaction_id: earlier.transaction_id,
          journal_entry_id: earlier.journal_entry_id,
          date: earlier.date,
          amount: Number(earlier.amount),
          account: as?.account ?? null,
          vat_treatment: as?.vat_treatment ?? null,
        }
      }),
      saved_account: savedAccount ? { account: savedAccount.account, account_name: savedAccount.account_name, fact_ids: savedAccount.fact_ids } : null,
      facts: speakingOfAny(names, facts)
        .slice(0, AFFAR_MAX_FACTS)
        .map((fact) => ({ fact_id: fact.id, content: fact.content })),
    }
  })

  const stateRead = section<AffarState>(log, 'state', async () => {
    // Without the Inkorg's read of the item, whether it is booked is not known.
    if (primary && !primaryEnrichment) throw new Error('the inbox item\'s state could not be read')
    const row = primary?.row ?? null
    const entryIds = bank
      ? []
      : [
          ...new Set(
            [
              row?.created_journal_entry_id ?? null,
              row?.document_journal_entry_id ?? null,
              primaryEnrichment?.inkorgItem.matched_transaction_journal_entry_id ?? null,
            ].filter((id): id is string => !!id),
          ),
        ]
    const supplierInvoiceRef: { id: string; via: AffarSupplierInvoice['via'] } | null = row?.created_supplier_invoice_id
      ? { id: row.created_supplier_invoice_id, via: 'document' }
      : bank?.supplier_invoice_id
        ? { id: bank.supplier_invoice_id, via: 'bank_row' }
        : bank?.potential_supplier_invoice_id
          ? { id: bank.potential_supplier_invoice_id, via: 'bank_row' }
          : null
    const customerInvoiceRef: { id: string; via: AffarCustomerInvoice['via'] } | null = bank?.invoice_id
      ? { id: bank.invoice_id, via: 'matched' }
      : bank?.potential_invoice_id
        ? { id: bank.potential_invoice_id, via: 'proposed' }
        : null
    const suggestedEntryId = bank && !bank.booked ? bank.potential_journal_entry_id : null

    let topologyRead: Promise<CounterLegTopology | null> | undefined
    const readTopology = () => (topologyRead ??= loadCounterLegTopology(supabase, companyId))
    const [entries, supplierInvoice, customerInvoice, suggestedEntries, transfers, period] = await Promise.all([
      readEntries(supabase, companyId, entryIds),
      supplierInvoiceRef ? readSupplierInvoice(supabase, companyId, supplierInvoiceRef.id, supplierInvoiceRef.via) : Promise.resolve(null),
      customerInvoiceRef ? readCustomerInvoice(supabase, companyId, customerInvoiceRef.id, customerInvoiceRef.via) : Promise.resolve(null),
      suggestedEntryId ? readEntries(supabase, companyId, [suggestedEntryId]) : Promise.resolve([] as EntryRow[]),
      bank && !bank.booked
        ? loadOwnTransferProposals(supabase, companyId, [asTransaction(bank)], {
            readTopology,
            // No payout (clearing) proposals: their proposers are a composition
            // seam (lib/composition/clearing-proposals.ts) only the recorded
            // files may import (lib/modules/__tests__/boundary.test.ts). A
            // partner row a payout proposal leads may then read as the other
            // side of a transfer here; the pair is a hint, and the booking
            // proposes it only after its own check.
            clearingsOf: async () => new Map<string, BookingProposal>(),
          })
        : Promise.resolve(new Map<string, BookingProposal>()),
      date ? resolvePeriodLockForDate(supabase, companyId, date) : Promise.resolve(null),
    ])
    const transfer = bank ? (transfers.get(bank.transaction_id)?.transfer_pair ?? null) : null

    // Att bokföra's row for the bank row: the documents that look paid by it,
    // and the matches it already has, as its list builds them.
    let toBook: AffarState['to_book'] = null
    if (bank && linksRead) {
      const found: ToBookDocument[] = items
        .filter((item) => item.role === 'proposed')
        .map((item) => {
          const doc = documents.find((d) => d.inbox_item_id === item.row.id)
          return {
            id: item.row.id,
            name: doc?.seller?.name ?? item.row.email_subject ?? '',
            date: doc?.document_date ?? isoDay(item.row.created_at),
            amount: doc?.total ?? null,
            currency: doc?.currency ?? null,
            bankMatchTransactionId: bank.transaction_id,
            kind: doc?.kind ?? null,
          }
        })
      const suggestions: ToBookSuggestionSources = {
        invoices:
          customerInvoice?.via === 'proposed' && customerInvoice.open && !bank.invoice_id
            ? new Map([[bank.transaction_id, { number: customerInvoice.number }]])
            : undefined,
        supplierInvoices:
          supplierInvoice?.via === 'bank_row' && supplierInvoice.open && !bank.supplier_invoice_id
            ? new Map([[bank.transaction_id, { number: supplierInvoice.number }]])
            : undefined,
        vouchers: suggestedEntries.some((entry) => entry.status === 'posted')
          ? new Map([[bank.transaction_id, { journalEntryId: suggestedEntries[0].id, voucher: formatVoucher(suggestedEntries[0]) }]])
          : undefined,
      }
      const [bankRow] = buildToBookRows(
        [
          {
            id: bank.transaction_id,
            date: bank.date ?? '',
            description: bank.description ?? '',
            amount: bank.amount ?? 0,
            currency: bank.currency,
            cash_account_id: bank.cash_account_id,
            document_id: bank.document_id,
            merchant_name: bank.merchant_name,
            is_business: bank.is_business,
            journal_entry_id: bank.journal_entry_id,
            is_ignored: bank.is_ignored,
            invoice_id: bank.invoice_id,
            supplier_invoice_id: bank.supplier_invoice_id,
          },
        ],
        found,
        [],
        suggestions,
      ).filter((r) => r.kind === 'bank')
      if (bankRow) toBook = { transaction_id: bank.transaction_id, underlag: bankRow.underlag, suggestion: bankRow.suggestion, door: toBookRowDoor(bankRow) }
    }

    const decision = primaryEnrichment?.decision ?? null
    const stage = primaryEnrichment ? itemStage(primaryEnrichment.inkorgItem) : null
    const verifikat = bank
      ? bank.verifikat.map((v) => ({ journal_entry_id: v.journal_entry_id, voucher: v.voucher, entry_date: v.entry_date, status: v.status }))
      : entries.map((e) => ({ journal_entry_id: e.id, voucher: formatVoucher(e), entry_date: e.entry_date, status: e.status }))
    return {
      booked: bank ? bank.booked : stage === 'booked',
      verifikat,
      linked_documents: bank ? bank.documents.length : 0,
      own_transfer: transfer,
      supplier_invoice: supplierInvoice,
      customer_invoice: customerInvoice,
      period: period
        ? { status: period.status.status, lock_date: period.status.lock_date, layer: period.layer, lookup_failed: period.status.lookup_failed === true }
        : null,
      inkorg:
        primary && decision && stage
          ? { inbox_item_id: primary.row.id, stage, question: decision.question, actions: decision.actions, quiet_actions: decision.quietActions }
          : null,
      to_book: toBook,
    }
  })

  const whyRead = section<AffarWhy>(log, 'why', async () => {
    if (!isCompanyQuestionsEnabled(companyId)) return { questions: [] }
    const cited = new Set<string>([
      ...(bank ? [`transaction:${bank.transaction_id}`] : []),
      ...documents.flatMap((doc) => (doc.document_id ? [`document:${doc.document_id}`] : [])),
      ...(bank?.verifikat ?? []).map((v) => `journal_entry:${v.journal_entry_id}`),
      ...(primary?.row.created_journal_entry_id ? [`journal_entry:${primary.row.created_journal_entry_id}`] : []),
      ...(primary?.row.created_supplier_invoice_id ? [`supplier_invoice:${primary.row.created_supplier_invoice_id}`] : []),
      ...(bank?.supplier_invoice_id ? [`supplier_invoice:${bank.supplier_invoice_id}`] : []),
      ...(bank?.invoice_id ? [`invoice:${bank.invoice_id}`] : []),
    ])
    const questions = await listQuestions(supabase, companyId, { limit: QUESTIONS_READ })
    const about: AffarQuestion[] = questions
      .filter((q) => q.evidence.some((ref) => cited.has(`${ref.kind}:${ref.id}`)))
      .map((q) => ({ question_id: q.question_id, status: q.status, question: q.question, answer: answerOf(q), answered_at: q.answered_at }))
    return { questions: about }
  })

  // Refusals: only for a caller that may read them, and only those that name
  // the counterparty, by the same rule a saved fact is read by. Without a
  // name there is nothing to match, and the section is left out.
  const refusalsRead =
    options.includeRefusals && names.length > 0
      ? section(log, 'refusals', async () => {
          const refusals = await readRecentRefusals(supabase, companyId, today)
          const texts = refusals.map((refusal, i) => ({ id: String(i), content: `${refusal.title ?? ''} ${refusal.reason}` }))
          const kept = new Set(speakingOfAny(names, texts).map((t) => Number(t.id)))
          return { items: refusals.filter((_, i) => kept.has(i)) }
        })
      : null

  const [company, howYouBook, state, why, refusals] = await Promise.all([companyRead, howRead, stateRead, whyRead, refusalsRead])

  const core: AffarContextCore = {
    anchor: 'transactionId' in anchor ? { transaction_id: anchor.transactionId } : { inbox_item_id: anchor.inboxItemId },
    date,
    counterparty,
    transaction_id: bank?.transaction_id ?? null,
    inbox_item_ids: items.map((item) => item.row.id),
    evidence,
    company,
    how_you_book: howYouBook,
    why,
    state,
    ...(refusals ? { refusals } : {}),
  }
  return completeAffarContext(core)
}
