'use client'

import { useMemo } from 'react'
import useSWR from 'swr'
import { itemHeadline, queueFor, type InkorgItem } from '@/lib/inkorg/items'
import { resolveInboxKind } from '@/lib/documents/inbox-kind'
import { isOpenSkattekontoRow, skattekontoRowsInBooks } from '@/lib/skatteverket/skattekonto-open-rows'
import {
  isSkattekontoLedgerAccount,
  SKATTEKONTO_ACCOUNT_DEFAULT,
  type SkattekontoLedgerAccount,
} from '@/lib/skatteverket/skattekonto-account'
import type { SkattekontoTransactionWithSuggestion } from '@/types/skatteverket'
import {
  buildToBookRows,
  readAllToBookBankRows,
  type ToBookBankPage,
  type ToBookBankRow,
  type ToBookDocument,
  type ToBookRow,
  type ToBookSuggestionSources,
} from '@/lib/bookkeeping/to-book'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { findSalaryRunPayouts, salaryRunHref } from '@/lib/transactions/salary-run-payouts'
import { createClient } from '@/lib/supabase/client'
import { useCompany } from '@/contexts/CompanyContext'
import { useCashAccounts } from '@/lib/reference-data/hooks'
import { fetchExpensePayoutMatches, fetchPotentialMatches } from '@/components/transactions/potential-matches'
import {
  applyReadyMatchChecks,
  NO_READY_MATCH_COUNTERPARTS,
  selectReadyMatches,
  type ReadyCounterpartInvoice,
  type ReadyCounterpartVoucher,
  type ReadyMatch,
  type ReadyMatchChecks,
  type ReadyMatchCounterparts,
  type ReadyVoucherLine,
} from '@/lib/transactions/ready-matches'
import { askAboutBankHeldPayments } from '@/components/payments/bank-held-payments-client'
import { readBankLegHolders } from '@/lib/transactions/voucher-bank-leg'
import { DEFAULT_SETTLEMENT_ACCOUNT } from '@/lib/reconciliation/cash-account-scope'
import type { SettlementCashAccount } from '@/lib/reconciliation/suggestion-checks'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { pairsOnBankRow } from '@/lib/documents/inbox-bank-match'
import { TO_BOOK_CACHE_PREFIX } from './to-book-cache'

/**
 * The inbox rows, as Inkommande reads them (components/inkorg/use-inkorg-data.ts):
 * scope=inbox reads every item and answers the ones still in the inbox, so an
 * old open document is never cut off behind newer booked ones.
 */
const INBOX_ITEMS_URL = '/api/extensions/ext/invoice-inbox/items?scope=inbox'

const BANK_ROWS_KEY = `${TO_BOOK_CACHE_PREFIX}bank-rows`
const DOCUMENTS_KEY = `${TO_BOOK_CACHE_PREFIX}documents`

/** The open bank rows, every page of them: the read Bankrader's Att bokföra tab makes (open_bank_rows). */
async function readBankRows(): Promise<ToBookBankRow[]> {
  return readAllToBookBankRows(async (after) => {
    const params = new URLSearchParams({ unmatched: 'true' })
    if (after) {
      params.set('after_date', after.after_date)
      params.set('after_id', after.after_id)
    }
    const res = await fetch(`/api/transactions?${params}`)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return (await res.json()) as ToBookBankPage
  })
}

/**
 * The inbox's items as Inkommande reads them. A company without the inbox
 * (no extension, no capability) has none: the list then holds the bank rows
 * only.
 */
async function readInboxItems(): Promise<InkorgItem[]> {
  const res = await fetch(INBOX_ITEMS_URL)
  if (res.status === 402 || res.status === 403 || res.status === 404) return []
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const json = (await res.json()) as { data?: { items?: InkorgItem[] } }
  return json.data?.items ?? []
}

