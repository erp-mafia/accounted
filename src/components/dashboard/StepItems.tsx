'use client'

import { useContext, useEffect, useState } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { RowFailure } from '@/components/ui/row-failure'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { LIST_BLEED_CLASS, QUIET_LINK_CLASS, TD_CLASS, TH_CLASS } from '@/components/ui/dry-table'
import { pressRowLink } from '@/components/ui/row-press'
import { createClient } from '@/lib/supabase/client'
import { useCompanyOptional } from '@/contexts/CompanyContext'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { filterOverdueInvoices } from '@/lib/invoices/overdue'
import { isAwaitingAttestInList, isToPayInList, type ListTabInvoice } from '@/lib/supplier-invoices/list-tabs'
import { cn, formatDate } from '@/lib/utils'
import { amountText } from './att-gora-views'
import { StepSummarySink } from './need-count'
import { DoorMark, useDoorName } from '@/components/inkorg/door-icon'
import { doorOf, itemHeadline, queueFor, type InkorgItem } from '@/lib/inkorg/items'
import type { IntakeSourceId } from '@/lib/intake/sources'
import { INKORG_FOCUS_QUERY, INKORG_HREF } from '@/lib/inkorg/flag'
import { PAYMENT_STATUSES_TO_BOOK, SETTLEMENT_STATUSES_TO_BOOK } from '@/lib/collections/settlements-ui'
import { filterOpenDeadlines } from '@/lib/deadlines/open'
import { filterTypeQuestions } from '@/lib/documents/type-questions'
import { bookedDeclarationFor, readBookedDeclarations, type BookedDeclaration } from '@/lib/tax/skattekonto-declared-periods'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { useToast } from '@/components/ui/use-toast'
import { ToastAction } from '@/components/ui/toast'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { readSkattekontoOpeningDate, whereSkattekontoRowOpen } from '@/lib/skatteverket/skattekonto-open-rows'
import { readSkattekontoInBooksOrDefault } from '@/lib/company/skattekonto-in-books'
import { bookingScreenHref } from '@/lib/bookkeeping/booking-screen'
import { buildToBookRows, toBookListHref, toBookScreenSubject, TO_BOOK_RETURN_PARAM, type ToBookBankRow } from '@/lib/bookkeeping/to-book'
import { isFeedConnectorRow } from '@/lib/bookkeeping/feed-rows'
import type { WorklistCounts } from '@/lib/worklist/types'
import { readInboxItems, toBookDocuments } from '@/components/bookkeeping/to-book-documents'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { roundOre } from '@/lib/money'

/**
 * What stands behind a count row, inside its Börja step: the first few items
 * (name, date, amount, each opening the item) and "Visa alla N" to the page
 * the row leads to. One bounded read per kind, through the read
 * the destination page makes or the predicate its count is defined by
 * (lib/worklist/categories.ts), never a new route:
 *
 *   attest              GET /api/supplier-invoices?status=unsettled, narrowed with
 *                       the Registrerade rule (lib/supplier-invoices/list-tabs)
 *   to_pay              GET /api/supplier-invoices?status=to_pay (the Att betala tab)
 *   overdue             invoices, the Förfallna rule (lib/invoices/overdue)
 *   missing_underlag    GET /api/bookkeeping/journal-entries?missing_underlag=true
 *   inbox               GET /api/extensions/ext/invoice-inbox/items?limit=200, the
 *                       read Inkommande makes, in its Behöver dig queue order
 *   bank_rows, matches  transactions not yet booked (and with a proposed match)
 *   bank_rows, to_book  in a company that moved here with its books: the bank
 *                       rows after the day those books end first, and none the
 *                       books already hold (firstBankRows)
 *   to_book             what Att bokföra lists, the three its count adds up:
 *                       the open bank rows (open_bank_rows), each opening the
 *                       booking screen, the documents without a bank row
 *                       (the list's own read), each opening in Inkommande,
 *                       and the open skattekonto events, each opening the
 *                       list under Skattekonto (Att bokföra's row, with the
 *                       booking screen switched on)
 *   skattekonto         skattekonto_transactions booked at Skatteverket, no verifikat
 *   settlements, collected_payments, collection_decision, collection_attention
 *                       the collection tables, by the statuses the counts use
 *   held_documents, unclassified, field_review
 *                       the arkiv tables, by the predicates the counts use
 *   peppol_failed       the peppol_failed_invoice_ids RPC, then those invoices
 *   deadlines           open deadlines that need action or are overdue; one whose
 *                       declaration Skatteverket has booked says so, and one
 *                       press marks it as filed (the one action here)
 *   agreement_missed    agreement_obligations with status missed
 *   given               rows the page already holds (a batch, the bank consents)
 *
 * Every table read goes through the session client (RLS) with the company
 * filter and a limit of STEP_ITEMS_CAP, oldest or soonest first.
 */

