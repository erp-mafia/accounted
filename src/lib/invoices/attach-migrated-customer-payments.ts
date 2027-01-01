/**
 * Tie a migrated customer invoice that arrived PAID to the imported verifikat
 * that booked its payment: the customer side of
 * attach-migrated-supplier-payments.ts.
 *
 * The import reads the ledger (SIE) and the invoice register separately, so an
 * invoice the source system lists as paid stood here as paid by nothing: its
 * page named no verifikat, and the verifikat named no invoice.
 *
 * The pair is read, never guessed. Visma ends the text of a payment verifikat
 * with the invoice's number ("Inbetalning från Kunden AB, 1042"), and the
 * imported invoice keeps that number (unique per company). A pair is made only
 * when all of this holds:
 *
 *   - of the live verifikat of the previous system's books that end with the
 *     number, exactly one moves money on a bank account (19xx) against a sale
 *     or a receivable. A part payment leaves two, and so does a payment the
 *     old system took back: its "Korrigering" moves the same money out again;
 *   - what it puts on the bank is exactly the invoice's total;
 *   - it is dated the day the source system says the invoice was paid, and not
 *     before the invoice: a number series that started over gives an old
 *     payment the number of a new invoice;
 *   - it settles the invoice the way the company's method asks
 *     (invoiceSettlementSideFor): under kontantmetoden, for an invoice with no
 *     verifikat of its own, it books the sale; otherwise it clears the
 *     invoice's total on 151x;
 *   - no other invoice is tied to it.
 *
 * Anything else is left as it is. What is written is one payment row per
 * invoice: no amount or status of the invoice changes and no journal entry is
 * touched. Because the row's date is the invoice's own paid_at, every reader
 * that asks what was open on a day (resolveOutstandingAsOf, so the
 * kundreskontra) gets the answer it got before. An invoice whose source gave
 * no payment day is left for that reason. What does change is the kontantmetod
 * cut-off's list of invoices paid before it was posted: a sale the old system
 * booked when it was paid, after the year's end, is now seen there.
 *
 * The invoice's archived PDF goes on the verifikat with it when it lies on no
 * verifikat, the invoice has no verifikat of its own, the period is open and
 * the payment verifikat holds no other underlag. Idempotent: an
 * invoice with a payment row is not read again.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchLinesByEntryIds } from '@/lib/bookkeeping/entry-lines'
import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import { previousSystemEntries } from '@/lib/bookkeeping/imported-entries'
import { mapWithConcurrency } from '@/lib/concurrency'
import { anchorCustomerInvoiceDocument } from '@/lib/core/documents/customer-invoice-underlag'
import { firstDocumentOnEntries } from '@/lib/core/documents/payment-underlag'
import { isPeriodLocked } from '@/lib/documents/underlag-import'
import { dbError } from '@/lib/errors/db-error'
import { createLogger } from '@/lib/logger'
import { ORE_ROUNDING_ACCOUNT, ORE_TOLERANCE, roundOre } from '@/lib/money'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { chunk } from '@/lib/utils'
import { paidBeforeInvoice } from './bulk-reconcile-supplier-vouchers'
import { recordInvoicePaymentRow } from './invoice-payment-row'
import {
  AR_CREDIT_SIDE,
  BANK_DEBIT_SIDE,
  cardAcquirerReceivableAccountsFor,
  invoiceSettlementSideFor,
  voucherBooksSale,
  type SaleCheckLine,
} from './invoice-settlement-side'

const log = createLogger('attach-migrated-customer-payments')

/** BAS class 3, rörelsens inkomster. */
const SALE_ACCOUNT_PREFIX = '3'
/** Rows written, and PDFs anchored, at a time. */
const WRITE_CONCURRENCY = 5

export interface MigratedCustomerPaymentLink {
  invoice_id: string
  journal_entry_id: string
  entry_date: string
  amount: number
}

export interface AttachMigratedCustomerPaymentsResult {
  /** Paid invoices in SEK with a payment day and no payment row. */
  scanned: number
  /** Tied to their payment verifikat (or that would be, when dryRun). */
  attached: number
  /** No single verifikat that pays the invoice, by the rules above. */
  unmatched: number
  /** The row could not be written. Running it again tries the invoice again. */
  failed: number
  /** PDFs put on the payment verifikat. */
  documents: number
  links: MigratedCustomerPaymentLink[]
}

interface PaidInvoiceRow {
  id: string
  invoice_number: string | null
  total: number | string | null
  paid_amount: number | string | null
  invoice_date: string | null
  paid_at: string | null
  journal_entry_id: string | null
  deduction_total: number | string | null
  credited_invoice_id: string | null
}

interface CitingEntry {
  id: string
  description: string | null
  entry_date: string
}