/** The documents Inkommande asks a person about, in its Behöver dig queue. */
function toBookDocuments(items: readonly InkorgItem[]): ToBookDocument[] {
  // Only items with a file: one that arrived without one (a failed intake)
  // has nothing to book, and is removed or read again in Inkommande. The same
  // documents Hem's Att bokföra row counts (countInboxDocuments).
  return queueFor(items, { kind: 'need' })
    .filter((item) => !item.matched_transaction_id && item.document_id !== null)
    .map((item) => {
      const head = itemHeadline(item)
      return {
        id: item.id,
        name: head.name ?? item.email_from?.trim() ?? '',
        date: head.documentDate ?? item.created_at.slice(0, 10),
        amount: head.amount,
        currency: head.amount == null ? null : head.currency,
        // A proposal on the amount alone (mojlig) is never held on its bank
        // row, where Bokför takes the document along: the document keeps a
        // row of its own and is confirmed in Inkommande (pairsOnBankRow).
        bankMatchTransactionId: item.bank_match && pairsOnBankRow(item.bank_match.evidence_level) ? item.bank_match.transaction_id : null,
        kind: resolveInboxKind({ kind_hint: item.kind_hint ?? null, extracted_data: item.extracted_data }),
      }
    })
}

const SUGGESTIONS_KEY = `${TO_BOOK_CACHE_PREFIX}suggestions`
const LEDGER_EXPLAINED_KEY = `${TO_BOOK_CACHE_PREFIX}ledger-explained`
const NO_SUGGESTIONS: ToBookSuggestionSources = {}
const NO_ROWS_EXPLAINED: ReadonlySet<string> = new Set()
const NO_READY_MATCHES: ReadyMatch[] = []
const NO_ITEMS: readonly InkorgItem[] = []
const NO_BANK_ROWS: readonly ToBookBankRow[] = []

/** What the suggestions read answers: the match each row shows, and the counterparts behind the pointers. */
interface ToBookSuggestionRead {
  found: ToBookSuggestionSources
  /** The invoices and verifikat the pointers name that still take a match, for the ready-made matches. */
  counterparts: ReadyMatchCounterparts
}
const NO_SUGGESTION_READ: ToBookSuggestionRead = { found: NO_SUGGESTIONS, counterparts: NO_READY_MATCH_COUNTERPARTS }

/** A short stand-in for the rows a read was made for, so the suggestions are read again when the rows change. */
function rowsSignature(rows: readonly ToBookBankRow[]): string {
  let hash = 5381
  for (const row of rows) {
    for (let i = 0; i < row.id.length; i++) hash = ((hash << 5) + hash + row.id.charCodeAt(i)) | 0
  }
  return `${rows.length}:${hash}`
}

/** An advisory read: a failure is logged and answers null, so its rows show no suggestion. */
async function advisory<T>(what: string, read: Promise<T>): Promise<T | null> {
  try {
    return await read
  } catch (error) {
    console.error(`[to-book] ${what} read failed`, error)
    return null
  }
}

/**
 * What the product already has a match for among the open bank rows: the
 * reads Bankrader makes for its own rows (components/transactions/
 * potential-matches.ts, lib/transactions/salary-run-payouts.ts). Each is
 * advisory: one that fails leaves its rows without a suggestion, as on
 * Bankrader, and never fails the list.
 */
