'use client'

import { useMemo } from 'react'
import useSWR from 'swr'
import type { PendingOperation } from '@/types'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import type { SupplierInvoicePaymentFacts } from '@/lib/supplier-invoices/payment-facts'
import type { SupplierInvoiceDecisionFacts } from '@/lib/supplier-invoices/decision-facts'
import { attestAskedFor } from '@/lib/pending-operations/proposal-invoice-type'
import type { SupplierInvoiceAttestDue } from '@/lib/worklist/types'
import { fetchDecisionFacts } from '@/components/supplier-invoices/attest/attest-doors'
import { chunk } from '@/lib/utils'
import type { ExpectationsResponse } from '@/lib/inkorg/expectations'
import type { MissingPurchase } from '@/lib/inkorg/missing'
import type { AppQuestion } from '@/lib/questions/app-answer'
import {
  buildNextStepList,
  type NextStepList,
  type NextStepProposal,
  type NextStepQuestion,
  type NextStepSupplierInvoice,
} from '@/lib/worklist/next-step-list'
import { useProposalTitle } from '@/components/pending-operations/proposal-title'
import { useToBookRows, type ToBookRowsRead } from './use-to-book-rows'

/**
 * The decision inbox's one list of what needs the person
 * (lib/worklist/next-step-list.ts): Att bokföra's own read (use-to-book-rows,
 * the same cache the booking screen steps through) and one read per other
 * source, each the read its own page makes:
 *   - the open questions: GET /api/questions, Frågor's list (only where the
 *     question list is switched on);
 *   - the proposals: GET /api/pending-operations, Att godkänna's queue (its
 *     oldest 100; `proposalCount` says how many wait in all);
 *   - the supplier invoices to pay: GET /api/supplier-invoices?status=to_pay,
 *     the Att betala tab row for row, and of those, the ones whose payment a
 *     posted verifikat already books (GET /api/supplier-invoices/payment-facts,
 *     the payment state's "Betald enligt A123?"): those are linked, not paid;
 *   - the supplier invoices that wait for the person's own attest: GET
 *     /api/supplier-invoices/attest-due, Hem's rows, each with what a yes
 *     rests on (GET /api/supplier-invoices/decision-facts), which only adds
 *     words to the row;
 *   - the bank purchases Saknar underlag lists (GET .../invoice-inbox/purchases)
 *     and, once there are any, which of their documents are on their way
 *     (GET /api/inkorg/expectations).
 * A read of questions, proposals or invoices that fails fails the list (a part
 * is never shown as the whole). The booked payments only move an invoice
 * from Betala to Koppla: without them it stays to pay. Saknar underlag only
 * refines where a bank row without underlag goes: without it the row is booked
 * as Att bokföra opens it, and without the expectations nothing is På väg.
 */

const KEY_PREFIX = 'att-gora-list:'
const QUESTIONS_KEY = `${KEY_PREFIX}questions`
const PROPOSALS_KEY = `${KEY_PREFIX}proposals`
const SUPPLIER_INVOICES_KEY = `${KEY_PREFIX}supplier-invoices`
const ATTESTS_KEY = `${KEY_PREFIX}attests`
const ATTEST_FACTS_KEY = `${KEY_PREFIX}attest-facts`
const PURCHASES_KEY = `${KEY_PREFIX}purchases`
const EXPECTATIONS_KEY = `${KEY_PREFIX}expectations`
const BOOKED_PAYMENTS_KEY = `${KEY_PREFIX}booked-payments`
/** Ids per payment-facts request (the route's own ceiling). */
const FACTS_PER_REQUEST = 100

/** The proposals read at most, the queue's own page size: the oldest, which are approved first. */
export const PROPOSALS_READ = 100

/** A source the company does not have (no capability, switched off, not installed): nothing from it. */
const ABSENT = new Set([402, 403, 404, 409])

async function readJson<T>(url: string): Promise<T | null> {
  const res = await fetch(url)
  if (ABSENT.has(res.status)) return null
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return (await res.json()) as T
}

async function readQuestions(): Promise<AppQuestion[]> {
  const json = await readJson<{ data?: AppQuestion[] }>('/api/questions')
  // The page lists the answered and settled ones after the open ones; only an open one waits.
  return (json?.data ?? []).filter((q) => !q.answered && !q.settled)
}

