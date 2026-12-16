'use client'

import { useMemo } from 'react'
import useSWR from 'swr'
import type { PendingOperation } from '@/types'
import { todayIsoStockholm } from '@/lib/dates/iso'
import type { ExpectationsResponse } from '@/lib/inkorg/expectations'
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
 * Att bokföra as one list of what needs the person
 * (lib/worklist/next-step-list.ts): Att bokföra's own read (use-to-book-rows,
 * the same cache the booking screen steps through) and one read per other
 * source, each the read its own page makes:
 *   - the open questions: GET /api/questions, Frågor's list (only where the
 *     question list is switched on);
 *   - the proposals: GET /api/pending-operations, Att godkänna's queue (its
 *     newest 100; `proposalCount` says how many wait in all);
 *   - the supplier invoices to pay: GET /api/supplier-invoices?status=to_pay,
 *     the Att betala tab row for row;
 *   - the bank purchases Saknar underlag lists (GET .../invoice-inbox/purchases)
 *     and, once there are any, which of their documents are on their way
 *     (GET /api/inkorg/expectations).
 * A read of questions, proposals or invoices that fails fails the list (a part
 * is never shown as the whole). Saknar underlag only refines where a bank row
 * without underlag goes: without it the row is booked as Att bokföra opens it,
 * and without the expectations nothing is På väg.
 */

const KEY_PREFIX = 'att-gora-list:'
const QUESTIONS_KEY = `${KEY_PREFIX}questions`
const PROPOSALS_KEY = `${KEY_PREFIX}proposals`
const SUPPLIER_INVOICES_KEY = `${KEY_PREFIX}supplier-invoices`
const PURCHASES_KEY = `${KEY_PREFIX}purchases`
const EXPECTATIONS_KEY = `${KEY_PREFIX}expectations`

/** The proposals read at most, the queue's own page size. */
export const PROPOSALS_READ = 100

/** A source the company does not have (no capability, switched off, not installed): nothing from it. */
const ABSENT = new Set([402, 403, 404, 409])

async function readJson<T>(url: string): Promise<T | null> {
  const res = await fetch(url)
  if (ABSENT.has(res.status)) return null
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return (await res.json()) as T
}

async function readQuestions(): Promise<NextStepQuestion[]> {
  const json = await readJson<{ data?: AppQuestion[] }>('/api/questions')
  // The page lists the answered and settled ones after the open ones; only an open one waits.
  return (json?.data ?? [])
    .filter((q) => !q.answered && !q.settled)
    .map((q) => ({
      id: q.question_id,
      text: q.question,
      askedAt: q.asked_at,
      transactionIds: q.evidence.filter((line) => line.kind === 'transaction' && line.found).map((line) => line.id),
    }))
}

interface ProposalRead {
  proposals: PendingOperation[]
  /** How many wait in all. */
  count: number
}

async function readProposals(): Promise<ProposalRead> {
  const json = await readJson<{ data?: PendingOperation[]; count?: number }>(
    `/api/pending-operations?status=pending&order=desc&limit=${PROPOSALS_READ}&offset=0`,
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

/** The bank rows Saknar underlag lists; null when the company has no such list or it could not be read. */
async function readPurchases(): Promise<ReadonlySet<string> | null> {
  try {
    const json = await readJson<{ data?: { purchases?: Array<{ id: string }> } }>('/api/extensions/ext/invoice-inbox/purchases')
    return json ? new Set((json.data?.purchases ?? []).map((p) => p.id)) : null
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
  loading: boolean
  failed: boolean
  retry: () => Promise<unknown>
}

/** A read has answered, with rows or with an error. */
function answered(read: { data?: unknown; error?: unknown }): boolean {
  return read.data !== undefined || read.error !== undefined
}

const NO_QUESTIONS: NextStepQuestion[] = []
const NO_INVOICES: NextStepSupplierInvoice[] = []
const NO_PROPOSALS: ProposalRead = { proposals: [], count: 0 }

export function useNextStepRows({ questionsEnabled }: { questionsEnabled: boolean }): NextStepRowsRead {
  const toBook = useToBookRows()
  const questions = useSWR(questionsEnabled ? QUESTIONS_KEY : null, readQuestions)
  const proposals = useSWR(PROPOSALS_KEY, readProposals)
  const invoices = useSWR(SUPPLIER_INVOICES_KEY, readSupplierInvoices)
  const purchases = useSWR(PURCHASES_KEY, readPurchases)
  const missing = purchases.data ?? null
  const expectations = useSWR(missing && missing.size > 0 ? EXPECTATIONS_KEY : null, readOnTheWay)
  const titleOf = useProposalTitle()

  const exact = useMemo(() => new Set(toBook.readyMatches.map((m) => m.transactionId)), [toBook.readyMatches])
  const proposalRows = proposals.data ?? NO_PROPOSALS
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
  const list = useMemo(
    () =>
      buildNextStepList({
        toBook: toBook.rows,
        bankRows: toBook.bankRows,
        inboxItems: toBook.inboxItems,
        missingUnderlag: missing,
        onTheWay: expectations.data ?? NOTHING,
        exact,
        supplierInvoices: invoices.data ?? NO_INVOICES,
        questions: questions.data ?? NO_QUESTIONS,
        proposals: proposalSources,
        today: todayIsoStockholm(),
      }),
    [toBook.rows, toBook.bankRows, toBook.inboxItems, missing, expectations.data, exact, invoices.data, questions.data, proposalSources],
  )

  return {
    list,
    toBook,
    proposalCount: proposalRows.count,
    loading:
      toBook.loading ||
      (questionsEnabled && !answered(questions)) ||
      !answered(proposals) ||
      !answered(invoices) ||
      !answered(purchases) ||
      // The ready-made matches decide which Koppla rows are ticked: the list waits for them.
      toBook.readyPending,
    failed: toBook.failed || Boolean(questions.error || proposals.error || invoices.error),
    retry: () =>
      Promise.all([toBook.retry(), questions.mutate(), proposals.mutate(), invoices.mutate(), purchases.mutate(), expectations.mutate()]),
  }
}