async function readSuggestions(companyId: string, rows: readonly ToBookBankRow[]): Promise<ToBookSuggestionRead> {
  if (rows.length === 0) return NO_SUGGESTION_READ
  const supabase = createClient()
  const asked = rows.map((r) => ({
    id: r.id,
    date: r.date,
    amount: r.amount,
    currency: r.currency,
    description: r.description,
    merchant_name: r.merchant_name ?? null,
    is_business: r.is_business ?? null,
    journal_entry_id: r.journal_entry_id ?? null,
    is_ignored: r.is_ignored ?? false,
    cash_account_id: r.cash_account_id,
    // A row already matched to an invoice is not suggested one again.
    potential_invoice_id: r.invoice_id ? null : (r.potential_invoice_id ?? null),
    potential_supplier_invoice_id: r.supplier_invoice_id ? null : (r.potential_supplier_invoice_id ?? null),
    potential_rot_rut_payout_request_id: r.potential_rot_rut_payout_request_id ?? null,
    potential_journal_entry_id: r.potential_journal_entry_id ?? null,
  }))
  const [matches, expenses, salary] = await Promise.all([
    advisory('potential matches', fetchPotentialMatches(supabase, companyId, asked)),
    advisory('expense payouts', fetchExpensePayoutMatches(supabase, companyId, asked)),
    advisory('salary run payouts', findSalaryRunPayouts(supabase, companyId, asked)),
  ])

  const invoices = new Map<string, { number: string | null }>()
  const supplierInvoices = new Map<string, { number: string | null }>()
  const vouchers = new Map<string, { journalEntryId: string; voucher: string }>()
  const rotRut = new Set<string>()
  const counterparts = {
    invoices: new Map<string, ReadyCounterpartInvoice>(),
    supplierInvoices: new Map<string, ReadyCounterpartInvoice>(),
    vouchers: new Map<string, ReadyCounterpartVoucher>(),
  }
  if (matches) {
    for (const invoice of Object.values(matches.invoiceMap)) {
      counterparts.invoices.set(invoice.id, {
        id: invoice.id,
        number: invoice.invoice_number ?? null,
        counterparty: invoice.customer?.name ?? null,
        date: invoice.invoice_date ?? null,
        remaining: Number(invoice.remaining_amount),
        currency: invoice.currency,
      })
    }
    for (const invoice of Object.values(matches.supplierInvoiceMap)) {
      counterparts.supplierInvoices.set(invoice.id, {
        id: invoice.id,
        number: invoice.supplier_invoice_number ?? null,
        counterparty: invoice.supplier?.name ?? null,
        date: invoice.invoice_date ?? null,
        remaining: Number(invoice.remaining_amount),
        currency: invoice.currency,
      })
    }
    for (const voucher of Object.values(matches.voucherMap)) {
      counterparts.vouchers.set(voucher.journal_entry_id, {
        id: voucher.journal_entry_id,
        voucher: formatVoucher(voucher),
        date: voucher.entry_date,
      })
    }
    for (const row of asked) {
      const invoice = row.potential_invoice_id ? matches.invoiceMap[row.potential_invoice_id] : undefined
      if (invoice) invoices.set(row.id, { number: invoice.invoice_number ?? null })
      const supplierInvoice = row.potential_supplier_invoice_id
        ? matches.supplierInvoiceMap[row.potential_supplier_invoice_id]
        : undefined
      if (supplierInvoice) supplierInvoices.set(row.id, { number: supplierInvoice.supplier_invoice_number ?? null })
      const voucher = row.potential_journal_entry_id ? matches.voucherMap[row.potential_journal_entry_id] : undefined
      if (voucher) vouchers.set(row.id, { journalEntryId: voucher.journal_entry_id, voucher: formatVoucher(voucher) })
      if (matches.rotRutByTransaction.has(row.id)) rotRut.add(row.id)
    }
  }
  const expensePayouts = new Map<string, { name: string | null }>()
  for (const [id, person] of expenses?.byTransaction ?? []) expensePayouts.set(id, { name: person.claimant_name })
  const salaryRuns = new Map<string, { journalEntryId: string; period: string }>()
  for (const row of asked) {
    const payout = salary?.links.get(row.id)
    // Only a row with a cash account: the match names the bank account (as on Bankrader).
    if (payout && row.cash_account_id) salaryRuns.set(row.id, { journalEntryId: payout.journal_entry_id, period: payout.period })
  }
  const salaryToBook = new Map<string, { href: string; period: string }>()
  for (const [id, run] of salary?.to_book ?? []) salaryToBook.set(id, { href: salaryRunHref(run), period: run.period })
  return { found: { invoices, supplierInvoices, rotRut, expensePayouts, salary: salaryRuns, salaryToBook, vouchers }, counterparts }
}

/**
 * The open rows the ledger already explains (verifikat from the imported
 * bookkeeping that add up to the row): the read behind Bankrader's "från
 * perioden före din migrering" marker. Advisory, so a failed read is no rows.
 */
async function readLedgerExplained(): Promise<ReadonlySet<string>> {
  const explained = await advisory(
    'ledger coverage',
    (async () => {
      const res = await fetch('/api/transactions/migration-coverage')
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const json = (await res.json()) as { data?: { explained_ids?: string[] } }
      return new Set(json.data?.explained_ids ?? [])
    })(),
  )
  return explained ?? NO_ROWS_EXPLAINED
}

