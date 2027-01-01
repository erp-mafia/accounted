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
 * The decisions are the app's own, fed what the app feeds them:
 *   - the Inkorg's (focusDecision) with what the focus view passes it (the
 *     package switches, the payment accounts, the companion receipt, the same
 *     file on a verifikat, whether the company can read documents);
 *   - Att bokföra's (buildToBookRows, toBookRowDoor) with the documents its
 *     list holds for the row (Behöver dig, a proposal at a level that pairs
 *     on the row) and the matches its list reads (the invoices, ROT/RUT, the
 *     utlägg, the salary runs, the verifikat, the imported ledger).
 * A read that decides one of them and fails, or that the key may not make,
 * leaves that decision out (state.undecided): the bundle then says the next
 * step is unknown rather than guess. A set of ROT/RUT begäran a payment may
 * settle is decided over every open row of the company at once; it is not
 * reproduced for one row, and such a row's next step is unknown.
 *
 * Read only: no write, no model call, no bank check run here (the proposal on
 * an item is read as stored, never computed again).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { loadGivenFactTexts } from '@/lib/agent-context/remembered-facts'
import { isKronorCurrency } from '@/lib/bookkeeping/currency-utils'
import { isMatchableInvoiceStatus, isMatchableSupplierInvoiceStatus } from '@/lib/bookkeeping/matchable-statuses'
import type { BookingProposal } from '@/lib/bookkeeping/proposal'
import { buildToBookRows, toBookRowDoor, type ToBookDocument, type ToBookSuggestionSources } from '@/lib/bookkeeping/to-book'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { loadCounterLegTopology, type CounterLegTopology } from '@/lib/cash-accounts/service'
import { currentRegelverk, listFiscalYears, pickCurrentFiscalYear } from '@/lib/company/accounting-framework'
import { legalFormProfile, resolveCompanyEntityType } from '@/lib/company/entity-type'
import { periodLockVerdict, resolvePeriodLockForDate } from '@/lib/core/bookkeeping/period-status'
import { SALARY_PAYOUT_WINDOW_DAYS } from '@/lib/dates/debit-window'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { pairsOnBankRow, readInboxBankMatch, type BankMatch, type BankMatchItemRow } from '@/lib/documents/inbox-bank-match'
import { resolveInboxBookedState } from '@/lib/documents/inbox-item-actions'
import { INBOX_ITEM_DOCUMENT_HOLD, itemStage, whereInboxItemOpen, withDocumentHold, type DocumentHoldRow } from '@/lib/documents/inbox-item-state'
import { resolveInboxKind } from '@/lib/documents/inbox-kind'
import { getCompanyEntitlements } from '@/lib/entitlements/has-capability'
import { CAPABILITY } from '@/lib/entitlements/keys'
import { isCompanyQuestionsEnabled } from '@/lib/env/company-questions-switch'
import { groupExpenseClaimsByPerson, matchTransactionsToExpensePayouts } from '@/lib/expenses/expense-payout-candidates'
import { focusDecision, nothingRead } from '@/lib/inkorg/decision'
import { mailSenderOf, queueFor, type InkorgItem } from '@/lib/inkorg/items'
import type { InboxPairing } from '@/lib/inkorg/pairs'
import { readInkorgPaymentAccounts } from '@/lib/inkorg/payment-accounts-read'
import type { PurchaseOnEntry } from '@/lib/inkorg/purchase-on-entry'
import { readSameFileOnEntry, type SameFileOnEntry } from '@/lib/inkorg/same-file'
import { inkorgCompany } from '@/lib/inkorg/startable'
import { MAIL_SOURCES } from '@/lib/intake/arrival-display'
import { intakeSourceForInboxItem } from '@/lib/intake/sources'
import { UUID_RE } from '@/lib/invariants/uuid'
import { detectExplainingVoucherSets } from '@/lib/invoices/duplicate-payment-detection'
import { loadOpenRotRutPayoutRequests } from '@/lib/invoices/open-rot-rut-payout-requests'
import { createLogger, type Logger } from '@/lib/logger'
import { loadCompanyCapabilities } from '@/lib/modules/capabilities'
import { packageForModule } from '@/lib/modules/packages'
import { readRecentRefusals } from '@/lib/pending-operations/recent-refusals'
import { listQuestions } from '@/lib/questions/list'
import type { CompanyQuestion } from '@/lib/questions/types'
import { listExpenseClaimsAwaitingPayout } from '@/lib/salary/expense-claim-payout-state'
import { releasedEntries } from '@/lib/supplier-invoices/released-underlag'
import { bookedAs, loadBookingPrecedents, precedentProposal, type PrecedentBooking } from '@/lib/transactions/booking-precedent'
import { factsSpeakingOf, memoryAccountsFor, type MemoryFact } from '@/lib/transactions/memory-account'
import { fetchMigrationCoverageEnd, fetchOpenPreMigrationRows } from '@/lib/transactions/migration-coverage'
import { loadOwnTransferProposals } from '@/lib/transactions/own-transfer'
import { readTransactionWithVouchers, type TransactionWithVouchers } from '@/lib/transactions/read-with-vouchers'
import { findSalaryRunPayouts, salaryRunHref } from '@/lib/transactions/salary-run-payouts'
import { readBankLegHolders } from '@/lib/transactions/voucher-bank-leg'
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
  type AffarPeriod,
  type AffarQuestion,
  type AffarSavedFacts,
  type AffarSection,
  type AffarSeller,
  type AffarState,
  type AffarSupplierInvoice,
  type AffarUnknownReason,
  type AffarWhy,
} from './affar-context'
import { readInboxPairings } from './inbox-pairings'
import { readPurchaseOnEntry } from './inbox-purchase-on-entry'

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