function questionSource(q: AppQuestion): NextStepQuestion {
  return {
    id: q.question_id,
    text: q.question,
    askedAt: q.asked_at,
    transactionIds: q.evidence.filter((line) => line.kind === 'transaction' && line.found).map((line) => line.id),
  }
}

interface ProposalRead {
  proposals: PendingOperation[]
  /** How many wait in all. */
  count: number
}

async function readProposals(): Promise<ProposalRead> {
  const json = await readJson<{ data?: PendingOperation[]; count?: number }>(
    `/api/pending-operations?status=pending&order=asc&limit=${PROPOSALS_READ}&offset=0`,
  )
  const proposals = json?.data ?? []
  return { proposals, count: json?.count ?? proposals.length }
}

interface SupplierInvoiceRow {
  id: string
  supplier_invoice_number: string | null
  due_date: string
  remaining_amount: number | string | null
  total: number | string | null
  currency: string | null
  is_credit_note: boolean | null
  supplier: { name: string | null } | null
}

async function readSupplierInvoices(): Promise<NextStepSupplierInvoice[]> {
  const json = await readJson<{ data?: SupplierInvoiceRow[] }>('/api/supplier-invoices?status=to_pay')
  return (json?.data ?? []).map((row) => ({
    id: row.id,
    supplierName: row.supplier?.name ?? null,
    number: row.supplier_invoice_number,
    dueDate: row.due_date,
    // numeric columns may arrive as text; a missing remainder is the whole invoice, as Att betala reads it.
    remaining: Number(row.remaining_amount ?? row.total ?? 0),
    currency: row.currency ?? 'SEK',
    isCreditNote: row.is_credit_note === true,
  }))
}

async function readAttests(): Promise<SupplierInvoiceAttestDue[]> {
  return (await readJson<{ data?: SupplierInvoiceAttestDue[] }>('/api/supplier-invoices/attest-due'))?.data ?? []
}

type BookedPayment = NonNullable<NextStepSupplierInvoice['bookedPayment']>

/**
 * The invoices to pay whose payment one posted verifikat already books, by
 * invoice id (the payment facts' booked_payment). A read that fails leaves
 * them where they are, under Betala: it never fails the list.
 */
async function readBookedPayments(ids: readonly string[]): Promise<ReadonlyMap<string, BookedPayment>> {
  const out = new Map<string, BookedPayment>()
  try {
    for (const part of chunk([...ids], FACTS_PER_REQUEST)) {
      const json = await readJson<{ data?: Record<string, SupplierInvoicePaymentFacts> }>(
        `/api/supplier-invoices/payment-facts?ids=${part.join(',')}`,
      )
      for (const [id, facts] of Object.entries(json?.data ?? {})) {
        const booked = facts.proof?.booked_payment
        if (booked) out.set(id, { journalEntryId: booked.journal_entry_id, voucher: formatVoucher(booked), date: booked.date })
      }
    }
  } catch (error) {
    console.error('[att-gora-list] booked payments read failed', error)
  }
  return out
}

const NO_BOOKED: ReadonlyMap<string, BookedPayment> = new Map()

/** The bank purchases Saknar underlag lists; null when the company has no such list or it could not be read. */
async function readPurchases(): Promise<MissingPurchase[] | null> {
  try {
    const json = await readJson<{ data?: { purchases?: MissingPurchase[] } }>('/api/extensions/ext/invoice-inbox/purchases')
    return json ? (json.data?.purchases ?? []) : null
  } catch (error) {
    console.error('[att-gora-list] Saknar underlag read failed', error)
    return null
  }
}

const NOTHING: ReadonlySet<string> = new Set()

async function readOnTheWay(): Promise<ReadonlySet<string>> {
  try {
    const json = await readJson<{ data?: ExpectationsResponse }>('/api/inkorg/expectations')
    return new Set((json?.data?.on_the_way ?? []).map((p) => p.transaction_id))
  } catch (error) {
    console.error('[att-gora-list] expectations read failed', error)
    return NOTHING
  }
}