const READY_CHECKS_KEY = `${TO_BOOK_CACHE_PREFIX}ready-checks`

/**
 * The questions the single-row doors ask before they confirm, read for the
 * rows the ready-made matches selected (lib/transactions/ready-matches.ts,
 * applyReadyMatchChecks): the payment orders the bank holds for the supplier
 * invoices (checkBankHeldPayments through its route, as the match dialog
 * asks), and for the verifikat proposals who else holds each verifikat
 * (readBankLegHolders) and the verifikat's lines on the company's bank
 * accounts (`cashAccounts`, the reference read; null when it failed). Never
 * rejects: a read that fails answers null, and its rows are left out.
 */
async function readReadyMatchChecks(
  companyId: string,
  candidates: readonly ReadyMatch[],
  cashAccounts: readonly SettlementCashAccount[] | null,
): Promise<ReadyMatchChecks> {
  const supabase = createClient()
  const supplierInvoiceIds = [...new Set(candidates.filter((m) => m.kind === 'supplier_invoice').map((m) => m.counterpartId))]
  const vouchers = candidates.filter((m) => m.kind === 'voucher')
  const voucherIds = [...new Set(vouchers.map((m) => m.counterpartId))]

  const bankHeld = async (): Promise<ReadonlySet<string> | null> => {
    if (supplierInvoiceIds.length === 0) return new Set()
    const answer = await askAboutBankHeldPayments(supplierInvoiceIds, 'bank_row')
    if (answer.failed) return null
    return new Set(answer.warnings.flatMap((w) => (w.supplier_invoice_id ? [w.supplier_invoice_id] : [])))
  }
  const voucherChecks = async (): Promise<Pick<ReadyMatchChecks, 'voucherHolders' | 'voucherLines' | 'cashAccounts'>> => {
    if (voucherIds.length === 0) return { voucherHolders: new Map(), voucherLines: [], cashAccounts: [] }
    // The proposing rows are open, so none of them holds a verifikat: leaving
    // them all out leaves out each row itself, as the confirm does.
    const held = await readBankLegHolders(supabase, companyId, voucherIds, vouchers.map((m) => m.transactionId))
    if (!cashAccounts) return { voucherHolders: held.ok ? held.holders : null, voucherLines: null, cashAccounts: null }
    const accounts = [
      ...new Set([...cashAccounts.flatMap((a) => (a.ledger_account ? [a.ledger_account] : [])), DEFAULT_SETTLEMENT_ACCOUNT]),
    ]
    const lines = await readInSlices<ReadyVoucherLine>(voucherIds, async (slice) => ({
      data: await fetchAllRows<ReadyVoucherLine>(({ from, to }) =>
        supabase
          .from('journal_entry_lines')
          .select('id, journal_entry_id, account_number, debit_amount, credit_amount, currency, amount_in_currency')
          .in('journal_entry_id', slice)
          .in('account_number', accounts)
          .order('id', { ascending: true })
          .range(from, to),
      ),
      error: null,
    }))
    if (lines.error) console.error('[to-book] verifikat lines read failed', lines.error)
    return {
      voucherHolders: held.ok ? held.holders : null,
      voucherLines: lines.error ? null : lines.data,
      cashAccounts,
    }
  }
  const [bankHeldSupplierInvoices, voucher] = await Promise.all([bankHeld(), voucherChecks()])
  return { bankHeldSupplierInvoices, ...voucher }
}

/** A short stand-in for the selected matches, so the checks are read again when they change. */
function matchesSignature(matches: readonly ReadyMatch[]): string {
  return matches.map((m) => `${m.transactionId}:${m.counterpartId}`).join(',')
}

/** The skattekonto events to book, whole, for the booking dialog the list opens them in. */
export interface ToBookSkattekonto {
  rows: SkattekontoTransactionWithSuggestion[]
  /** The company's skattekonto account (1630, or 2012 for an enskild firma that runs it there). */
  account: SkattekontoLedgerAccount
}

const SKATTEKONTO_KEY = `${TO_BOOK_CACHE_PREFIX}skattekonto`
const NO_SKATTEKONTO: ToBookSkattekonto = { rows: [], account: SKATTEKONTO_ACCOUNT_DEFAULT }