/**
 * What the caller's key may read, part by part (a key's scopes; MCP
 * gnubok_get_affar_context). A part it may not read is left out and never
 * read; where it decides the next step, the step is unknown.
 */
export interface AffarReadable {
  /** The company's saved facts (agent_memory): agent:read. */
  facts: boolean
  /** The questions put to the company: agent:read. */
  questions: boolean
  /** Supplier invoices: suppliers:read. */
  supplierInvoices: boolean
  /** Customer invoices: invoices:read. */
  customerInvoices: boolean
  /** Refused proposals: pending_operations:read, as in the briefing. */
  refusals: boolean
  /** The company's settings (legal form, VAT, method, regelverk): companies:read, as gnubok_get_company_settings. */
  company: boolean
  /** The fiscal year and the period verdict: reports:read, as gnubok_list_fiscal_periods. */
  periods: boolean
  /** The utlägg a row repays, and who is owed: suppliers:read, as gnubok_list_expense_claims. */
  expenseClaims: boolean
  /** The salary run a row pays out: payroll:read, as gnubok_get_salary_run. */
  payroll: boolean
  /**
   * The inbox's documents and the Inkorg's decision: false for a company
   * whose package leaves the inbox out (as tools/list leaves out the inbox
   * tools). The items are still read, unseen, for Att bokföra's row, which
   * holds them whatever the package.
   */
  inbox: boolean
}

/** Everything but the refusals, which a caller always asks for itself. */
export const AFFAR_READABLE_DEFAULT: AffarReadable = Object.freeze({
  inbox: true,
  company: true,
  periods: true,
  expenseClaims: true,
  payroll: true,
  facts: true,
  questions: true,
  supplierInvoices: true,
  customerInvoices: true,
  refusals: false,
})

export interface LoadAffarContextOptions {
  readable?: Partial<AffarReadable>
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

/** A read whose failure the app itself treats as the fallback (the page's own catch), logged. */
async function hint<T>(log: Pick<Logger, 'warn'>, what: string, read: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await read()
  } catch (err) {
    log.warn('affär context: a hint could not be read', { what, reason: reason(err) })
    return fallback
  }
}

