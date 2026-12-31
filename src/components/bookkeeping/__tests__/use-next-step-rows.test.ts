import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'

/**
 * What the one list reads and when it is loaded or failed, through one
 * server render of the hook with SWR answering from a table and Att
 * bokföra's own read stubbed: one read per source, the questions only where
 * the question list is on, the expectations only once Saknar underlag has
 * purchases, and a failed read of questions, proposals or invoices fails the
 * list while Saknar underlag only refines it.
 */

const swr = vi.hoisted(() => ({
  calls: [] as unknown[],
  answers: new Map<string, { data?: unknown; error?: unknown }>(),
}))

vi.mock('swr', () => ({
  default: (key: unknown) => {
    swr.calls.push(key)
    const answer = typeof key === 'string' ? swr.answers.get(key) : undefined
    return { data: answer?.data, error: answer?.error, mutate: async () => undefined }
  },
}))

const toBook = vi.hoisted(() => ({
  read: {
    rows: [] as unknown[],
    bankRows: [] as unknown[],
    inboxItems: [] as unknown[],
    skattekonto: { rows: [], account: '1630' },
    loading: false,
    failed: false,
    retry: async () => undefined,
    refreshBankRows: async () => undefined,
    refreshSkattekonto: async () => undefined,
    refreshDocuments: async () => undefined,
    readyMatches: [] as unknown[],
    readyPending: false,
    settled: true,
  },
}))
vi.mock('../use-to-book-rows', () => ({ useToBookRows: () => toBook.read }))
vi.mock('@/components/pending-operations/proposal-title', () => ({
  useProposalTitle: () => (op: { title: string }) => op.title,
}))

import { useNextStepRows, type NextStepRowsRead } from '../use-next-step-rows'

const QUESTIONS = 'att-gora-list:questions'
const PROPOSALS = 'att-gora-list:proposals'
const INVOICES = 'att-gora-list:supplier-invoices'
const ATTESTS = 'att-gora-list:attests'
const PURCHASES = 'att-gora-list:purchases'
const EXPECTATIONS = 'att-gora-list:expectations'

function answerEverything() {
  swr.answers.clear()
  swr.answers.set(QUESTIONS, { data: [] })
  swr.answers.set(PROPOSALS, {
    data: {
      proposals: [
        { id: 'op-1', title: 'Bokför Kafé', created_at: '2026-12-14T10:00:00Z', operation_type: 'categorize_transaction', params: { transaction_id: 'tx-1' } },
      ],
      count: 1,
    },
  })
  swr.answers.set(INVOICES, { data: [] })
  swr.answers.set(ATTESTS, { data: [] })
  swr.answers.set(PURCHASES, { data: [{ id: 'tx-2' }] })
  swr.answers.set(EXPECTATIONS, { data: new Set<string>() })
}

function read(questionsEnabled = true): NextStepRowsRead {
  swr.calls.length = 0
  const held: { read?: NextStepRowsRead } = {}
  renderToString(
    createElement(function Probe() {
      held.read = useNextStepRows({ questionsEnabled })
      return null
    }),
  )
  return held.read as NextStepRowsRead
}

const asked = () => swr.calls.filter((key): key is string => typeof key === 'string')

beforeEach(() => {
  answerEverything()
  toBook.read = { ...toBook.read, loading: false, failed: false, readyPending: false }
})

describe('what the one list reads', () => {
  it("reads each source once, beside Att bokföra's own read", () => {
    read()
    expect(asked()).toEqual([QUESTIONS, PROPOSALS, INVOICES, ATTESTS, PURCHASES, EXPECTATIONS])
  })

  it('reads no questions where the question list is off', () => {
    read(false)
    expect(asked()).not.toContain(QUESTIONS)
  })

  it('asks what is on its way only once Saknar underlag lists a purchase', () => {
    swr.answers.set(PURCHASES, { data: [] })
    read()
    expect(asked()).not.toContain(EXPECTATIONS)
    swr.answers.set(PURCHASES, { data: null })
    read()
    expect(asked()).not.toContain(EXPECTATIONS)
  })

  it('builds the rows from what was read: a proposal is a Godkänn row', () => {
    const { list, proposalCount } = read()
    expect(list.groups.map((g) => g.group)).toEqual(['godkann'])
    expect(list.groups[0].rows[0]).toMatchObject({ key: 'op:op-1', name: 'Bokför Kafé' })
    expect(proposalCount).toBe(1)
  })

  it('lists an invoice once: the proposal to attest it gives way to its Attestera row, and is not counted', () => {
    const asks = (id: string, invoice: string) => ({ id, title: 'Attestera', created_at: '2026-12-14T10:00:00Z', operation_type: 'approve_supplier_invoice', params: { supplier_invoice_id: invoice } })
    swr.answers.set(PROPOSALS, { data: { proposals: [asks('op-1', 'inv-1'), asks('op-2', 'inv-2')], count: 5 } })
    swr.answers.set(ATTESTS, { data: [{ supplier_invoice_id: 'inv-1', supplier_name: 'Exempel AB', supplier_invoice_number: '1', arrival_number: 1, total: 100, currency: 'SEK', due_date: '2026-12-20' }] })
    const { list, proposalCount } = read()
    expect(list.groups.flatMap((g) => g.rows.map((row) => row.key))).toEqual(['op:op-2', expect.stringContaining('inv-1')])
    expect(proposalCount).toBe(4)
  })
})

describe('when the list is loaded or failed', () => {
  it('waits for every source, and for the exact matches', () => {
    expect(read().loading).toBe(false)
    for (const key of [QUESTIONS, PROPOSALS, INVOICES, ATTESTS, PURCHASES]) {
      answerEverything()
      swr.answers.delete(key)
      expect(read().loading, key).toBe(true)
    }
    answerEverything()
    toBook.read = { ...toBook.read, readyPending: true }
    expect(read().loading).toBe(true)
  })

  it('does not wait for questions that are not read', () => {
    swr.answers.delete(QUESTIONS)
    expect(read(false).loading).toBe(false)
  })

  it('fails when questions, proposals, supplier invoices or attests could not be read: a part is never the whole', () => {
    for (const key of [QUESTIONS, PROPOSALS, INVOICES, ATTESTS]) {
      answerEverything()
      swr.answers.set(key, { error: new Error('HTTP 500') })
      expect(read().failed, key).toBe(true)
    }
  })

  it("fails with Att bokföra's own read", () => {
    toBook.read = { ...toBook.read, failed: true }
    expect(read().failed).toBe(true)
  })
})