/**
 * The open skattekonto events: the read Bankrader's skattekonto rows make,
 * narrowed to open work (isOpenSkattekontoRow, with the opening balance the
 * read answers). A company without the Skatteverket connection has none, nor
 * one that keeps its skattekonto outside the books (skattekontoRowsInBooks).
 */
async function readSkattekonto(): Promise<ToBookSkattekonto> {
  const res = await fetch('/api/extensions/ext/skatteverket/skattekonto/transaktioner')
  if (res.status === 402 || res.status === 403 || res.status === 404) return NO_SKATTEKONTO
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const json = (await res.json()) as {
    data?: {
      booked?: SkattekontoTransactionWithSuggestion[]
      skattekonto_account?: unknown
      opening_balance_date?: unknown
      in_books?: unknown
    }
  }
  const openingDate = typeof json.data?.opening_balance_date === 'string' ? json.data.opening_balance_date : null
  return {
    rows: skattekontoRowsInBooks(json.data).filter((r) => isOpenSkattekontoRow(r, openingDate)),
    account: isSkattekontoLedgerAccount(json.data?.skattekonto_account) ? json.data.skattekonto_account : SKATTEKONTO_ACCOUNT_DEFAULT,
  }
}

export interface ToBookRowsRead {
  rows: ToBookRow[]
  /** The open bank rows as read, behind the bank rows of `rows`. */
  bankRows: readonly ToBookBankRow[]
  /** The inbox's items as read, behind the document rows of `rows` (the documents still being read included). */
  inboxItems: readonly InkorgItem[]
  /** The skattekonto events behind the skattekonto rows. */
  skattekonto: ToBookSkattekonto
  loading: boolean
  failed: boolean
  /** Read both again (the list's Försök igen). */
  retry: () => Promise<unknown>
  /** Read the bank rows again, after one was booked. */
  refreshBankRows: () => Promise<unknown>
  /** Read the skattekonto events again, after one was booked, linked or ignored. */
  refreshSkattekonto: () => Promise<unknown>
  /** Read the inbox's items again, after one left the Inkorg. */
  refreshDocuments: () => Promise<unknown>
  /**
   * The open bank rows whose proposed match is ready to confirm as it stands
   * (lib/transactions/ready-matches.ts), newest first. Empty until the
   * suggestions and the checks behind them are read.
   */
  readyMatches: ReadyMatch[]
  /** The checks behind the ready-made matches are still being read. */
  readyPending: boolean
  /**
   * Every read that decides where a bank row opens has answered for the rows
   * as they stand: the rows, the documents found for them, the rows'
   * suggestions and the ledger's own answer. False while one of them is
   * read, after the rows or the documents failed, and when nothing is read.
   */
  settled: boolean
}

/** Read only when nothing is cached: the booking screen steps through rows the list already read. */
const CACHED_ONLY = { revalidateIfStale: false, revalidateOnFocus: false, revalidateOnReconnect: false } as const

/**
 * Att bokföra's rows (lib/bookkeeping/to-book.ts), read once and shared: the
 * list and the booking screen it opens read the same cache, so stepping to
 * the next row needs no new read (`cachedOnly`; the screen reads the bank
 * rows again after a booking). Opened from Bankrader, whose doors drop the
 * cached read (to-book-cache.ts), the screen reads the rows itself, and
 * only what decides where a bank row opens (`walkOnly`): the bank rows, the
 * documents, the suggestions and the ledger's answer, without the skattekonto
 * events and the ready-made matches' checks. `enabled: false` reads nothing.
 */