/** A read that decides something: its answer, or the reason it could not be made (logged). */
async function deciding<T>(log: Pick<Logger, 'warn'>, what: string, read: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> {
  try {
    return { ok: true, value: await read() }
  } catch (err) {
    log.warn('affär context: a deciding read failed', { what, reason: reason(err) })
    return { ok: false }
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
 * free and the item reads as it did), the newest first, so old proposals
 * that no longer stand never crowd out one that does. Throws on a failed read.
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
      .order('created_at', { ascending: false })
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

/** The item as the Inkorg's list answers it (lib/inkorg/items.ts InkorgItem), for its decision and its queue. */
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
    exchange_rate: tx.exchange_rate,
    bank_text: tx.original_description ?? tx.description,
    description: tx.description,
    merchant_name: tx.merchant_name,
    reference: tx.reference,
    counterparty_account: tx.counterparty_iban ?? tx.counterparty_account,
    cash_account_id: tx.cash_account_id,
    is_ignored: tx.is_ignored,
    is_business: tx.is_business,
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

/** The row's ROT/RUT hint, which the detail columns do not carry. */
async function readRotRutHint(supabase: SupabaseClient, companyId: string, transactionId: string): Promise<string | null> {
  const { data, error } = await supabase
    .from('transactions')
    .select('id, potential_rot_rut_payout_request_id')
    .eq('company_id', companyId)
    .eq('id', transactionId)
    .maybeSingle()
  if (error) throw new Error(`rot/rut hint read failed: ${error.message}`)
  return (data as { potential_rot_rut_payout_request_id?: string | null } | null)?.potential_rot_rut_payout_request_id ?? null
}

/** The open rows a salary payout's pick weighs this row against: the same amount, within reach of any run near it. */
async function readSameAmountOpenRows(supabase: SupabaseClient, companyId: string, bank: TransactionWithVouchers) {
  const date = bank.date as string
  const { data, error } = await supabase
    .from('open_bank_rows')
    .select('id, date, amount, currency, journal_entry_id, is_ignored, cash_account_id')
    .eq('company_id', companyId)
    .eq('amount', bank.amount)
    .gte('date', addDaysIso(date, -2 * SALARY_PAYOUT_WINDOW_DAYS))
    .lte('date', addDaysIso(date, 2 * SALARY_PAYOUT_WINDOW_DAYS))
  if (error) throw new Error(`same-amount open rows read failed: ${error.message}`)
  return ((data ?? []) as Array<{ id: string; date: string; amount: number | string; currency: string | null; journal_entry_id: string | null; is_ignored: boolean | null; cash_account_id: string | null }>)
    .filter((row) => row.id !== bank.transaction_id)
    .map((row) => ({ ...row, amount: Number(row.amount), is_ignored: row.is_ignored === true }))
}

/**
 * Whether the imported ledger already explains the row (Att bokföra's
 * "från perioden före din migrering"): the open pre-migration rows of the
 * row's cash account asked of the detector together, as the coverage route
 * asks them, so one verifikat explains one row of them.
 */
async function ledgerExplains(supabase: SupabaseClient, companyId: string, bank: TransactionWithVouchers): Promise<boolean> {
  if (bank.is_business !== null || !bank.date) return false
  const coverageEnd = await fetchMigrationCoverageEnd(supabase, companyId)
  if (!coverageEnd || bank.date > coverageEnd) return false
  const groups = await fetchOpenPreMigrationRows(supabase, companyId, coverageEnd)
  const group = groups.find((g) => g.rows.some((row) => row.id === bank.transaction_id))
  if (!group) return false
  const sets = await detectExplainingVoucherSets(supabase, { companyId, bankAccountNumber: group.scanAccount, transactions: group.rows })
  return sets.has(bank.transaction_id)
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
  const readable: AffarReadable = { ...AFFAR_READABLE_DEFAULT, ...options.readable }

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
  const setAside: AffarState['set_aside'] = bank?.is_ignored ? 'ignored' : bank?.is_business === false ? 'private' : null
  const bankOpen = bank !== null && !bank.booked && setAside === null

  // The documents of THIS row: its pin, the items matched to it or proposing
  // it, and the documents of a verifikat that books it alone (a
  // samlingsverifikat holds other purchases' underlag too).
  const wanted: Array<{ item: LinkedItem | null; documentId: string | null; role: AffarDocumentRole }> = items.map((item) => ({
    item,
    documentId: item.row.document_id,
    role: item.role,
  }))
  if (bank?.document_id && !wanted.some((w) => w.documentId === bank.document_id)) {
    wanted.push({ item: null, documentId: bank.document_id, role: 'pinned' })
  }
  const verifikatDocs = (bank?.documents ?? []).filter((doc) => doc.journal_entry_id && !wanted.some((w) => w.documentId === doc.document_id))
  if (bank && verifikatDocs.length > 0) {
    const holders = await readBankLegHolders(supabase, companyId, [...new Set(verifikatDocs.map((doc) => doc.journal_entry_id as string))], [bank.transaction_id])
    if (holders.ok) {
      for (const doc of verifikatDocs) {
        if ((holders.holders.get(doc.journal_entry_id as string) ?? []).length > 0) continue
        if (wanted.some((w) => w.documentId === doc.document_id)) continue
        wanted.push({ item: null, documentId: doc.document_id, role: 'on_verifikat' })
      }
    } else {
      log.warn('affär context: who else holds the verifikat could not be read; its documents are left out', {})
    }
  }
  // Without the inbox the items' documents are not shown (they still count as the row's own).
  const shown = wanted.filter((w) => readable.inbox || w.item === null).slice(0, AFFAR_MAX_DOCUMENTS)
  const matchedDocuments = items.filter((item) => item.role === 'matched' && item.row.document_id).length
  // Read for every link, shown or not: an item's reading falls back to its document's for Att bokföra too.
  const documentIds = [...new Set(wanted.slice(0, AFFAR_MAX_DOCUMENTS + items.length).flatMap((w) => (w.documentId ? [w.documentId] : [])))]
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
  const documentOfItem = (item: LinkedItem) => (item.row.document_id ? documentRows.get(item.row.document_id) : undefined)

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
  // The legal form as the Inkorg page resolves it: the settings row's, else the companies row's.
  const entityTypeRead = (async () => resolveCompanyEntityType(supabase, companyId, (await settingsRead)?.entity_type))()
  void entityTypeRead.catch(() => undefined) // as above: every reader handles the error itself

  // ------------------------------------------------- the Inkorg's view of the items
  // The items as the Inkorg's list answers them (booked state, pairing), for
  // its decision and for Att bokföra's documents. Both reads decide: when one
  // fails neither decision is made.
  const undecided: AffarState['undecided'] = []
  const undecide = (part: 'bank_row' | 'inkorg', why: AffarUnknownReason) => {
    if (!undecided.some((u) => u.part === part)) undecided.push({ part, reason: why })
  }
  const inkorgItems = new Map<string, InkorgItem>()
  if (items.length > 0 && linksRead) {
    const rows = items.map((item) => item.row)
    const [booked, pairings] = await Promise.all([
      deciding(log, 'the items\' booked state', () => resolveInboxBookedState(supabase, companyId, rows)),
      deciding(log, 'the items\' pairing', () => readInboxPairings(supabase, companyId, rows, { readDeliveries: true })),
    ])
    if (booked.ok && pairings.ok) {
      for (const item of items) {
        inkorgItems.set(
          item.row.id,
          inkorgItemOf(item.row, readingOf(item.row, documentOfItem(item)), booked.value.get(item.row.id), item.bankMatch, pairings.value.get(item.row.id) ?? null),
        )
      }
    }
  }
  const itemsKnown = !linksRead || items.length === 0 || inkorgItems.size === items.length

  // The documents Att bokföra holds on the bank row: the proposing items in its
  // Behöver dig queue, with a file, at a level that pairs on the row (never
  // the amount alone), first by arrival (use-to-book-rows.ts readDocuments).
  const found: ToBookDocument[] = bank
    ? queueFor(
        items.filter((item) => item.role === 'proposed').flatMap((item) => inkorgItems.get(item.row.id) ?? []),
        { kind: 'need' },
      )
        .filter((item) => !item.matched_transaction_id && item.document_id !== null && !!item.bank_match && pairsOnBankRow(item.bank_match.evidence_level))
        .map((item) => {
          const doc = documentRows.get(item.document_id as string)
          const reading = item.extracted_data ?? doc?.extracted_data ?? null
          return {
            id: item.id,
            name: text(reading?.supplier?.name) ?? item.email_subject ?? '',
            date: text(reading?.invoice?.invoiceDate) ?? item.created_at.slice(0, 10),
            amount: finite(reading?.totals?.total),
            currency: text(reading?.invoice?.currency),
            bankMatchTransactionId: bank.transaction_id,
            kind: resolveInboxKind({ kind_hint: item.kind_hint ?? null, extracted_data: reading }),
          }
        })
    : []

  // The item the Inkorg asks about: the anchor, else the one matched to the
  // row, else the one Att bokföra holds on the row, else the first proposing.
  const primary =
    items.find((item) => item.role === 'anchor') ??
    items.find((item) => item.role === 'matched') ??
    items.find((item) => item.row.id === found[0]?.id) ??
    items[0] ??
    null

  // The Inkorg's decision for it, with what the focus view passes
  // (FocusStage.tsx): the package switches and the legal form (a failed read
  // counts every package on, as the page does), the payment accounts (none on
  // a failed read, as the page), the companion receipt, the same file and the
  // purchase on a posted verifikat (the detail read's) and whether the company
  // can read documents. The last four decide: a failed read leaves the decision out.
  const primaryItem = primary ? (inkorgItems.get(primary.row.id) ?? null) : null
  const decision = await (async () => {
    if (!primary) return null
    if (!readable.inbox) {
      undecide('inkorg', 'inbox_off')
      return null
    }
    if (!primaryItem) {
      undecide('inkorg', 'read_failed')
      return null
    }
    const stage = itemStage(primaryItem)
    const pairing = primaryItem.pairing
    const [capabilities, entityType, paymentAccounts, companion, sameFile, onEntry, canRead] = await Promise.all([
      hint(log, 'the package switches', () => loadCompanyCapabilities(supabase, companyId, { obligations: false }), null),
      hint(log, 'the legal form', () => entityTypeRead, null),
      hint(log, 'the payment accounts', () => readInkorgPaymentAccounts(supabase, companyId), []),
      pairing?.role === 'invoice'
        ? deciding(log, 'the companion receipt', async () => {
            const receipt = await readItem(supabase, companyId, pairing.receipt_item_id)
            return receipt ? inkorgItemOf(receipt, receipt.extracted_data, undefined, null, null) : null
          })
        : Promise.resolve({ ok: true as const, value: null }),
      primaryItem.document_id && (stage === 'needs_action' || stage === 'error')
        ? deciding(log, 'the same file on a verifikat', () => readSameFileOnEntry(supabase, companyId, primaryItem.document_id as string, releasedEntries))
        : Promise.resolve({ ok: true as const, value: null as SameFileOnEntry | null }),
      primaryItem.document_id && stage === 'needs_action'
        ? deciding(log, 'the purchase on a verifikat', () => readPurchaseOnEntry(supabase, companyId, primaryItem, releasedEntries))
        : Promise.resolve({ ok: true as const, value: null as PurchaseOnEntry | null }),
      primaryItem.document_id && nothingRead(primaryItem.extracted_data)
        ? deciding(log, 'whether the company reads documents', async () =>
            (await getCompanyEntitlements(supabase, companyId)).capabilities.includes(CAPABILITY.ai),
          )
        : Promise.resolve({ ok: true as const, value: false }),
    ])
    if (!companion.ok || !sameFile.ok || !onEntry.ok || !canRead.ok) {
      undecide('inkorg', 'read_failed')
      return null
    }
    const settings = await hint(log, 'the company settings', () => settingsRead, null)
    const { startable } = inkorgCompany(capabilities, { entityType, accountingMethod: settings?.accounting_method ?? null })
    return focusDecision(primaryItem, {
      bankMatch: primary.bankMatch,
      startable,
      companion: companion.value,
      canRead: canRead.value,
      sameFileOnEntry: sameFile.value,
      purchaseOnEntry: onEntry.value,
      paymentAccounts,
      today,
    })
  })()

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
            w.item ? (inkorgItems.get(w.item.row.id) ?? null) : null,
          ),
        ),
      }
    : UNAVAILABLE
  const documents = evidence.status === 'ok' ? evidence.documents : []
  const primaryDocument = documents.find((doc) => doc.inbox_item_id === primary?.row.id) ?? documents[0] ?? null

  const date = bank?.date ?? isoDay(primaryDocument?.document_date) ?? isoDay(anchorItem?.created_at) ?? null
  const counterparty = (bank ? bankRowName(bank) : null) ?? documents.find((doc) => doc.seller?.name)?.seller?.name ?? null
  const names = namesOf(bank, documents)
  const leftOut: AffarContext['left_out'] = readable.inbox ? [] : [{ part: 'inbox', scope: `package:${packageForModule('inbox') ?? 'inbox'}` }]

  // ------------------------------------------------------------- the sections
  // The company's settings: only for a key that may read them (companies:read).
  // The decisions still read what they need (the method, the legal form), and
  // show nothing of it but their answer.
  const companyRead: Promise<AffarSection<AffarCompany>> = readable.company
    ? section<AffarCompany>(log, 'company', async () => {
        const settings = await settingsRead
        const entityType = await entityTypeRead
        return {
          entity_type: entityType,
          legal_form: legalFormProfile(entityType).label,
          // A row without the column set says nothing: unknown, never "not registered".
          vat_registered: settings?.vat_registered ?? null,
          moms_period: settings?.moms_period ?? null,
          accounting_method: settings?.accounting_method ?? null,
          accounting_framework: await currentRegelverk(supabase, companyId, entityType, date ?? today),
        }
      })
    : Promise.resolve({ status: 'left_out' as const, scope: 'companies:read' })
  if (!readable.company) leftOut.push({ part: 'company', scope: 'companies:read' })

  // The fiscal year that holds the date and the period verdict: reports:read.
  const periodRead: Promise<AffarSection<AffarPeriod>> = readable.periods
    ? section<AffarPeriod>(log, 'period', async () => {
        const day = date ?? today
        const [years, verdict] = await Promise.all([
          listFiscalYears(supabase, companyId),
          date ? resolvePeriodLockForDate(supabase, companyId, date) : Promise.resolve(null),
        ])
        const year = pickCurrentFiscalYear(years, day)
        return {
          fiscal_year: year
            ? {
                fiscal_period_id: year.id,
                period_start: year.period_start,
                period_end: year.period_end,
                status: periodLockVerdict(day, null, year).status.status,
                holds_date: year.period_start <= day && day <= year.period_end,
              }
            : null,
          verdict: verdict
            ? { status: verdict.status.status, lock_date: verdict.status.lock_date, layer: verdict.layer, lookup_failed: verdict.status.lookup_failed === true }
            : null,
        }
      })
    : Promise.resolve({ status: 'left_out' as const, scope: 'reports:read' })
  if (!readable.periods) leftOut.push({ part: 'period', scope: 'reports:read' })

  // The precedents: the app's "som förra gången" on every booking it reads,
  // and the list of the counterparty's bookings before the affär's date.
  const howRead = section<AffarHowYouBook>(log, 'how_you_book', async () => {
    const entityType = await hint(log, 'the legal form', () => entityTypeRead, null)
    const asked: Transaction | null = bank ? asTransaction(bank) : documentPurchaseRow(primary?.row.id ?? null, primaryDocument)
    const bookings: PrecedentBooking[] = asked ? ((await loadBookingPrecedents(supabase, companyId, [asked], today)).get(asked.id) ?? []) : []
    const lastTime = asked ? precedentProposal(asked, bookings, entityType ?? undefined) : null
    const booking = lastTime?.booking ?? null
    const lastBooking = booking?.kind === 'account' ? booking : null
    return {
      as_last_time: lastBooking ? { account: lastBooking.account, vat_treatment: lastBooking.vat_treatment, seen_count: lastTime?.seen_count ?? 1 } : null,
      earlier: bookings
        .filter((earlier) => !date || earlier.date < date)
        .slice(0, AFFAR_MAX_EARLIER)
        .map((earlier) => {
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
    }
  })

  const savedRead: Promise<AffarSection<AffarSavedFacts>> = readable.facts
    ? section<AffarSavedFacts>(log, 'saved_facts', async () => {
        const facts = await loadGivenFactTexts(supabase, companyId)
        const savedAccount = bank ? ((await memoryAccountsFor(supabase, companyId, [asTransaction(bank)], facts)).get(bank.transaction_id) ?? null) : null
        return {
          saved_account: savedAccount ? { account: savedAccount.account, account_name: savedAccount.account_name, fact_ids: savedAccount.fact_ids } : null,
          facts: speakingOfAny(names, facts)
            .slice(0, AFFAR_MAX_FACTS)
            .map((fact) => ({ fact_id: fact.id, content: fact.content })),
        }
      })
    : Promise.resolve({ status: 'left_out' as const, scope: 'agent:read' })
  if (!readable.facts) leftOut.push({ part: 'saved_facts', scope: 'agent:read' })

  const stateRead = section<AffarState>(log, 'state', async () => {
    const row = primary?.row ?? null
    const stateLeftOut: string[] = []
    // The supplier invoice: the one registered from the document, the one the
    // row pays, else the one the matcher points the row at. Customer invoices
    // the same way. Only for a key that may read them.
    const supplierRef: { id: string; via: AffarSupplierInvoice['via'] } | null = row?.created_supplier_invoice_id
      ? { id: row.created_supplier_invoice_id, via: 'document' }
      : bank?.supplier_invoice_id
        ? { id: bank.supplier_invoice_id, via: 'matched' }
        : bank?.potential_supplier_invoice_id
          ? { id: bank.potential_supplier_invoice_id, via: 'proposed' }
          : null
    const customerRef: { id: string; via: AffarCustomerInvoice['via'] } | null = bank?.invoice_id
      ? { id: bank.invoice_id, via: 'matched' }
      : bank?.potential_invoice_id
        ? { id: bank.potential_invoice_id, via: 'proposed' }
        : null
    if (supplierRef && !readable.supplierInvoices) stateLeftOut.push('suppliers:read')
    if (customerRef && !readable.customerInvoices) stateLeftOut.push('invoices:read')

    const entryIds = bank
      ? []
      : [
          ...new Set(
            [row?.created_journal_entry_id ?? null, row?.document_journal_entry_id ?? null, primaryItem?.matched_transaction_journal_entry_id ?? null].filter(
              (id): id is string => !!id,
            ),
          ),
        ]
    let topologyRead: Promise<CounterLegTopology | null> | undefined
    const readTopology = () => (topologyRead ??= loadCounterLegTopology(supabase, companyId))
    const [entries, supplierInvoice, customerInvoice, transfers] = await Promise.all([
      readEntries(supabase, companyId, entryIds),
      supplierRef && readable.supplierInvoices ? readSupplierInvoice(supabase, companyId, supplierRef.id, supplierRef.via) : Promise.resolve(null),
      customerRef && readable.customerInvoices ? readCustomerInvoice(supabase, companyId, customerRef.id, customerRef.via) : Promise.resolve(null),
      bank && bankOpen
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
    ])
    const transfer = bank ? (transfers.get(bank.transaction_id)?.transfer_pair ?? null) : null

    // Att bokföra's row for an open bank row asked about, with the matches its
    // list reads (use-to-book-rows.ts readSuggestions), each from the same
    // server-side read. One that cannot be made leaves the row undecided.
    let toBook: AffarState['to_book'] = null
    if (bank && bankOpen && 'transactionId' in anchor) {
      const potentialSupplier = !bank.supplier_invoice_id && bank.potential_supplier_invoice_id
      const potentialCustomer = !bank.invoice_id && bank.potential_invoice_id
      const why: AffarUnknownReason | null = !linksRead || !itemsKnown
        ? 'read_failed'
        : (potentialSupplier && !readable.supplierInvoices) || (potentialCustomer && !readable.customerInvoices)
          ? 'missing_scope'
          : null
      if (why) {
        undecide('bank_row', why)
      } else {
        toBook = await bankRowDecision(bank, found, supplierInvoice, customerInvoice, (scope) => {
          if (!stateLeftOut.includes(scope)) stateLeftOut.push(scope)
        })
      }
    }

    const stage = primaryItem ? itemStage(primaryItem) : null
    const verifikat = bank
      ? bank.verifikat.map((v) => ({ journal_entry_id: v.journal_entry_id, voucher: v.voucher, entry_date: v.entry_date, status: v.status }))
      : entries.map((e) => ({ journal_entry_id: e.id, voucher: formatVoucher(e), entry_date: e.entry_date, status: e.status }))
    for (const scope of stateLeftOut) leftOut.push({ part: 'state', scope })
    return {
      booked: bank ? bank.booked : stage === 'booked',
      set_aside: setAside,
      undecided,
      left_out: stateLeftOut,
      verifikat,
      linked_documents: documents.filter((doc) => doc.role === 'pinned' || doc.role === 'on_verifikat').length + (readable.inbox ? 0 : matchedDocuments),
      own_transfer: transfer,
      supplier_invoice: supplierInvoice,
      customer_invoice: customerInvoice,
      inkorg:
        primary && decision && stage
          ? {
              inbox_item_id: primary.row.id,
              stage,
              question: decision.question,
              actions: decision.actions,
              quiet_actions: decision.quietActions,
              ...(decision.evidence?.kind === 'on_entry'
                ? { looks_booked_on: { journal_entry_id: decision.evidence.journalEntryId, voucher: decision.evidence.voucher } }
                : {}),
            }
          : null,
      to_book: toBook,
    }
  })

  /**
   * Att bokföra's row: the documents it holds on the row, and the one match
   * its list shows (pickToBookSuggestion): an open invoice or supplier
   * invoice the matcher points at, Skatteverket's ROT/RUT payout, an utlägg
   * repaid in full, a booked salary run's payout or a run to book, the
   * verifikat the matcher proposes, the imported ledger. Null with the row
   * left undecided when one of them cannot be read, or when the row may be
   * part of a ROT/RUT set (decided over every open row at once).
   */
  async function bankRowDecision(
    row: TransactionWithVouchers,
    documentsOnRow: ToBookDocument[],
    supplierInvoice: AffarSupplierInvoice | null,
    customerInvoice: AffarCustomerInvoice | null,
    leaveOut: (scope: string) => void,
  ): Promise<AffarState['to_book']> {
    const id = row.transaction_id
    const asked = {
      id,
      date: row.date as string,
      amount: Number(row.amount),
      currency: row.currency,
      journal_entry_id: row.journal_entry_id,
      is_ignored: row.is_ignored,
      is_business: row.is_business,
      cash_account_id: row.cash_account_id,
    }
    const [voucher, rotRut, expenses, salary, ledger] = await Promise.all([
      deciding(log, 'the proposed verifikat', () => (row.potential_journal_entry_id ? readEntries(supabase, companyId, [row.potential_journal_entry_id]) : Promise.resolve([] as EntryRow[]))),
      deciding(log, 'the ROT/RUT payouts', async () => {
        const hintedId = await readRotRutHint(supabase, companyId, id)
        // The set matcher's own refusals: an unbooked, undecided SEK income row (rot-rut-payout-set-matching.ts).
        const eligibleForSet = !hintedId && !row.journal_entry_id && row.is_business === null && Number(row.amount) > 0 && isKronorCurrency(row.currency)
        if (!hintedId && !eligibleForSet) return { hinted: false, mayBeSet: false }
        const { requests, error } = await loadOpenRotRutPayoutRequests(supabase, companyId)
        if (error) throw new Error(error.message)
        if (hintedId) return { hinted: requests.some((r) => r.id === hintedId), mayBeSet: false }
        return { hinted: false, mayBeSet: requests.length > 0 }
      }),
      deciding(log, 'the utlägg waiting for their payout', async () => {
        if (!(asked.amount < 0)) return null
        const people = groupExpenseClaimsByPerson(await listExpenseClaimsAwaitingPayout(supabase, companyId))
        return matchTransactionsToExpensePayouts([asked], people).get(id)?.person ?? null
      }),
      deciding(log, 'the salary runs', async () => {
        if (!(asked.amount < 0) || !asked.date) return { link: null, toBook: null }
        const others = await readSameAmountOpenRows(supabase, companyId, row)
        const payouts = await findSalaryRunPayouts(supabase, companyId, [asked, ...others])
        return { link: payouts.links.get(id) ?? null, toBook: payouts.to_book.get(id) ?? null }
      }),
      deciding(log, 'the imported ledger', () => ledgerExplains(supabase, companyId, row)),
    ])
    if (!voucher.ok || !rotRut.ok || !expenses.ok || !salary.ok || !ledger.ok) {
      undecide('bank_row', 'read_failed')
      return null
    }
    const invoices = customerInvoice?.via === 'proposed' && customerInvoice.open ? new Map([[id, { number: customerInvoice.number }]]) : undefined
    const supplierInvoices = supplierInvoice?.via === 'proposed' && supplierInvoice.open ? new Map([[id, { number: supplierInvoice.number }]]) : undefined
    // A set of ROT/RUT begäran is decided over every open row at once. It
    // matters only where the list would reach it: an open invoice the row is
    // proposed to pay comes first in its order (pickToBookSuggestion), and
    // then the set cannot change what the row shows.
    if (rotRut.value.mayBeSet && !invoices && !supplierInvoices) {
      undecide('bank_row', 'rot_rut_set')
      return null
    }
    const posted = voucher.value.find((entry) => entry.status === 'posted')
    const suggestions: ToBookSuggestionSources = {
      invoices,
      supplierInvoices,
      rotRut: rotRut.value.hinted ? new Set([id]) : undefined,
      expensePayouts: expenses.value ? new Map([[id, { name: expenses.value.claimant_name }]]) : undefined,
      // Only a row with a cash account: the match names the bank account (as on Bankrader).
      salary: salary.value.link && row.cash_account_id ? new Map([[id, { journalEntryId: salary.value.link.journal_entry_id, period: salary.value.link.period }]]) : undefined,
      salaryToBook: salary.value.toBook ? new Map([[id, { href: salaryRunHref(salary.value.toBook), period: salary.value.toBook.period }]]) : undefined,
      vouchers: posted ? new Map([[id, { journalEntryId: posted.id, voucher: formatVoucher(posted) }]]) : undefined,
      ledger: ledger.value ? new Set([id]) : undefined,
    }
    const [toBookRow] = buildToBookRows(
      [
        {
          id,
          date: row.date ?? '',
          description: row.description ?? '',
          amount: row.amount ?? 0,
          currency: row.currency,
          cash_account_id: row.cash_account_id,
          document_id: row.document_id,
          merchant_name: row.merchant_name,
          is_business: row.is_business,
          journal_entry_id: row.journal_entry_id,
          is_ignored: row.is_ignored,
          invoice_id: row.invoice_id,
          supplier_invoice_id: row.supplier_invoice_id,
        },
      ],
      documentsOnRow,
      [],
      suggestions,
    ).filter((r) => r.kind === 'bank')
    if (!toBookRow) return null
    // The match the row shows names who is owed an utlägg (suppliers:read) or
    // a salary run (payroll:read): a key without that scope is told neither
    // the match nor the step it decides.
    const shown = toBookRow.suggestion?.kind
    const scope = shown === 'expense_payout' && !readable.expenseClaims
      ? 'suppliers:read'
      : (shown === 'salary' || shown === 'salary_to_book') && !readable.payroll
        ? 'payroll:read'
        : null
    if (scope) {
      leaveOut(scope)
      undecide('bank_row', 'missing_scope')
      return null
    }
    return { transaction_id: id, underlag: toBookRow.underlag, suggestion: toBookRow.suggestion, door: toBookRowDoor(toBookRow) }
  }

  const whyRead: Promise<AffarSection<AffarWhy>> = readable.questions
    ? section<AffarWhy>(log, 'why', async () => {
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
    : Promise.resolve({ status: 'left_out' as const, scope: 'agent:read' })
  if (!readable.questions) leftOut.push({ part: 'why', scope: 'agent:read' })

  // Refusals: only for a caller that may read them, and only those that name
  // the counterparty, by the same rule a saved fact is read by. Without a
  // name there is nothing to match, and the section is left out.
  const refusalsRead =
    readable.refusals && names.length > 0
      ? section(log, 'refusals', async () => {
          const refusals = await readRecentRefusals(supabase, companyId, { payroll: readable.payroll, today })
          const texts = refusals.map((refusal, i) => ({ id: String(i), content: `${refusal.title ?? ''} ${refusal.reason}` }))
          const kept = new Set(speakingOfAny(names, texts).map((t) => Number(t.id)))
          return { items: refusals.filter((_, i) => kept.has(i)) }
        })
      : null

  const [company, period, howYouBook, savedFacts, state, why, refusals] = await Promise.all([companyRead, periodRead, howRead, savedRead, stateRead, whyRead, refusalsRead])

  const core: AffarContextCore = {
    anchor: 'transactionId' in anchor ? { transaction_id: anchor.transactionId } : { inbox_item_id: anchor.inboxItemId },
    date,
    counterparty,
    transaction_id: bank?.transaction_id ?? null,
    inbox_item_ids: items.map((item) => item.row.id),
    evidence,
    company,
    period,
    how_you_book: howYouBook,
    saved_facts: savedFacts,
    why,
    state,
    ...(refusals ? { refusals } : {}),
    left_out: leftOut,
  }
  return completeAffarContext(core)
}