type EntryLine = SaleCheckLine & { id: string; journal_entry_id: string }

/** What one verifikat does to the bank and to the receivables. */
interface BankVerifikat {
  lines: EntryLine[]
  /** Net debit on 19xx: negative when the money went back out. */
  bank: number
  /** Net credit on 151x. */
  receivable: number
}

/** The invoice number a payment verifikat ends with: "Inbetalning från Kunden AB, 1042". */
export function citedCustomerInvoiceNumber(description: string | null | undefined): string | null {
  return /,\s+(\d+)$/.exec(description ?? '')?.[1] ?? null
}

export async function attachMigratedCustomerPayments(options: {
  supabase: SupabaseClient
  companyId: string
  /** Real user id: written onto the payment row. */
  userId: string
  /** A durable import's current batch. Left out: every such invoice of the company. */
  invoiceIds?: string[]
  /** Judge every pair against the real rules, writing nothing. Default false. */
  dryRun?: boolean
}): Promise<AttachMigratedCustomerPaymentsResult> {
  const { supabase, companyId, userId, invoiceIds, dryRun = false } = options
  const result: AttachMigratedCustomerPaymentsResult = {
    scanned: 0, attached: 0, unmatched: 0, failed: 0, documents: 0, links: [],
  }

  const booksEnd = await previousBooksEnd(supabase, companyId)
  if (!booksEnd) return result
  const paid = (await readPaidInvoices(supabase, companyId, booksEnd, invoiceIds)).filter(isPaidInFull)
  const explained = await invoicesWithPaymentRow(supabase, companyId, paid.map((row) => row.id))
  const invoices = paid.filter((row) => !explained.has(row.id))
  result.scanned = invoices.length
  if (invoices.length === 0) return result

  const citing = await readCitingEntries(supabase, companyId, invoices.map((invoice) => invoice.invoice_number!))
  const verifikat = await readBankVerifikat(supabase, [...citing.values()].flat().map((entry) => entry.id))
  const accountingMethod = await readAccountingMethod(supabase, companyId)
  const cardClaims = await cardAcquirerReceivableAccountsFor(
    supabase, companyId, [...verifikat.values()].flatMap((entry) => entry.lines))

  const pairs: MigratedCustomerPaymentLink[] = []
  for (const invoice of invoices) {
    const total = roundOre(Number(invoice.total))
    const onBank = (citing.get(invoice.invoice_number!) ?? [])
      .filter((entry) => entry.id !== invoice.journal_entry_id && verifikat.has(entry.id))
    const entry = onBank.length === 1 ? onBank[0] : null
    const moved = entry ? verifikat.get(entry.id)! : null
    const settles = (): boolean => {
      if (!moved) return false
      return invoiceSettlementSideFor(accountingMethod, invoice.journal_entry_id).side === BANK_DEBIT_SIDE.side
        ? voucherBooksSale(moved.lines, [], cardClaims)
        : Math.abs(moved.receivable - total) <= ORE_TOLERANCE
    }
    if (!entry || !moved
      || Math.abs(moved.bank - total) > ORE_TOLERANCE
      || entry.entry_date !== String(invoice.paid_at).slice(0, 10)
      || paidBeforeInvoice(entry, invoice)
      || !settles()) continue
    pairs.push({ invoice_id: invoice.id, journal_entry_id: entry.id, entry_date: entry.entry_date, amount: total })
  }

  const taken = await verifikatOfOtherInvoices(supabase, companyId, pairs)
  const free = pairs.filter((pair) => !taken.has(pair.journal_entry_id))
  result.unmatched = invoices.length - free.length
  if (dryRun) {
    result.attached = free.length
    result.links = free
  } else {
    const invoiceOf = new Map(invoices.map((invoice) => [invoice.id, invoice]))
    const written = await mapWithConcurrency(free, WRITE_CONCURRENCY, async (pair) =>
      (await writePaymentRow(supabase, companyId, userId, pair, invoiceOf.get(pair.invoice_id)!.invoice_number!)) ? pair : null)
    result.links = written.filter((pair) => pair !== null)
    result.attached = result.links.length
    result.failed = free.length - result.attached
    // The PDF of an invoice with a verifikat of its own belongs there, and the
    // document import has already settled whether that one can hold it.
    result.documents = await anchorInvoicePdfs(supabase, companyId, userId,
      result.links.filter((pair) => !invoiceOf.get(pair.invoice_id)!.journal_entry_id))
  }

  log.info('paid customer invoices tied to their payment verifikat', {
    companyId, dryRun, scanned: result.scanned, attached: result.attached, unmatched: result.unmatched,
    failed: result.failed, documents: result.documents,
  })
  return result
}