export type StepItemsKind =
  | 'attest'
  | 'to_pay'
  | 'overdue'
  | 'missing_underlag'
  | 'inbox'
  | 'bank_rows'
  | 'to_book'
  | 'matches'
  | 'skattekonto'
  | 'settlements'
  | 'collected_payments'
  | 'collection_decision'
  | 'collection_attention'
  | 'held_documents'
  | 'unclassified'
  | 'field_review'
  | 'peppol_failed'
  | 'deadlines'
  | 'agreement_missed'
  | 'given'

export const STEP_ITEMS_CAP = 8

/** How many inbox items the step asks Inkommande's read for: the newest, which hold every open one of an ordinary inbox. */
const INBOX_READ_LIMIT = 200

export interface StepItem {
  id: string
  name: string
  date: string | null
  amount: number | null
  currency: string | null
  href: string
  /** An inbox document: the door it came through. */
  door?: IntakeSourceId
  /** A moms or AGI deadline whose declaration Skatteverket has booked: which, and the day. */
  booked?: Pick<BookedDeclaration, 'kind' | 'booked_on'>
}

/** What a step's table tells the step's fields: the earliest date, and the sum when every item is listed. */
export interface StepItemsSummary {
  earliest: string | null
  sum: { value: number; currency: string | null } | null
}

export type SupplierInvoiceRow = ListTabInvoice & {
  id: string
  supplier?: { name?: string | null } | null
  supplier_invoice_number?: string | null
  arrival_number?: number | null
  total?: number | null
  currency?: string | null
}

/** A supplier invoice as a step item: the supplier and its invoice number, what is left to pay, the due date. */
export function supplierInvoiceItem(row: SupplierInvoiceRow): StepItem {
  const number = row.supplier_invoice_number?.trim() || (row.arrival_number != null ? `#${row.arrival_number}` : '')
  return {
    id: row.id,
    name: [row.supplier?.name?.trim(), number].filter(Boolean).join(' · '),
    date: row.due_date ?? null,
    amount: row.remaining_amount ?? row.total ?? null,
    currency: row.currency ?? null,
    href: `/supplier-invoices/${row.id}`,
  }
}

/**
 * A deadline as a step item. One whose declaration Skatteverket has booked
 * has no due date to show: it is not late, and the step's earliest date is
 * that of the others.
 */
export function deadlineItem(row: Row, booked: readonly BookedDeclaration[], href: string): StepItem {
  const declaration = bookedDeclarationFor(
    { tax_deadline_type: text(row.tax_deadline_type), tax_period: text(row.tax_period) },
    booked,
  )
  return {
    id: String(row.id),
    name: text(row.title),
    date: declaration ? null : text(row.due_date) || null,
    amount: null,
    currency: null,
    href,
    ...(declaration ? { booked: { kind: declaration.kind, booked_on: declaration.booked_on } } : {}),
  }
}

/** Soonest first; a row without a date last. */
export function byDate(a: StepItem, b: StepItem): number {
  if (a.date === b.date) return 0
  if (!a.date) return 1
  if (!b.date) return -1
  return a.date < b.date ? -1 : 1
}

async function loadSupplierInvoices(kind: 'attest' | 'to_pay'): Promise<StepItem[]> {
  // Att betala is asked for as the tab asks (the route narrows it); Registrerade
  // reads what is not settled, since an invoice to attest never is.
  const res = await fetch(`/api/supplier-invoices?status=${kind === 'to_pay' ? 'to_pay' : 'unsettled'}`)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const rows = ((await res.json()).data ?? []) as SupplierInvoiceRow[]
  return rows.filter(kind === 'attest' ? isAwaitingAttestInList : isToPayInList).map(supplierInvoiceItem).sort(byDate)
}

async function loadMissingUnderlag(): Promise<StepItem[]> {
  const res = await fetch(`/api/bookkeeping/journal-entries?missing_underlag=true&limit=${STEP_ITEMS_CAP}`)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const rows = ((await res.json()).data ?? []) as Array<{
    id: string
    voucher_series: string | null
    voucher_number: number | null
    entry_date: string
    description: string | null
  }>
  return rows.map((row) => ({
    id: row.id,
    name: [row.voucher_number != null ? formatVoucher(row) : null, row.description].filter(Boolean).join(' · '),
    date: row.entry_date,
    amount: null,
    currency: null,
    href: `/bookkeeping/${row.id}`,
  }))
}