export interface NextStepRowsRead {
  list: NextStepList
  /** Att bokföra's read, for its doors and dialogs. */
  toBook: ToBookRowsRead
  /** How many proposals wait in Att godkänna, beyond the ones read too. */
  proposalCount: number
  /** The open questions as read, by id: what a question's row opens. */
  questions: ReadonlyMap<string, AppQuestion>
  /** The proposals as read, by id: what a proposal's row opens. */
  proposals: ReadonlyMap<string, PendingOperation>
  /** The invoices that wait for the person's attest, by id: what an attest's row opens. */
  attests: ReadonlyMap<string, SupplierInvoiceAttestDue>
  /** What a yes to each of them rests on, by id; empty until read. */
  attestFacts: ReadonlyMap<string, SupplierInvoiceDecisionFacts>
  /** The purchases Saknar underlag lists, by their bank row's id: what a Hitta row opens. */
  purchases: ReadonlyMap<string, MissingPurchase>
  loading: boolean
  failed: boolean
  retry: () => Promise<unknown>
  /** Read one source again, after a row of it was decided. */
  refreshQuestions: () => Promise<unknown>
  refreshProposals: () => Promise<unknown>
  refreshSupplierInvoices: () => Promise<unknown>
  refreshPurchases: () => Promise<unknown>
  refreshAttests: () => Promise<unknown>
}

/** A read has answered, with rows or with an error. */
function answered(read: { data?: unknown; error?: unknown }): boolean {
  return read.data !== undefined || read.error !== undefined
}

/** Each invoice with the verifikat that already books its payment, where there is one. */
function withBookedPayments(
  invoices: readonly NextStepSupplierInvoice[],
  booked: ReadonlyMap<string, BookedPayment>,
): readonly NextStepSupplierInvoice[] {
  if (booked.size === 0) return invoices
  return invoices.map((invoice) => (booked.has(invoice.id) ? { ...invoice, bookedPayment: booked.get(invoice.id) } : invoice))
}

const NO_QUESTIONS: AppQuestion[] = []
const NO_PURCHASES: readonly MissingPurchase[] = []
const NO_INVOICES: NextStepSupplierInvoice[] = []
const NO_ATTESTS: SupplierInvoiceAttestDue[] = []
const NO_FACTS: ReadonlyMap<string, SupplierInvoiceDecisionFacts> = new Map()
const NO_PROPOSALS: ProposalRead = { proposals: [], count: 0 }