export function useToBookRows({
  enabled = true,
  cachedOnly = false,
  walkOnly = false,
}: { enabled?: boolean; cachedOnly?: boolean; walkOnly?: boolean } = {}): ToBookRowsRead {
  const options = cachedOnly ? CACHED_ONLY : undefined
  const companyId = useCompany().company?.id ?? null
  const bank = useSWR(enabled ? BANK_ROWS_KEY : null, readBankRows, options)
  const docs = useSWR(enabled ? DOCUMENTS_KEY : null, readInboxItems, options)
  const skv = useSWR(enabled && !walkOnly ? SKATTEKONTO_KEY : null, readSkattekonto, options)
  // The suggestions belong to the bank rows they were read for: read again when those change.
  const bankRows = bank.data
  const signature = useMemo(() => (bankRows ? rowsSignature(bankRows) : null), [bankRows])
  const suggested = useSWR(
    enabled && companyId && bankRows && signature ? [SUGGESTIONS_KEY, companyId, signature] : null,
    () => readSuggestions(companyId as string, bankRows ?? []),
    options,
  )
  const explained = useSWR(enabled ? LEDGER_EXPLAINED_KEY : null, readLedgerExplained, options)
  const skattekonto = skv.data ?? NO_SKATTEKONTO
  const inboxItems = docs.data ?? NO_ITEMS
  const documents = useMemo(() => toBookDocuments(inboxItems), [inboxItems])
  const found = suggested.data?.found ?? NO_SUGGESTIONS
  const ledger = explained.data ?? NO_ROWS_EXPLAINED
  const rows = useMemo(
    () =>
      buildToBookRows(
        bankRows ?? [],
        documents,
        skattekonto.rows.map((r) => ({ id: r.id, date: r.transaktionsdatum, text: r.transaktionstext, amount: r.belopp_skatteverket })),
        { ...found, ledger },
      ),
    [bankRows, documents, skattekonto.rows, found, ledger],
  )
  // The ready-made matches: selected on what the suggestions read answered,
  // then the single-row doors' own questions, read for the selected rows only.
  const readySelection = useMemo(
    () =>
      !walkOnly && suggested.data && bankRows
        ? selectReadyMatches(bankRows, { ...suggested.data.found, ledger }, suggested.data.counterparts)
        : null,
    [walkOnly, bankRows, suggested.data, ledger],
  )
  const readySignature = readySelection ? matchesSignature(readySelection.ready) : ''
  // Which bank account a verifikat is confirmed on comes from the cash
  // accounts: the checks wait for them, and a failed read checks nothing.
  const cash = useCashAccounts()
  const cashAccounts = cash.error ? null : cash.isLoading ? undefined : cash.cashAccounts
  const cashSignature = cashAccounts ? cashAccounts.map((a) => `${a.id}:${a.ledger_account}:${a.is_primary}`).join(',') : String(cashAccounts)
  const readyChecks = useSWR(
    enabled && companyId && readySelection && readySelection.ready.length > 0 && cashAccounts !== undefined
      ? [READY_CHECKS_KEY, companyId, readySignature, cashSignature]
      : null,
    () => readReadyMatchChecks(companyId as string, readySelection?.ready ?? [], cashAccounts ?? null),
    options,
  )
  const readyMatches = useMemo(
    () => (readySelection && readyChecks.data ? applyReadyMatchChecks(readySelection, readyChecks.data).ready : NO_READY_MATCHES),
    [readySelection, readyChecks.data],
  )
  const readyPending = Boolean(readySelection && readySelection.ready.length > 0 && !readyChecks.data && !readyChecks.error)
  // A row opens where its suggestion says, so the list waits for the
  // suggestions of the rows it shows (never for the ledger's own answer,
  // which is the slow one and arrives on the rows when it comes).
  const suggestionsPending = Boolean(companyId && bankRows && bankRows.length > 0 && !suggested.data && !suggested.error)
  const settled =
    enabled &&
    bankRows !== undefined &&
    !bank.error &&
    docs.data !== undefined &&
    !docs.error &&
    explained.data !== undefined &&
    (bankRows.length === 0 || suggested.data !== undefined)
  return {
    rows,
    bankRows: bankRows ?? NO_BANK_ROWS,
    inboxItems,
    skattekonto,
    loading:
      enabled &&
      ((!bank.data && !bank.error) || (!docs.data && !docs.error) || (!walkOnly && !skv.data && !skv.error) || suggestionsPending),
    failed: Boolean(bank.error || docs.error || skv.error),
    retry: () => Promise.all([bank.mutate(), docs.mutate(), skv.mutate(), suggested.mutate(), explained.mutate()]),
    refreshBankRows: () => Promise.all([bank.mutate(), explained.mutate()]),
    refreshSkattekonto: () => skv.mutate(),
    refreshDocuments: () => docs.mutate(),
    readyMatches,
    readyPending,
    settled,
  }
}