async function loadOverdueInvoices(companyId: string): Promise<StepItem[]> {
  const supabase = createClient()
  const { data, error } = await filterOverdueInvoices(
    supabase
      .from('invoices')
      .select('id, invoice_number, due_date, remaining_amount, total, currency, customer:customers(name)')
      .eq('company_id', companyId),
  )
    .order('due_date', { ascending: true })
    .limit(STEP_ITEMS_CAP)
  if (error) throw new Error(error.message)
  type Row = {
    id: string
    invoice_number: string | null
    due_date: string | null
    remaining_amount: number | null
    total: number | null
    currency: string | null
    customer: { name: string | null } | { name: string | null }[] | null
  }
  return ((data ?? []) as Row[]).map((row) => {
    const customer = Array.isArray(row.customer) ? row.customer[0] : row.customer
    return {
      id: row.id,
      name: [customer?.name, row.invoice_number].filter(Boolean).join(' · '),
      date: row.due_date,
      amount: row.remaining_amount ?? row.total,
      currency: row.currency,
      href: `/invoices/${row.id}`,
    }
  })
}

/**
 * The Inkommande address that opens one document in its focus view
 * (InkorgPage reads `fokus`), with the list to return to when it was opened
 * from Att bokföra (`tillbaka`, InkorgPage reads it through toBookReturnPath).
 */
export function inboxFocusHref(href: string, id: string, back?: string | null): string {
  if (href !== INKORG_HREF) return href
  const params = new URLSearchParams({ [INKORG_FOCUS_QUERY]: id })
  if (back) params.set(TO_BOOK_RETURN_PARAM, back)
  return `${INKORG_HREF}?${params}`
}

/** An inbox item as a step item: what it is, the door it came through, when it came in, the amount read off it. */
export function inboxStepItem(item: InkorgItem, href: string): StepItem {
  const head = itemHeadline(item)
  return {
    id: item.id,
    name: head.name ?? item.email_from?.trim() ?? '',
    date: item.created_at,
    amount: head.amount,
    currency: head.amount == null ? null : head.currency,
    href: inboxFocusHref(href, item.id),
    door: doorOf(item),
  }
}

async function loadInbox(href: string): Promise<StepItem[]> {
  const res = await fetch(`/api/extensions/ext/invoice-inbox/items?limit=${INBOX_READ_LIMIT}`)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const json = (await res.json()) as { data?: { items?: InkorgItem[] } }
  // Behöver dig, in the order Inkommande walks it: the step's first row is the one the primary opens.
  return queueFor(json.data?.items ?? [], { kind: 'need' }).map((item) => inboxStepItem(item, href))
}

type Row = Record<string, unknown>
type PreviousSystem = WorklistCounts['previousSystem'] | null

/**
 * The bank rows the previous system already booked: the ones the lists offer
 * to mark as booked there, which Hem counts in a row of their own. Asked for
 * only when there are any. When they cannot be read no row is left out: work
 * is never hidden on a failed read.
 */
async function bookedInPreviousSystem(previousSystem: PreviousSystem): Promise<ReadonlySet<string>> {
  if (!previousSystem || previousSystem.rows === 0) return new Set()
  try {
    const res = await fetch('/api/transactions/previous-system')
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const json = (await res.json()) as { data?: { transaction_ids?: string[] } }
    return new Set(json.data?.transaction_ids ?? [])
  } catch (err) {
    console.warn('[StepItems] the rows the previous system booked could not be read; listing every open row', err)
    return new Set()
  }
}

/** What a read of bank rows is narrowed, ordered and cut with. */
interface BankRowRead extends PromiseLike<{ data: unknown; error: { message: string } | null }> {
  gt(column: string, value: string): BankRowRead
  lte(column: string, value: string): BankRowRead
  order(column: string, options: { ascending: boolean }): BankRowRead
  limit(count: number): BankRowRead
}

/**
 * The bank rows a step opens on: the oldest. In a company that moved here
 * with its books the oldest are from before the move, so there the rows after
 * the day the books end come first, then the older ones the books do not hold
 * (`booked` are those they do). A payment feed's row is never left out: Hem
 * counts it as one to book.
 */
