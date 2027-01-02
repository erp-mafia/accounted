import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import type { PendingOperation } from '@/types'

const mockAppendProcessingHistory = vi.fn()
vi.mock('@/lib/processing-history/append', () => ({
  appendProcessingHistory: (...args: unknown[]) => mockAppendProcessingHistory(...args),
}))

import { resolveHandledProposals } from '../resolve-handled'
import {
  ACCOUNT_EXISTS_REASON,
  ATTEST_ANSWERED_REASON,
  handledElsewhereReason,
  isHandledElsewhere,
  HANDLED_ELSEWHERE_REASON,
  HANDLED_ELSEWHERE_TEXT,
  INVOICE_PAID_REASON,
  ROWS_LINKED_REASON,
  UNDERLAG_BOOKED_REASON,
} from '../handled-elsewhere'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'

const { supabase, enqueue, reset, findCalls } = createQueuedMockSupabase()

function op(overrides: Partial<PendingOperation>): PendingOperation {
  return {
    id: 'op-1',
    company_id: 'company-1',
    user_id: 'user-1',
    operation_type: 'categorize_transaction',
    status: 'pending',
    risk_level: 'medium',
    title: 'test',
    params: { transaction_id: 'tx-1', category: 'expense_office' },
    preview_data: {},
    result_data: null,
    ...overrides,
  } as PendingOperation
}