export function useNextStepRows({ questionsEnabled }: { questionsEnabled: boolean }): NextStepRowsRead {
  const toBook = useToBookRows()
  const questions = useSWR(questionsEnabled ? QUESTIONS_KEY : null, readQuestions)
  const proposals = useSWR(PROPOSALS_KEY, readProposals)
  const invoices = useSWR(SUPPLIER_INVOICES_KEY, readSupplierInvoices)
  const invoiceIds = (invoices.data ?? NO_INVOICES).map((invoice) => invoice.id).join(',')
  const booked = useSWR(invoiceIds ? [BOOKED_PAYMENTS_KEY, invoiceIds] : null, ([, ids]: [string, string]) =>
    readBookedPayments(ids.split(',')),
  )
  const attests = useSWR(ATTESTS_KEY, readAttests)
  const attestIds = (attests.data ?? NO_ATTESTS).map((invoice) => invoice.supplier_invoice_id).join(',')
  const attestFacts = useSWR(
    attestIds ? [ATTEST_FACTS_KEY, attestIds] : null,
    ([, ids]: [string, string]) => fetchDecisionFacts(ids.split(',')),
    // One answered invoice changes the ids: the others keep their words meanwhile.
    { keepPreviousData: true },
  )
  const purchases = useSWR(PURCHASES_KEY, readPurchases)
  const missing = useMemo(() => (purchases.data ? new Set(purchases.data.map((p) => p.id)) : null), [purchases.data])
  // Where each purchase's invoice waits behind a login: Hitta lists one portal's purchases as one row.
  const portalOf = useMemo(
    () => new Map((purchases.data ?? NO_PURCHASES).flatMap((p) => (p.portal ? [[p.id, { vendor: p.portal.vendor, url: p.portal.url }] as const] : []))),
    [purchases.data],
  )
  const expectations = useSWR(missing && missing.size > 0 ? EXPECTATIONS_KEY : null, readOnTheWay)
  const titleOf = useProposalTitle()

  const exact = useMemo(() => new Set(toBook.readyMatches.map((m) => m.transactionId)), [toBook.readyMatches])
  // A proposal to attest an invoice that already waits for this person's attest asks for the same answer: the invoice's row stands for both.
  const proposalRows = useMemo<ProposalRead>(() => {
    const read = proposals.data ?? NO_PROPOSALS
    const waiting = new Set((attests.data ?? NO_ATTESTS).map((invoice) => invoice.supplier_invoice_id))
    const rows = read.proposals.filter((op) => !waiting.has(attestAskedFor(op) ?? ''))
    return { proposals: rows, count: read.count - (read.proposals.length - rows.length) }
  }, [proposals.data, attests.data])
  const proposalSources = useMemo<NextStepProposal[]>(
    () =>
      proposalRows.proposals.map((op) => ({
        id: op.id,
        title: titleOf(op),
        createdAt: op.created_at,
        operationType: op.operation_type,
        params: op.params ?? null,
      })),
    // titleOf is a new function each render; the rows only change with the read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [proposalRows],
  )
  const questionRows = questions.data ?? NO_QUESTIONS
  const questionSources = useMemo(() => questionRows.map(questionSource), [questionRows])
  const list = useMemo(
    () =>
      buildNextStepList({
        toBook: toBook.rows,
        bankRows: toBook.bankRows,
        inboxItems: toBook.inboxItems,
        missingUnderlag: missing,
        onTheWay: expectations.data ?? NOTHING,
        exact,
        supplierInvoices: withBookedPayments(invoices.data ?? NO_INVOICES, booked.data ?? NO_BOOKED),
        attests: attests.data ?? NO_ATTESTS,
        questions: questionSources,
        proposals: proposalSources,
        today: todayIsoStockholm(),
        portalOf,
      }),
    [toBook.rows, toBook.bankRows, toBook.inboxItems, missing, expectations.data, exact, invoices.data, booked.data, attests.data, questionSources, proposalSources, portalOf],
  )
  const questionsById = useMemo(() => new Map(questionRows.map((q) => [q.question_id, q])), [questionRows])
  const proposalsById = useMemo(() => new Map(proposalRows.proposals.map((op) => [op.id, op])), [proposalRows])
  const attestsById = useMemo(() => new Map((attests.data ?? NO_ATTESTS).map((invoice) => [invoice.supplier_invoice_id, invoice])), [attests.data])
  const purchasesById = useMemo(() => new Map((purchases.data ?? NO_PURCHASES).map((p) => [p.id, p])), [purchases.data])

  return {
    list,
    toBook,
    proposalCount: proposalRows.count,
    questions: questionsById,
    proposals: proposalsById,
    attests: attestsById,
    attestFacts: attestFacts.data ?? NO_FACTS,
    purchases: purchasesById,
    loading:
      toBook.loading ||
      (questionsEnabled && !answered(questions)) ||
      !answered(proposals) ||
      !answered(invoices) ||
      !answered(attests) ||
      // An invoice already paid in the books must not show under Betala first.
      (invoiceIds !== '' && !answered(booked)) ||
      !answered(purchases) ||
      // The ready-made matches decide which Koppla rows are ticked: the list waits for them.
      toBook.readyPending,
    failed: toBook.failed || Boolean(questions.error || proposals.error || invoices.error || attests.error),
    retry: () =>
      Promise.all([toBook.retry(), questions.mutate(), proposals.mutate(), invoices.mutate(), booked.mutate(), attests.mutate(), attestFacts.mutate(), purchases.mutate(), expectations.mutate()]),
    refreshQuestions: () => questions.mutate(),
    refreshProposals: () => proposals.mutate(),
    refreshSupplierInvoices: () => Promise.all([invoices.mutate(), booked.mutate()]),
    refreshAttests: () => Promise.all([attests.mutate(), attestFacts.mutate()]),
    refreshPurchases: () => Promise.all([purchases.mutate(), expectations.mutate()]),
  }
}