async function firstBankRows(read: () => BankRowRead, previousSystem: PreviousSystem = null, booked: ReadonlySet<string> = new Set()): Promise<Row[]> {
  const oldest = async (query: BankRowRead, limit: number): Promise<Row[]> => {
    const { data, error } = await query.order('date', { ascending: true }).order('id', { ascending: true }).limit(limit)
    if (error) throw new Error(error.message)
    return (data ?? []) as Row[]
  }
  if (!previousSystem) return oldest(read(), STEP_ITEMS_CAP)
  const [later, older] = await Promise.all([
    oldest(read().gt('date', previousSystem.booksEnd), STEP_ITEMS_CAP),
    // As many more as can be left out, so the first ones that stay are among them.
    oldest(read().lte('date', previousSystem.booksEnd), STEP_ITEMS_CAP + booked.size),
  ])
  const toBook = older.filter((r) => !booked.has(String(r.id)) || isFeedConnectorRow({ import_source: text(r.import_source) || null }))
  return [...later, ...toBook.slice(0, STEP_ITEMS_CAP)]
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')
const num = (value: unknown): number | null => {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value !== '' ? Number(value) : NaN
  return Number.isFinite(n) ? n : null
}
const one = (value: unknown): Row | null => (Array.isArray(value) ? ((value[0] as Row | undefined) ?? null) : ((value as Row | null) ?? null))
const joined = (...parts: unknown[]): string => parts.map(text).filter(Boolean).join(' · ')

/** An invoice embedded in a row (its number and its customer). */
const invoiceName = (invoice: unknown): string => {
  const inv = one(invoice)
  return joined(one(inv?.customer)?.name, inv?.invoice_number)
}

/**
 * The table reads, one per kind: the predicate is the count's own
 * (lib/worklist/categories.ts), the order oldest or soonest first, the limit
 * STEP_ITEMS_CAP.
 */
/**
 * The page a booking screen opened from a step returns to: the view the step
 * was opened in, Börja on its step included, so the person goes on from the
 * same place (safeReturnPath keeps any view of Hem).
 */
function stepBack(): string {
  return `${window.location.pathname}${window.location.search}`
}

export async function loadFromTables(
  kind: StepItemsKind,
  companyId: string,
  href: string,
  exceptIds: readonly string[] = [],
  previousSystem: PreviousSystem = null,
): Promise<StepItem[]> {
  const supabase = createClient()
  const rows = async (query: PromiseLike<{ data: unknown; error: { message: string } | null }>): Promise<Row[]> => {
    const { data, error } = await query
    if (error) throw new Error(error.message)
    return (data ?? []) as Row[]
  }
  switch (kind) {
    case 'to_book': {
      // What Att bokföra lists (lib/bookkeeping/to-book.ts buildToBookRows),
      // oldest first: the open bank rows, the documents without a bank row
      // and the open skattekonto events, the three the row's count adds up
      // (need-rows.ts). A receipt found for an open bank row is that row, as
      // on the list, however new the row is: those rows are read too. One
      // found for a row the previous system booked waits with that row.
      const back = stepBack()
      const booked = await bookedInPreviousSystem(previousSystem)
      const [oldest, inbox, skattekonto] = await Promise.all([
        firstBankRows(
          () => supabase.from('open_bank_rows').select('id, date, description, amount, currency, cash_account_id, document_id, import_source').eq('company_id', companyId),
          previousSystem,
          booked,
        ),
        readInboxItems().then(toBookDocuments),
        loadFromTables('skattekonto', companyId, toBookListHref('skattekonto')),
      ])
      const documents = inbox.filter((d) => !d.bankMatchTransactionId || !booked.has(d.bankMatchTransactionId))
      const read = new Set(oldest.map((r) => String(r.id)))
      const paired = [...new Set(documents.map((d) => d.bankMatchTransactionId))].filter((id): id is string => !!id && !read.has(id))
      const pairedRows = await readInSlices<Row>(paired, (slice) =>
        supabase.from('open_bank_rows').select('id, date, description, amount, currency, cash_account_id, document_id').eq('company_id', companyId).in('id', slice),
      )
      if (pairedRows.error) throw new Error(pairedRows.error.message)
      const bankRows = [...oldest, ...pairedRows.data].map(
        (r): ToBookBankRow => ({
          id: String(r.id),
          date: text(r.date),
          description: text(r.description),
          amount: num(r.amount) ?? 0,
          currency: text(r.currency) || null,
          cash_account_id: text(r.cash_account_id) || null,
          document_id: text(r.document_id) || null,
        }),
      )
      const listed = buildToBookRows(bankRows, documents).map(
        (row): StepItem => ({
          id: row.transactionId ?? (row.inboxItemId as string),
          name: row.name,
          date: row.date,
          amount: row.amount,
          currency: row.currency,
          href:
            row.kind === 'bank'
              ? bookingScreenHref(toBookScreenSubject(row), back)
              : inboxFocusHref(INKORG_HREF, row.inboxItemId as string),
        }),
      )
      const items = [...listed, ...skattekonto].sort(byDate)
      if (!previousSystem) return items.slice(0, STEP_ITEMS_CAP)
      // The bank rows from before the move come last. Not cut: the step reads its oldest date off all of them.
      const older = new Set(bankRows.filter((r) => r.date <= previousSystem.booksEnd).map((r) => r.id))
      return [...items.filter((item) => !older.has(item.id)), ...items.filter((item) => older.has(item.id))]
    }
    case 'bank_rows':
    case 'matches': {
      const unbooked = () =>
        supabase
          .from('transactions')
          .select('id, date, description, amount, currency, import_source')
          .eq('company_id', companyId)
          .is('is_business', null)
          .eq('is_ignored', false)
      const matched = () =>
        unbooked().or('potential_invoice_id.not.is.null,potential_supplier_invoice_id.not.is.null,potential_rot_rut_payout_request_id.not.is.null')
      // A match is confirmed whatever its row's date.
      const first = kind === 'matches' ? firstBankRows(matched) : firstBankRows(unbooked, previousSystem, await bookedInPreviousSystem(previousSystem))
      return (await first).map((r) => ({
        id: String(r.id),
        name: text(r.description),
        date: text(r.date) || null,
        amount: num(r.amount),
        currency: text(r.currency) || null,
        href: `/transactions?highlight=${r.id}`,
      }))
    }
    case 'skattekonto': {
      // The count's own reading: a skattekonto kept outside the books lists
      // nothing, and a row before the IB on the skattekonto account is
      // carried by it, so it is never listed as work. An IB that cannot be
      // read lists every open row, as the count does.
      if (!(await readSkattekontoInBooksOrDefault(supabase, companyId))) return []
      const openingDate = await readSkattekontoOpeningDate(supabase, companyId).catch((err: unknown) => {
        console.warn('[StepItems] skattekonto opening balance read failed; listing every open row', err)
        return null
      })
      return (
        await rows(
          whereSkattekontoRowOpen(
            supabase
              .from('skattekonto_transactions')
              .select('id, transaktionsdatum, transaktionstext, belopp_skatteverket')
              .eq('company_id', companyId),
            openingDate,
          )
            .order('transaktionsdatum', { ascending: true })
            .limit(STEP_ITEMS_CAP),
        )
      ).map((r) => ({ id: String(r.id), name: text(r.transaktionstext), date: text(r.transaktionsdatum) || null, amount: num(r.belopp_skatteverket), currency: null, href }))
    }
    case 'settlements':
      return (
        await rows(
          supabase
            .from('collection_settlements')
            .select('id, payment_date, bank_reference, provider_settlement_ref, amount, currency')
            .eq('company_id', companyId)
            .in('status', [...SETTLEMENT_STATUSES_TO_BOOK])
            .order('payment_date', { ascending: true })
            .limit(STEP_ITEMS_CAP),
        )
      ).map((r) => ({
        id: String(r.id),
        name: text(r.bank_reference) || text(r.provider_settlement_ref),
        date: text(r.payment_date) || null,
        amount: num(r.amount),
        currency: text(r.currency) || null,
        href: `/invoices/settlements?settlement=${r.id}`,
      }))
    case 'collected_payments':
      return (
        await rows(
          supabase
            .from('collection_collected_payments')
            .select('id, paid_at, provider_payment_ref, total, invoice:invoices(invoice_number, customer:customers(name))')
            .eq('company_id', companyId)
            .in('status', [...PAYMENT_STATUSES_TO_BOOK])
            .order('paid_at', { ascending: true })
            .limit(STEP_ITEMS_CAP),
        )
      ).map((r) => ({
        id: String(r.id),
        name: invoiceName(r.invoice) || text(r.provider_payment_ref),
        date: text(r.paid_at) || null,
        amount: num(r.total),
        currency: null,
        href: `/invoices/settlements?payment=${r.id}`,
      }))
    case 'collection_decision':
    case 'collection_attention': {
      let query = supabase
        .from('collection_cases')
        .select('id, invoice_id, next_action_date, outstanding_total, currency, provider_case_number, invoice:invoices(invoice_number, customer:customers(name))')
        .eq('company_id', companyId)
      if (kind === 'collection_decision') {
        query = query.eq('is_open', true).eq('stage', 'awaiting_decision')
      } else {
        const { data: ids, error } = await supabase.rpc('collection_attention_case_ids', { p_company_id: companyId })
        if (error) throw new Error(error.message)
        const caseIds = (Array.isArray(ids) ? ids : []).map((id) => (typeof id === 'string' ? id : String((id as Row)?.id ?? ''))).filter(Boolean)
        if (caseIds.length === 0) return []
        query = query.in('id', caseIds.slice(0, 100))
      }
      return (await rows(query.order('next_action_date', { ascending: true, nullsFirst: false }).limit(STEP_ITEMS_CAP))).map((r) => ({
        id: String(r.id),
        name: invoiceName(r.invoice) || text(r.provider_case_number),
        date: text(r.next_action_date) || null,
        amount: num(r.outstanding_total),
        currency: text(r.currency) || null,
        href: r.invoice_id ? `/invoices/${r.invoice_id}` : href,
      }))
    }
    case 'held_documents':
      return (
        await rows(
          supabase
            .from('document_attachments')
            .select('id, file_name, created_at')
            .eq('company_id', companyId)
            .eq('admission_state', 'held')
            .order('created_at', { ascending: true })
            .limit(STEP_ITEMS_CAP),
        )
      ).map((r) => ({ id: String(r.id), name: text(r.file_name), date: text(r.created_at) || null, amount: null, currency: null, href: `/arkiv/dokument/${r.id}` }))
    case 'unclassified':
      return (
        await rows(
          filterTypeQuestions(
            supabase
              .from('document_classifications')
              .select('id, document_id, created_at, document_attachments!inner(file_name, created_at)')
              .eq('company_id', companyId),
          )
            .order('created_at', { ascending: true })
            .limit(STEP_ITEMS_CAP),
        )
      ).map((r) => {
        const doc = one(r.document_attachments)
        return { id: String(r.id), name: text(doc?.file_name), date: text(doc?.created_at) || text(r.created_at) || null, amount: null, currency: null, href }
      })
    case 'field_review':
      return (
        await rows(
          supabase
            .from('document_extractions')
            .select('id, document_id, created_at, document:document_attachments(file_name)')
            .eq('company_id', companyId)
            .eq('is_current', true)
            .not('review_fields', 'eq', '{}')
            .order('created_at', { ascending: true })
            .limit(STEP_ITEMS_CAP),
        )
      ).map((r) => ({ id: String(r.id), name: text(one(r.document)?.file_name), date: text(r.created_at) || null, amount: null, currency: null, href }))
    case 'peppol_failed': {
      const { data: ids, error } = await supabase.rpc('peppol_failed_invoice_ids', { p_company_id: companyId, p_limit: STEP_ITEMS_CAP })
      if (error) throw new Error(error.message)
      const invoiceIds = ((ids ?? []) as unknown[]).filter((id): id is string => typeof id === 'string')
      if (invoiceIds.length === 0) return []
      return (
        await rows(
          supabase
            .from('invoices')
            .select('id, invoice_number, invoice_date, total, currency, customer:customers(name)')
            .eq('company_id', companyId)
            .in('id', invoiceIds)
            .order('invoice_date', { ascending: true })
            .limit(STEP_ITEMS_CAP),
        )
      ).map((r) => ({
        id: String(r.id),
        name: joined(one(r.customer)?.name, r.invoice_number),
        date: text(r.invoice_date) || null,
        amount: num(r.total),
        currency: text(r.currency) || null,
        href: `/invoices/${r.id}`,
      }))
    }
    case 'deadlines': {
      const needing = filterOpenDeadlines(
        supabase.from('deadlines').select('id, title, due_date, tax_deadline_type, tax_period').eq('company_id', companyId),
      ).in('status', ['action_needed', 'overdue'])
      const [deadlines, booked] = await Promise.all([
        rows(
          (exceptIds.length > 0 ? needing.not('id', 'in', `(${exceptIds.join(',')})`) : needing)
            .order('due_date', { ascending: true })
            .limit(STEP_ITEMS_CAP),
        ),
        // An addition to the list: a failed read leaves the list without it.
        readBookedDeclarations(supabase, companyId).catch((): BookedDeclaration[] => []),
      ])
      return deadlines.map((r) => deadlineItem(r, booked, href))
    }
    case 'agreement_missed':
      return (
        await rows(
          supabase
            .from('agreement_obligations')
            .select('id, agreement_id, due_on, amount, currency, agreement:agreements(title, counterparty_name)')
            .eq('company_id', companyId)
            .eq('status', 'missed')
            .order('due_on', { ascending: true })
            .limit(STEP_ITEMS_CAP),
        )
      ).map((r) => {
        const agreement = one(r.agreement)
        return {
          id: String(r.id),
          name: joined(agreement?.counterparty_name, agreement?.title),
          date: text(r.due_on) || null,
          amount: num(r.amount),
          currency: text(r.currency) || null,
          href: r.agreement_id ? `/arkiv/avtal/${r.agreement_id}` : href,
        }
      })
    default:
      return []
  }
}

/** The earliest date among the items, and their sum when all of them are listed in one currency. */
export function summarize(items: readonly StepItem[], total: number): StepItemsSummary {
  const dates = items.map((item) => item.date?.slice(0, 10)).filter((d): d is string => !!d)
  const earliest = dates.length > 0 ? dates.reduce((min, d) => (d < min ? d : min)) : null
  const complete = items.length > 0 && items.length >= total
  const currencies = new Set(items.map((item) => item.currency ?? 'SEK'))
  const sum =
    complete && currencies.size === 1 && items.every((item) => item.amount != null)
      ? { value: roundOre(items.reduce((acc, item) => acc + (item.amount as number), 0)), currency: [...currencies][0] }
      : null
  return { earliest, sum }
}

/** Which word heads the date column: when it falls due, when it came in, else the date. */
const DATE_HEAD: Partial<Record<StepItemsKind, 'fact_due' | 'col_arrived'>> = {
  attest: 'fact_due',
  to_pay: 'fact_due',
  overdue: 'fact_due',
  deadlines: 'fact_due',
  agreement_missed: 'fact_due',
  given: 'fact_due',
  inbox: 'col_arrived',
  held_documents: 'col_arrived',
  unclassified: 'col_arrived',
  field_review: 'col_arrived',
}

/** The kinds that are never money: their table has no amount column. */
const NO_AMOUNT: ReadonlySet<StepItemsKind> = new Set(['missing_underlag', 'held_documents', 'unclassified', 'field_review', 'deadlines'])

export function StepItems({
  kind,
  total,
  href,
  items: given,
  exceptIds,
  previousSystem,
  onActed,
}: {
  kind: StepItemsKind
  total: number
  href: string
  /** kind 'given': the rows, which the page already holds. */
  items?: StepItem[]
  /** kind 'deadlines': those another row already tells of, left out here as they are of `total`. */
  exceptIds?: readonly string[]
  /** kinds 'to_book' and 'bank_rows': what the previous system already booked, left out here as it is of `total`. */
  previousSystem?: PreviousSystem
  /** An item was dealt with here: the page's counts are read again. */
  onActed?: () => void
}) {
  const t = useTranslations('hem')
  const tCommon = useTranslations('common')
  // A booked declaration is worded and marked as filed as on Frister.
  const tDeadlines = useTranslations('deadlines')
  const errorLocale = useLocale() as ErrorLocale
  const { canWrite, lockedTitle } = useViewerLock()
  const { toast } = useToast()
  // An unread document is named as Inkommande names it.
  const tInkorg = useTranslations('inkorg')
  const doorName = useDoorName()
  const companyId = useCompanyOptional()?.company?.id ?? null
  const tellStep = useContext(StepSummarySink)
  const [state, setState] = useState<{ status: 'loading' } | { status: 'error' } | { status: 'ready'; items: StepItem[] }>({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const [markingId, setMarkingId] = useState<string | null>(null)
  const [markError, setMarkError] = useState<string | null>(null)

  /** Marks the deadline as filed on the day Skatteverket booked it, or (no day) puts it back: the tick Frister makes. */
  async function setFiled(item: StepItem, bookedOn: string | null) {
    setMarkingId(item.id)
    setMarkError(null)
    try {
      const res = await fetch(`/api/deadlines/${item.id}/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bookedOn ? { is_completed: true, done_on: bookedOn } : { is_completed: false }),
      })
      if (!res.ok) {
        const message = getErrorMessage(await res.json().catch(() => null), { locale: errorLocale, statusCode: res.status })
        // The step may be gone when Ångra is pressed: that refusal is a toast.
        if (bookedOn) setMarkError(message)
        else toast({ title: tDeadlines('undo_failed'), description: message, variant: 'destructive' })
        return
      }
      if (bookedOn) {
        setState((prev) => (prev.status === 'ready' ? { status: 'ready', items: prev.items.filter((other) => other.id !== item.id) } : prev))
        toast({
          title: tDeadlines('marked_filed', { title: item.name }),
          action: (
            <ToastAction altText={tDeadlines('undo')} onClick={() => void setFiled(item, null)}>
              {tDeadlines('undo')}
            </ToastAction>
          ),
        })
      } else {
        setAttempt((n) => n + 1)
        toast({ title: tDeadlines('marked_not_done', { title: item.name }) })
      }
      onActed?.()
    } catch (err) {
      const message = getErrorMessage(err, { locale: errorLocale })
      if (bookedOn) setMarkError(message)
      else toast({ title: tDeadlines('undo_failed'), description: message, variant: 'destructive' })
    } finally {
      setMarkingId(null)
    }
  }

  // One string, so a new array with the same ids does not read the list again.
  const except = exceptIds?.join(',') ?? ''
  // The same: its two figures, not the object they come in.
  const booksEnd = previousSystem?.booksEnd ?? null
  const bookedBefore = previousSystem?.rows ?? 0
  useEffect(() => {
    if (kind === 'given') return
    let live = true
    const needsCompany = () => (companyId ? companyId : null)
    const load: Promise<StepItem[]> =
      kind === 'missing_underlag'
        ? loadMissingUnderlag()
        : kind === 'attest' || kind === 'to_pay'
          ? loadSupplierInvoices(kind)
          : kind === 'inbox'
            ? loadInbox(href)
            : needsCompany()
              ? kind === 'overdue'
                ? loadOverdueInvoices(companyId as string)
                : loadFromTables(kind, companyId as string, href, except ? except.split(',') : [], booksEnd ? { booksEnd, rows: bookedBefore } : null)
              : Promise.reject(new Error('no company'))
    load
      .then((items) => {
        if (live) setState({ status: 'ready', items })
      })
      .catch(() => {
        if (live) setState({ status: 'error' })
      })
    return () => {
      live = false
    }
  }, [kind, companyId, attempt, href, except, booksEnd, bookedBefore])

  const ready = kind === 'given' ? (given ?? []) : state.status === 'ready' ? state.items : null
  // The step's fields say the earliest date and, when every item is listed, the sum.
  useEffect(() => {
    if (ready && tellStep) tellStep(summarize(ready, total))
    // The list is replaced as a whole when it is read again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, total])

  if (!ready && state.status === 'loading') {
    return (
      <LateReveal>
        <div className={LIST_BLEED_CLASS} aria-busy="true">
          {[1, 2, 3, 4].map((i) => (
            <div key={i} className="flex h-11 items-center justify-between gap-4 border-b-hairline px-2">
              <Skeleton className="h-4 w-56" />
              <Skeleton className="h-4 w-20" />
            </div>
          ))}
        </div>
      </LateReveal>
    )
  }
  if (!ready) {
    return (
      <p className="text-[13px] text-muted-foreground">
        {t('step_items_failed')}{' '}
        <button
          type="button"
          className="text-foreground underline underline-offset-[3px]"
          onClick={() => {
            setState({ status: 'loading' })
            setAttempt((n) => n + 1)
          }}
        >
          {tCommon('retry')}
        </button>
      </p>
    )
  }
  if (ready.length === 0) {
    // The count and the list are two reads: one that finds nothing says so and points at the page.
    return (
      <p className="text-[13px] text-muted-foreground">
        {t('step_items_empty')}{' '}
        <Link href={href} className="text-foreground underline underline-offset-[3px]">
          {t('step_open')}
        </Link>
      </p>
    )
  }

  const shown = ready.slice(0, STEP_ITEMS_CAP)
  const dateHead = t(DATE_HEAD[kind] ?? 'fact_date')
  const withAmount = !NO_AMOUNT.has(kind) && shown.some((item) => item.amount != null)
  const withDoor = shown.some((item) => item.door)
  const withBooked = shown.some((item) => item.booked)
  return (
    <div className={LIST_BLEED_CLASS}>
      <table className="w-full border-collapse text-sm">
        <thead>
          <tr>
            <th className={TH_CLASS}>{t('col_what')}</th>
            {withDoor && <th className={cn(TH_CLASS, 'max-sm:hidden')}>{t('col_door')}</th>}
            <th className={cn(TH_CLASS, 'max-sm:hidden')}>{dateHead}</th>
            {withAmount && <th className={cn(TH_CLASS, 'text-right')}>{t('col_amount')}</th>}
            {withBooked && <th className={TH_CLASS} />}
          </tr>
        </thead>
        <tbody>
          {shown.map((item) => (
            <tr key={item.id} className="group cursor-pointer hover:bg-secondary/35" onClick={pressRowLink}>
              <td className={cn(TD_CLASS, 'max-w-0')} data-ph-mask="">
                <span className="flex min-w-0 items-center gap-2">
                  {/* On a phone the door is its mark beside the name; from sm up it has a column with its name. */}
                  {item.door && (
                    <span className="shrink-0 sm:hidden" title={doorName(item.door)}>
                      <DoorMark door={item.door} />
                    </span>
                  )}
                  {/* The name is the link: one tab stop, and a press anywhere on the row presses it (pressRowLink). */}
                  <Link
                    href={item.href}
                    data-row-link=""
                    className={cn(
                      'min-w-0 truncate rounded-sm text-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70',
                      // On a phone the name gives way before the sentence beside it does.
                      item.booked && 'max-sm:min-w-10 max-sm:shrink-[99]',
                    )}
                  >
                    {item.name || (item.door ? tInkorg('row_unknown') : t('step_item_unnamed'))}
                  </Link>
                  {item.booked && (
                    <span className="min-w-0 truncate text-xs text-muted-foreground">
                      {tDeadlines(item.booked.kind === 'agi' ? 'booked_agi' : 'booked_vat', { date: formatDate(item.booked.booked_on) })}
                    </span>
                  )}
                </span>
              </td>
              {withDoor && (
                <td className={cn(TD_CLASS, 'w-px whitespace-nowrap max-sm:hidden')}>
                  {item.door && (
                    <span className="flex items-center gap-2 text-muted-foreground">
                      <DoorMark door={item.door} />
                      {doorName(item.door)}
                    </span>
                  )}
                </td>
              )}
              <td className={cn(TD_CLASS, 'date-figures w-px whitespace-nowrap text-muted-foreground max-sm:hidden')}>{item.date ? formatDate(item.date) : ''}</td>
              {withAmount && (
                <td className={cn(TD_CLASS, 'w-px whitespace-nowrap pl-4 text-right tabular-nums')}>
                  {item.amount == null ? '' : amountText({ value: item.amount, currency: item.currency })}
                </td>
              )}
              {withBooked && (
                <td className={cn(TD_CLASS, 'w-px whitespace-nowrap pl-4 text-right')}>
                  {item.booked && (
                    <Button
                      type="button"
                      variant="outline"
                      disabled={!canWrite || markingId !== null}
                      title={lockedTitle}
                      loading={markingId === item.id}
                      onClick={() => void setFiled(item, item.booked!.booked_on)}
                    >
                      {tDeadlines('mark_filed')}
                    </Button>
                  )}
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
      <RowFailure className="px-2 pt-3">{markError}</RowFailure>
      {(total > shown.length || ready.length > shown.length) && (
        <p className="px-2 pt-3">
          <Link href={href} className={QUIET_LINK_CLASS}>
            {t('step_items_all', { count: Math.max(total, ready.length) })}
          </Link>
        </p>
      )}
    </div>
  )
}