describe('resolveHandledProposals', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
  })

  it('reads nothing when no proposal books or ignores a bank row', async () => {
    const closed = await resolveHandledProposals(supabase as never, 'company-1', [
      op({ operation_type: 'create_voucher', params: {} }),
      op({ id: 'op-2', operation_type: 'create_customer', params: { name: 'Acme' } }),
    ])

    expect(closed).toEqual([])
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('closes a categorize proposal whose bank row is already booked, as superseded by the system', async () => {
    enqueue({ data: [{ id: 'tx-1', is_booked: true }, { id: 'tx-2', is_booked: false }] })
    enqueue({ data: [{ id: 'op-1' }] })

    const closed = await resolveHandledProposals(supabase as never, 'company-1', [
      op({}),
      op({ id: 'op-2', params: { transaction_id: 'tx-2', category: 'expense_office' } }),
    ])

    expect(closed).toEqual(['op-1'])
    const [update] = findCalls('pending_operations', 'update')
    expect(update[0]).toMatchObject({
      status: 'rejected',
      rejection_category: 'superseded',
      result_data: { auto_rejected: true, reason: HANDLED_ELSEWHERE_REASON },
    })
    // Only the proposal with the booked row, only while it is still pending.
    expect(findCalls('pending_operations', 'in')).toEqual([['id', ['op-1']]])
    expect(findCalls('pending_operations', 'eq')).toEqual(
      expect.arrayContaining([['company_id', 'company-1'], ['status', 'pending']]),
    )
    expect(mockAppendProcessingHistory).toHaveBeenCalledTimes(1)
    expect(mockAppendProcessingHistory.mock.calls[0][0]).toMatchObject({
      eventType: 'PendingOperationRejected',
      aggregateId: 'op-1',
      actor: { type: 'system' },
      payload: { operation_id: 'op-1', channel: 'system', reason: HANDLED_ELSEWHERE_REASON },
    })
  })

  it('closes a bulk proposal when any of its rows is booked, and an ignore of a booked row', async () => {
    enqueue({ data: [{ id: 'tx-1', is_booked: false }, { id: 'tx-2', is_booked: true }, { id: 'tx-3', is_booked: true }] })
    enqueue({ data: [{ id: 'bulk-1' }, { id: 'ignore-1' }] })

    const closed = await resolveHandledProposals(supabase as never, 'company-1', [
      op({ id: 'bulk-1', operation_type: 'bulk_book_transactions', params: { tx_ids: ['tx-1', 'tx-2'] } }),
      op({ id: 'ignore-1', operation_type: 'ignore_transaction', params: { transaction_id: 'tx-3' } }),
    ])

    expect(closed).toEqual(['bulk-1', 'ignore-1'])
  })

  it('closes ready supplier payments only when every row is booked: each row is answered on its own', async () => {
    const pairs = (ids: string[]) => ({ matches: ids.map((id) => ({ transaction_id: id, supplier_invoice_id: `si-${id}` })) })
    enqueue({ data: [{ id: 'tx-1', is_booked: true }, { id: 'tx-2', is_booked: false }, { id: 'tx-3', is_booked: true }] })
    enqueue({ data: [{ id: 'ready-2' }] })

    const closed = await resolveHandledProposals(supabase as never, 'company-1', [
      op({ id: 'ready-1', operation_type: 'match_ready_supplier_payments', params: pairs(['tx-1', 'tx-2']) }),
      op({ id: 'ready-2', operation_type: 'match_ready_supplier_payments', params: pairs(['tx-3']) }),
    ])

    expect(closed).toEqual(['ready-2'])
    expect(findCalls('pending_operations', 'in')).toContainEqual(['id', ['ready-2']])
  })

  it('closes a match or link only when a posted verifikat books the row through its pointer or a bank_line link', async () => {
    enqueue({
      data: [
        { id: 'tx-1', is_booked: true, journal_entry_id: 'je-1' },
        { id: 'tx-2', is_booked: true, journal_entry_id: null },
        { id: 'tx-3', is_booked: true, journal_entry_id: 'je-reversed' },
        { id: 'tx-4', is_booked: false, journal_entry_id: null },
      ],
    })
    enqueue({
      data: [
        // The pointer's own verifikat, posted: both gates refuse the row.
        { transaction_id: 'tx-1', via: 'pointer', journal_entry_id: 'je-1' },
        // A bank_line link to a live verifikat: both gates refuse the row.
        { transaction_id: 'tx-2', via: 'link', journal_entry_id: 'je-2' },
        // A pointer at a reversed verifikat whose correction stands: the link
        // core lets that pointer be linked again, so it decides nothing.
        { transaction_id: 'tx-3', via: 'pointer', journal_entry_id: 'je-correction' },
      ],
    })
    enqueue({ data: [{ id: 'match-1' }, { id: 'batch-1' }] })

    const closed = await resolveHandledProposals(supabase as never, 'company-1', [
      op({ id: 'match-1', operation_type: 'match_transaction_invoice', params: { transaction_id: 'tx-1', invoice_id: 'inv-1' } }),
      op({ id: 'batch-1', operation_type: 'match_batch_allocate', params: { transaction_id: 'tx-2', allocations: [] } }),
      op({ id: 'link-1', operation_type: 'link_transaction_journal_entry', params: { transaction_id: 'tx-3', journal_entry_id: 'je-9' } }),
      op({ id: 'link-2', operation_type: 'link_transaction_journal_entry', params: { transaction_id: 'tx-4', journal_entry_id: 'je-9' } }),
    ])

    expect(closed).toEqual(['match-1', 'batch-1'])
    // The anchors are read for the booked rows alone, pointer and link only.
    expect(findCalls('bank_row_anchors', 'in')).toEqual([
      ['transaction_id', ['tx-1', 'tx-2', 'tx-3']],
      ['via', ['pointer', 'link']],
    ])
    expect(findCalls('bank_row_anchors', 'eq')).toEqual([['company_id', 'company-1']])
    expect(findCalls('pending_operations', 'in')).toEqual([['id', ['match-1', 'batch-1']]])
    const [update] = findCalls('pending_operations', 'update')
    expect(update[0]).toMatchObject({ result_data: { auto_rejected: true, reason: HANDLED_ELSEWHERE_REASON } })
  })

  it('leaves a match whose row is booked only through a payment row, while a categorize of a booked row closes', async () => {
    enqueue({ data: [{ id: 'tx-1', is_booked: true, journal_entry_id: null }, { id: 'tx-2', is_booked: true, journal_entry_id: 'je-2' }] })
    enqueue({ data: [] })
    enqueue({ data: [{ id: 'op-2' }] })

    const closed = await resolveHandledProposals(supabase as never, 'company-1', [
      op({ id: 'match-1', operation_type: 'match_transaction_invoice', params: { transaction_id: 'tx-1', invoice_id: 'inv-1' } }),
      op({ id: 'op-2', params: { transaction_id: 'tx-2', category: 'expense_office' } }),
    ])

    expect(closed).toEqual(['op-2'])
    expect(findCalls('pending_operations', 'in')).toEqual([['id', ['op-2']]])
  })

  it('reads no anchors when no row a match or link needs is booked', async () => {
    enqueue({ data: [{ id: 'tx-1', is_booked: false, journal_entry_id: null }] })

    const closed = await resolveHandledProposals(supabase as never, 'company-1', [
      op({ id: 'link-1', operation_type: 'link_transaction_journal_entry', params: { transaction_id: 'tx-1', journal_entry_id: 'je-1' } }),
    ])

    expect(closed).toEqual([])
    expect(findCalls('bank_row_anchors', 'select')).toEqual([])
    expect(findCalls('pending_operations', 'update')).toEqual([])
  })

  it('closes a create_account whose number is an active account in the chart, saying the account exists', async () => {
    enqueue({ data: [{ account_number: '5410' }] })
    enqueue({ data: [{ id: 'acc-1' }] })

    const closed = await resolveHandledProposals(supabase as never, 'company-1', [
      // Trimmed as the commit trims it.
      op({ id: 'acc-1', operation_type: 'create_account', params: { account_number: ' 5410 ' } }),
      // Not in the active chart (absent, or deactivated): stays.
      op({ id: 'acc-2', operation_type: 'create_account', params: { account_number: '6570' } }),
      // No account number: the commit's own refusal, never read here.
      op({ id: 'acc-3', operation_type: 'create_account', params: { account_number: '54' } }),
    ])

    expect(closed).toEqual(['acc-1'])
    expect(findCalls('transactions', 'select')).toEqual([])
    expect(findCalls('chart_of_accounts', 'eq')).toEqual([
      ['company_id', 'company-1'],
      ['is_active', true],
    ])
    expect(findCalls('chart_of_accounts', 'in')).toEqual([['account_number', ['5410', '6570']]])
    const [update] = findCalls('pending_operations', 'update')
    expect(update[0]).toMatchObject({
      status: 'rejected',
      rejection_category: 'superseded',
      result_data: { auto_rejected: true, reason: ACCOUNT_EXISTS_REASON },
    })
    expect(findCalls('pending_operations', 'in')).toEqual([['id', ['acc-1']]])
    expect(mockAppendProcessingHistory.mock.calls[0][0]).toMatchObject({
      aggregateId: 'acc-1',
      payload: { operation_type: 'create_account', reason: ACCOUNT_EXISTS_REASON },
    })
  })

  it('closes a booked row and an existing account in one sweep, each with its own reason', async () => {
    enqueue({ data: [{ id: 'tx-1', is_booked: true, journal_entry_id: 'je-1' }] })
    enqueue({ data: [{ account_number: '1930' }] })
    enqueue({ data: [{ id: 'op-1' }] })
    enqueue({ data: [{ id: 'acc-1' }] })

    const closed = await resolveHandledProposals(supabase as never, 'company-1', [
      op({}),
      op({ id: 'acc-1', operation_type: 'create_account', params: { account_number: '1930' } }),
    ])

    expect(closed).toEqual(['op-1', 'acc-1'])
    expect(findCalls('pending_operations', 'update').map(([payload]) => (payload as { result_data: unknown }).result_data)).toEqual([
      { auto_rejected: true, reason: HANDLED_ELSEWHERE_REASON },
      { auto_rejected: true, reason: ACCOUNT_EXISTS_REASON },
    ])
  })

  it('a failed anchors read keeps the matches and links, and the older types still close', async () => {
    enqueue({ data: [{ id: 'tx-1', is_booked: true, journal_entry_id: 'je-1' }, { id: 'tx-2', is_booked: true, journal_entry_id: 'je-2' }] })
    enqueue({ data: null, error: { message: 'boom' } })
    enqueue({ data: [{ id: 'op-1' }] })

    const closed = await resolveHandledProposals(supabase as never, 'company-1', [
      op({}),
      op({ id: 'match-1', operation_type: 'match_transaction_invoice', params: { transaction_id: 'tx-2', invoice_id: 'inv-1' } }),
    ])

    expect(closed).toEqual(['op-1'])
    expect(findCalls('pending_operations', 'in')).toEqual([['id', ['op-1']]])
  })

  it('a failed chart read keeps the proposed accounts, and the older types still close', async () => {
    enqueue({ data: [{ id: 'tx-3', is_booked: true, journal_entry_id: null }] })
    enqueue({ data: null, error: { message: 'boom' } })
    enqueue({ data: [{ id: 'ignore-1' }] })

    const closed = await resolveHandledProposals(supabase as never, 'company-1', [
      op({ id: 'ignore-1', operation_type: 'ignore_transaction', params: { transaction_id: 'tx-3' } }),
      op({ id: 'acc-1', operation_type: 'create_account', params: { account_number: '5410' } }),
    ])

    expect(closed).toEqual(['ignore-1'])
    expect(findCalls('pending_operations', 'in')).toEqual([['id', ['ignore-1']]])
    expect(findCalls('pending_operations', 'update')).toHaveLength(1)
  })

  it('leaves every proposal alone when no row is booked: unbooked, missing and ignored rows decide nothing', async () => {
    enqueue({ data: [{ id: 'tx-1', is_booked: false }] })

    const closed = await resolveHandledProposals(supabase as never, 'company-1', [
      op({}),
      op({ id: 'op-2', params: { transaction_id: 'tx-gone', category: 'expense_office' } }),
    ])

    expect(closed).toEqual([])
    expect(findCalls('pending_operations', 'update')).toEqual([])
  })

  it('skips operations that are not pending', async () => {
    const closed = await resolveHandledProposals(supabase as never, 'company-1', [op({ status: 'committed' })])

    expect(closed).toEqual([])
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('reports only what the compare-and-set closed: one approved meanwhile stays', async () => {
    enqueue({ data: [{ id: 'tx-1', is_booked: true }] })
    enqueue({ data: [] })

    const closed = await resolveHandledProposals(supabase as never, 'company-1', [op({})])

    expect(closed).toEqual([])
    expect(mockAppendProcessingHistory).not.toHaveBeenCalled()
  })

  it('never throws: a failed read closes nothing', async () => {
    enqueue({ data: null, error: { message: 'boom' } })

    const closed = await resolveHandledProposals(supabase as never, 'company-1', [op({})])

    expect(closed).toEqual([])
    expect(findCalls('pending_operations', 'update')).toEqual([])
  })
})

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
/** The ids the sweep's last write named, and the reason it wrote. */
const writesOf = (findCalls: (table: string, method: string) => unknown[][]) =>
  findCalls('pending_operations', 'update').map(([payload], i) => ({
    ids: findCalls('pending_operations', 'in')[i][1],
    reason: (payload as { result_data: { reason: string } }).result_data.reason,
  }))

describe('a voucher or expense claim whose underlag is booked already', () => {
  beforeEach(() => vi.clearAllMocks())

  const item = (n: number, extra: Record<string, unknown> = {}) => ({
    id: uuid(n),
    created_journal_entry_id: null,
    created_supplier_invoice_id: null,
    document_hold: null,
    ...extra,
  })
  const voucher = (id: string, n: number) =>
    op({ id, operation_type: 'create_voucher', params: { description: 'Kvitto', inbox_item_id: uuid(n) } })

  it('closes it on a live verifikat, a supplier invoice or a document on a live verifikat, and on nothing else', async () => {
    const { supabase: db, findCalls: calls } = createTableMockSupabase({
      invoice_inbox_items: {
        data: [
          item(1, { created_journal_entry_id: uuid(101) }),
          item(2, { created_supplier_invoice_id: uuid(201) }),
          item(3, { document_hold: { journal_entry_id: uuid(103), entry: { status: 'posted' } } }),
          // Its verifikat was reversed: the commit books the item again.
          item(4, { created_journal_entry_id: uuid(104) }),
          item(5),
        ],
      },
      journal_entries: { data: [{ id: uuid(101), status: 'posted' }, { id: uuid(104), status: 'reversed' }] },
      pending_operations: { data: [{ id: 'v-1' }, { id: 'claim-2' }, { id: 'v-3' }] },
    })

    const closed = await resolveHandledProposals(db as never, 'company-1', [
      voucher('v-1', 1),
      op({ id: 'claim-2', operation_type: 'create_expense_claim', params: { amount: 100, inbox_item_id: uuid(2) } }),
      voucher('v-3', 3),
      voucher('v-4', 4),
      voucher('v-5', 5),
      // The item is gone: the commit's own refusal, not decided here.
      voucher('v-6', 6),
    ])

    expect(closed).toEqual(['v-1', 'claim-2', 'v-3'])
    expect(writesOf(calls)).toEqual([{ ids: ['v-1', 'claim-2', 'v-3'], reason: UNDERLAG_BOOKED_REASON }])
    expect(calls('invoice_inbox_items', 'eq')).toEqual([['company_id', 'company-1']])
    expect(calls('transactions', 'select')).toEqual([])
    expect(mockAppendProcessingHistory.mock.calls[0][0]).toMatchObject({
      aggregateId: 'v-1',
      payload: { operation_type: 'create_voucher', reason: UNDERLAG_BOOKED_REASON },
    })
  })

  it('a failed read of the items or their verifikat keeps them, and the older types still close', async () => {
    for (const failing of ['invoice_inbox_items', 'journal_entries']) {
      const { supabase: db, setTable, findCalls: calls } = createTableMockSupabase({
        transactions: { data: [{ id: 'tx-1', is_booked: true, journal_entry_id: 'je-1' }] },
        invoice_inbox_items: { data: [item(1, { created_journal_entry_id: uuid(101) })] },
        pending_operations: { data: [{ id: 'op-1' }] },
      })
      setTable(failing, { data: null, error: { message: 'boom' } })

      const closed = await resolveHandledProposals(db as never, 'company-1', [op({}), voucher('v-1', 1)])

      expect(closed, failing).toEqual(['op-1'])
      expect(writesOf(calls)).toEqual([{ ids: ['op-1'], reason: HANDLED_ELSEWHERE_REASON }])
    }
  })

  it('reads nothing for a voucher that names no inbox item', async () => {
    const { supabase: db } = createTableMockSupabase({})
    const closed = await resolveHandledProposals(db as never, 'company-1', [
      op({ operation_type: 'create_voucher', params: { description: 'Utan underlag', inbox_item_id: 'not-an-id' } }),
      op({ id: 'op-2', operation_type: 'create_expense_claim', params: { amount: 100 } }),
    ])
    expect(closed).toEqual([])
    expect(db.from).not.toHaveBeenCalled()
  })
})

describe('a reconciliation match whose rows are linked already', () => {
  beforeEach(() => vi.clearAllMocks())

  const BANK = `bank:${uuid(900)}`
  const pair = (rows: number[], entries: number[]) => ({ external_ids: rows.map(uuid), journal_entry_ids: entries.map(uuid) })
  const match = (id: string, accountKey: string, pairs: unknown[]) =>
    op({ id, operation_type: 'reconciliation_match', params: { account_key: accountKey, pairs } })

  it('closes it when every row is linked: bank rows as their link gate reads them, skattekonto rows by their pointer', async () => {
    const { supabase: db, findCalls: calls } = createTableMockSupabase({
      transactions: {
        data: [
          { id: uuid(1), is_booked: true, journal_entry_id: uuid(101) },
          { id: uuid(2), is_booked: true, journal_entry_id: null },
          { id: uuid(3), is_booked: false, journal_entry_id: null },
          // Booked by a payment row alone: the link core lets it through.
          { id: uuid(4), is_booked: true, journal_entry_id: null },
        ],
      },
      bank_row_anchors: {
        data: [
          { transaction_id: uuid(1), via: 'pointer', journal_entry_id: uuid(101) },
          { transaction_id: uuid(2), via: 'link', journal_entry_id: uuid(102) },
        ],
      },
      skattekonto_transactions: {
        data: [{ id: uuid(11), journal_entry_id: uuid(111) }, { id: uuid(12), journal_entry_id: null }],
      },
      pending_operations: { data: [{ id: 'bank-all' }, { id: 'skv-all' }] },
    })

    const closed = await resolveHandledProposals(db as never, 'company-1', [
      match('bank-all', BANK, [pair([1], [101]), pair([2], [102, 103])]),
      // One row of the batch is still open: the approval links that one.
      match('bank-some', BANK, [pair([1], [101]), pair([3], [104])]),
      match('bank-n1', BANK, [pair([1, 3], [101])]),
      match('bank-payment', BANK, [pair([4], [105])]),
      match('skv-all', 'skattekonto', [pair([11], [111])]),
      match('skv-open', 'skattekonto', [pair([12], [112])]),
      match('skv-half', 'skattekonto', [pair([11, 12], [111])]),
    ])

    expect(closed).toEqual(['bank-all', 'skv-all'])
    expect(writesOf(calls)).toEqual([{ ids: ['bank-all', 'skv-all'], reason: ROWS_LINKED_REASON }])
    expect(calls('skattekonto_transactions', 'eq')).toEqual([['company_id', 'company-1']])
  })

  it('reads nothing for verifikat settled against each other, a manual account or params of another shape', async () => {
    const { supabase: db } = createTableMockSupabase({})
    const closed = await resolveHandledProposals(db as never, 'company-1', [
      match('ledger-only', BANK, [pair([1], [101]), pair([], [102, 103])]),
      match('manual', 'manual:1930', [pair([1], [101])]),
      match('tampered', BANK, [{ external_ids: ['x'], journal_entry_ids: [uuid(101)] }]),
      match('empty', BANK, []),
    ])
    expect(closed).toEqual([])
    expect(db.from).not.toHaveBeenCalled()
  })

  it('a failed read keeps them, and the older types still close', async () => {
    for (const failing of ['bank_row_anchors', 'skattekonto_transactions']) {
      const { supabase: db, setTable, findCalls: calls } = createTableMockSupabase({
        transactions: { data: [{ id: uuid(1), is_booked: true, journal_entry_id: uuid(101) }] },
        skattekonto_transactions: { data: [] },
        pending_operations: { data: [{ id: 'cat-1' }] },
      })
      setTable(failing, { data: null, error: { message: 'boom' } })

      const closed = await resolveHandledProposals(db as never, 'company-1', [
        op({ id: 'cat-1', params: { transaction_id: uuid(1), category: 'expense_office' } }),
        match('bank-1', BANK, [pair([1], [101])]),
        match('skv-1', 'skattekonto', [pair([11], [111])]),
      ])

      expect(closed, failing).toEqual(['cat-1'])
      expect(writesOf(calls)).toEqual([{ ids: ['cat-1'], reason: HANDLED_ELSEWHERE_REASON }])
    }
  })
})

describe('a proposal to attest an invoice', () => {
  const invoiceId = (n: number) => `33333333-3333-4333-8333-${String(n).padStart(12, '0')}`
  const ask = (id: string, n: number) => op({ id, operation_type: 'approve_supplier_invoice', params: { supplier_invoice_id: invoiceId(n) }, created_at: '2026-12-10T10:00:00+00:00' })
  const waits = (n: number, over = {}) => ({ id: invoiceId(n), status: 'registered', approved_at: null, ...over })
  const tables = (invoices: unknown[], answers: unknown[], closed: string[]) =>
    createTableMockSupabase({ supplier_invoices: { data: invoices }, supplier_invoice_attestations: { data: answers }, pending_operations: { data: closed.map((id) => ({ id })) } })

  it('is closed once the invoice is attested or paid, or someone has answered since', async () => {
    const { supabase: db, findCalls: calls } = tables(
      [waits(1, { status: 'approved', approved_at: '2026-12-11' }), waits(2, { status: 'paid' }), waits(3), waits(4), waits(5)],
      [
        { supplier_invoice_id: invoiceId(3), decided_at: '2026-12-10T12:00:00Z' },
        // Answered before it was proposed: it was sent for attest again, and still waits.
        { supplier_invoice_id: invoiceId(4), decided_at: '2026-12-09T12:00:00Z' },
      ],
      ['a', 'b', 'c'],
    )
    const closed = await resolveHandledProposals(db as never, 'company-1', [ask('a', 1), ask('b', 2), ask('c', 3), ask('d', 4), ask('e', 5)])
    expect(closed).toEqual(['a', 'b', 'c'])
    expect(calls('pending_operations', 'in')).toEqual([['id', ['a', 'b', 'c']]])
    expect(calls('pending_operations', 'update')[0][0]).toMatchObject({ rejection_category: 'superseded', result_data: { auto_rejected: true, reason: ATTEST_ANSWERED_REASON } })
  })

  it('stays when either read fails, or the invoice is not found', async () => {
    for (const failing of ['supplier_invoices', 'supplier_invoice_attestations']) {
      const { supabase: db, setTable, findCalls: calls } = tables([waits(1, { status: 'paid' })], [], ['a'])
      setTable(failing, { data: null, error: { message: 'boom' } })
      expect(await resolveHandledProposals(db as never, 'company-1', [ask('a', 1)]), failing).toEqual([])
      expect(calls('pending_operations', 'update')).toEqual([])
    }
    expect(await resolveHandledProposals(tables([], [], []).supabase as never, 'company-1', [ask('a', 1)])).toEqual([])
  })
})

describe('a proposal to settle or register a supplier invoice', () => {
  beforeEach(() => vi.clearAllMocks())
  const settle = (id: string, n: number, operation_type = 'mark_supplier_invoice_paid') => op({ id, operation_type: operation_type as PendingOperation['operation_type'], params: { supplier_invoice_id: uuid(n) } })
  const register = (id: string, n: number, params = {}) => op({ id, operation_type: 'create_supplier_invoice_from_inbox', params: { inbox_item_id: uuid(n), ...params } })
  const invoice = (n: number, status: string) => ({ id: uuid(n), status, is_credit_note: false })

  it('is closed once the invoice is paid, and stays while something is left to pay', async () => {
    const { supabase: db, findCalls: calls } = createTableMockSupabase({
      supplier_invoices: { data: [invoice(1, 'paid'), invoice(2, 'partially_paid'), invoice(3, 'credited')] },
      pending_operations: { data: [{ id: 'a' }, { id: 'b' }] },
    })
    const closed = await resolveHandledProposals(db as never, 'company-1', [settle('a', 1), settle('b', 1, 'link_supplier_invoice_voucher'), settle('c', 2), settle('d', 3), settle('e', 4)])
    expect(closed).toEqual(['a', 'b'])
    expect(writesOf(calls)).toEqual([{ ids: ['a', 'b'], reason: INVOICE_PAID_REASON }])
    expect(calls('supplier_invoices', 'eq')).toEqual([['company_id', 'company-1']])
  })

  it('is closed once its document is registered, unless that invoice was credited or reversed', async () => {
    const item = (n: number, holder: number | null) => ({ id: uuid(n), created_supplier_invoice_id: holder && uuid(holder) })
    const { supabase: db, findCalls: calls } = createTableMockSupabase({
      invoice_inbox_items: { data: [item(11, 1), item(12, 2), item(13, 3), item(14, null), item(15, 9)] },
      supplier_invoices: { data: [invoice(1, 'registered'), invoice(2, 'credited'), invoice(3, 'reversed')] },
      pending_operations: { data: [{ id: 'a' }] },
    })
    const closed = await resolveHandledProposals(db as never, 'company-1', [
      register('a', 11),
      register('b', 12),
      register('c', 13),
      register('d', 14),
      register('e', 15),
      // Registers an invoice that is booked already, which names no item to take.
      register('f', 11, { mode: 'register_booked' }),
    ])
    expect(closed).toEqual(['a'])
    expect(writesOf(calls)).toEqual([{ ids: ['a'], reason: UNDERLAG_BOOKED_REASON }])
  })

  it('stays when a read fails', async () => {
    for (const failing of ['supplier_invoices', 'invoice_inbox_items']) {
      const { supabase: db, setTable, findCalls: calls } = createTableMockSupabase({
        supplier_invoices: { data: [invoice(1, 'registered')] },
        invoice_inbox_items: { data: [{ id: uuid(11), created_supplier_invoice_id: uuid(1) }] },
      })
      setTable(failing, { data: null, error: { message: 'boom' } })
      expect(await resolveHandledProposals(db as never, 'company-1', [settle('a', 1), register('b', 11)]), failing).toEqual([])
      expect(calls('pending_operations', 'update')).toEqual([])
    }
  })
})

describe('isHandledElsewhere', () => {
  it('is true only for a rejection this sweep made', () => {
    expect(isHandledElsewhere({ status: 'rejected', result_data: { auto_rejected: true, reason: HANDLED_ELSEWHERE_REASON } })).toBe(true)
    expect(isHandledElsewhere({ status: 'rejected', result_data: { auto_rejected: true, reason: 'expired' } })).toBe(false)
    expect(isHandledElsewhere({ status: 'rejected', result_data: { rejected_by: 'user-1' } })).toBe(false)
    expect(isHandledElsewhere({ status: 'pending', result_data: null })).toBe(false)
  })

  it('names what was done another way: the bank row booked, or the account added', () => {
    expect(handledElsewhereReason({ status: 'rejected', result_data: { auto_rejected: true, reason: HANDLED_ELSEWHERE_REASON } })).toBe('already_booked')
    expect(handledElsewhereReason({ status: 'rejected', result_data: { auto_rejected: true, reason: ACCOUNT_EXISTS_REASON } })).toBe('account_exists')
    expect(isHandledElsewhere({ status: 'rejected', result_data: { auto_rejected: true, reason: ACCOUNT_EXISTS_REASON } })).toBe(true)
    expect(handledElsewhereReason({ status: 'rejected', result_data: { reason: ACCOUNT_EXISTS_REASON } })).toBe(null)
    expect(handledElsewhereReason({ status: 'committed', result_data: { auto_rejected: true, reason: HANDLED_ELSEWHERE_REASON } })).toBe(null)
  })

  it('has words for every reason in both languages', () => {
    for (const [reason, { badge, detail }] of Object.entries(HANDLED_ELSEWHERE_TEXT)) {
      expect(isHandledElsewhere({ status: 'rejected', result_data: { auto_rejected: true, reason } })).toBe(true)
      for (const messages of [sv, en]) {
        const pending = messages.pending as unknown as Record<string, string | undefined>
        expect(pending[badge], `${reason} badge`).toBeTruthy()
        expect(pending[detail], `${reason} detail`).toBeTruthy()
      }
    }
  })
})