/**
 * What the pairing can judge: a number of digits (anything else could widen
 * the text pattern), an amount, the whole of it paid, no credit note, and no
 * ROT/RUT share, which Skatteverket pays and no verifikat with the customer's number holds.
 */
function isPaidInFull(row: PaidInvoiceRow): boolean {
  const total = Number(row.total)
  return /^\d+$/.test(row.invoice_number ?? '')
    && total > 0
    && !isCreditNoteDocument(row)
    && (row.paid_amount === null || Math.abs(Number(row.paid_amount) - total) <= ORE_TOLERANCE)
    && !Number(row.deduction_total ?? 0)
}

/** One payment row, or false when it could not be written. Already there counts as written. */
async function writePaymentRow(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  pair: MigratedCustomerPaymentLink,
  invoiceNumber: string,
): Promise<boolean> {
  const row = await recordInvoicePaymentRow(supabase, {
    userId,
    companyId,
    // The imported invoice already reads paid: this row is the whole of it.
    invoice: { id: pair.invoice_id, currency: 'SEK', exchange_rate: null, paid_amount: 0 },
    paymentDate: pair.entry_date,
    newPaidAmount: pair.amount,
    journalEntryId: pair.journal_entry_id,
    source: 'import',
    linkBasis: {
      basis: 'import_carried_over',
      evidence: { rule_id: 'migrated_invoice_number_in_voucher_text', reference: invoiceNumber },
    },
  })
  if (row.ok || row.code === '23505') return true
  log.error('the payment row of a migrated customer invoice was not written', {
    companyId, invoiceId: pair.invoice_id, journalEntryId: pair.journal_entry_id, code: row.code,
  })
  return false
}

/** The last day the previous system's books reach, or null when the company has none. */
async function previousBooksEnd(supabase: SupabaseClient, companyId: string): Promise<string | null> {
  const { data, error } = await previousSystemEntries(supabase, 'entry_date')
    .eq('company_id', companyId)
    .eq('status', 'posted')
    .order('entry_date', { ascending: false })
    .limit(1)
  if (error) throw dbError(error, null)
  return ((data ?? []) as unknown as Array<{ entry_date: string }>)[0]?.entry_date ?? null
}

/** Paid invoices in SEK with a payment day, from the time the old books cover. */
async function readPaidInvoices(
  supabase: SupabaseClient,
  companyId: string,
  booksEnd: string,
  invoiceIds?: string[],
): Promise<PaidInvoiceRow[]> {
  const read = (ids?: string[]) =>
    fetchAllRows<PaidInvoiceRow>(({ from, to }) => {
      let query = supabase
        .from('invoices')
        .select('id, invoice_number, total, paid_amount, invoice_date, paid_at, journal_entry_id, deduction_total, credited_invoice_id')
        .eq('company_id', companyId)
        .eq('status', 'paid')
        .eq('document_type', 'invoice')
        .eq('currency', 'SEK')
        .not('invoice_number', 'is', null)
        .not('paid_at', 'is', null)
        .lte('invoice_date', booksEnd)
      if (ids) query = query.in('id', ids)
      return query.order('id', { ascending: true }).range(from, to)
    })
  if (!invoiceIds) return read()
  const rows: PaidInvoiceRow[] = []
  for (const ids of chunk(invoiceIds, ID_READ_CHUNK)) rows.push(...await read(ids))
  return rows
}

async function invoicesWithPaymentRow(supabase: SupabaseClient, companyId: string, invoiceIds: string[]): Promise<Set<string>> {
  const found = new Set<string>()
  for (const ids of chunk(invoiceIds, ID_READ_CHUNK)) {
    const rows = await fetchAllRows<{ invoice_id: string }>(({ from, to }) =>
      supabase
        .from('invoice_payments')
        .select('id, invoice_id')
        .eq('company_id', companyId)
        .in('invoice_id', ids)
        .order('id', { ascending: true })
        .range(from, to),
    )
    for (const row of rows) found.add(row.invoice_id)
  }
  return found
}

/** The live verifikat of the previous system's books, by the invoice number each one ends with. */
async function readCitingEntries(supabase: SupabaseClient, companyId: string, numbers: string[]): Promise<Map<string, CitingEntry[]>> {
  const citing = new Map<string, CitingEntry[]>()
  for (const slice of chunk([...new Set(numbers)], ID_READ_CHUNK)) {
    const inSlice = new Set(slice)
    const entries = await fetchAllRows<CitingEntry>(({ from, to }) =>
      previousSystemEntries(supabase, 'id, description, entry_date')
        .eq('company_id', companyId)
        .eq('status', 'posted')
        // No comma in the pattern: the filter's value is a list with commas
        // between its items. citedCustomerInvoiceNumber asks for it.
        .likeAnyOf('description', slice.map((number) => `% ${number}`))
        .order('id', { ascending: true })
        .range(from, to),
    )
    for (const entry of entries) {
      const number = citedCustomerInvoiceNumber(entry.description)
      if (number && inSlice.has(number)) citing.set(number, [...(citing.get(number) ?? []), entry])
    }
  }
  return citing
}

/**
 * The verifikat that move money on a bank account against a sale or a
 * receivable, in or out. A supplier's payment that happens to end with the
 * same number touches neither, and is not one of them.
 */
async function readBankVerifikat(supabase: SupabaseClient, entryIds: string[]): Promise<Map<string, BankVerifikat>> {
  const lines = await fetchLinesByEntryIds<EntryLine>(
    supabase, [...new Set(entryIds)], 'id, journal_entry_id, account_number, debit_amount, credit_amount')
  const byEntry = new Map<string, EntryLine[]>()
  for (const line of lines) byEntry.set(line.journal_entry_id, [...(byEntry.get(line.journal_entry_id) ?? []), line])

  const verifikat = new Map<string, BankVerifikat>()
  for (const [entryId, entryLines] of byEntry) {
    const on = (prefix: string) => entryLines.filter((line) => line.account_number?.startsWith(prefix))
    const netDebit = (rows: EntryLine[]) =>
      roundOre(rows.reduce((sum, line) => sum + Number(line.debit_amount ?? 0) - Number(line.credit_amount ?? 0), 0))
    const bankLines = on(BANK_DEBIT_SIDE.accountPrefix)
    const receivableLines = on(AR_CREDIT_SIDE.accountPrefix)
    const saleLines = on(SALE_ACCOUNT_PREFIX).filter((line) => line.account_number !== ORE_ROUNDING_ACCOUNT)
    if (bankLines.length === 0 || (receivableLines.length === 0 && saleLines.length === 0)) continue
    verifikat.set(entryId, { lines: entryLines, bank: netDebit(bankLines), receivable: roundOre(-netDebit(receivableLines)) })
  }
  return verifikat
}

async function readAccountingMethod(supabase: SupabaseClient, companyId: string): Promise<string | null> {
  const { data, error } = await supabase
    .from('company_settings')
    .select('accounting_method')
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) throw dbError(error, null)
  return (data as { accounting_method?: string | null } | null)?.accounting_method ?? null
}

/** The pairs' verifikat that already pay, or book, another invoice. */
async function verifikatOfOtherInvoices(
  supabase: SupabaseClient,
  companyId: string,
  pairs: readonly MigratedCustomerPaymentLink[],
): Promise<Set<string>> {
  const taken = new Set<string>()
  for (const ids of chunk(pairs.map((pair) => pair.journal_entry_id), ID_READ_CHUNK)) {
    for (const table of ['invoice_payments', 'invoices'] as const) {
      const rows = await fetchAllRows<{ journal_entry_id: string }>(({ from, to }) =>
        supabase
          .from(table)
          .select('id, journal_entry_id')
          .eq('company_id', companyId)
          .in('journal_entry_id', ids)
          .order('id', { ascending: true })
          .range(from, to),
      )
      for (const row of rows) taken.add(row.journal_entry_id)
    }
  }
  return taken
}

/**
 * Put each tied invoice's archived PDF on its payment verifikat. Only where
 * the verifikat holds no document and its period takes one: a locked year
 * keeps its verifikat as they are, and the PDF stays on the invoice, which the
 * verifikat now names. Never fails the run: the links are written.
 */
async function anchorInvoicePdfs(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  links: readonly MigratedCustomerPaymentLink[],
): Promise<number> {
  if (links.length === 0) return 0
  try {
    const { data, error } = await supabase
      .from('fiscal_periods')
      .select('period_start, period_end, is_closed, locked_at')
      .eq('company_id', companyId)
    if (error) throw dbError(error, null)
    const open = ((data ?? []) as Array<{ period_start: string; period_end: string; is_closed: boolean; locked_at: string | null }>)
      .filter((period) => !isPeriodLocked(period))
    const inOpenPeriod = links.filter((link) =>
      open.some((period) => period.period_start <= link.entry_date && link.entry_date <= period.period_end))
    const held = await firstDocumentOnEntries(supabase, companyId, inOpenPeriod.map((link) => link.journal_entry_id))
    const anchored = await mapWithConcurrency(
      inOpenPeriod.filter((link) => !held.has(link.journal_entry_id)),
      WRITE_CONCURRENCY,
      (link) => anchorCustomerInvoiceDocument(supabase, companyId, link.invoice_id, userId),
    )
    return anchored.filter((entryId) => entryId !== null).length
  } catch (error) {
    log.warn('migrated customer invoices are tied, their PDFs were not put on the verifikat', {
      companyId, reason: error instanceof Error ? error.message : String(error),
    })
    return 0
  }
}
