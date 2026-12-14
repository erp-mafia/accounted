import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import type { PendingOperation } from '@/types'

const mockAppendProcessingHistory = vi.fn()
vi.mock('@/lib/processing-history/append', () => ({
  appendProcessingHistory: (...args: unknown[]) => mockAppendProcessingHistory(...args),
}))

import { resolveHandledProposals } from '../resolve-handled'
import { ACCOUNT_EXISTS_REASON, handledElsewhereReason, isHandledElsewhere, HANDLED_ELSEWHERE_REASON } from '../handled-elsewhere'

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
})
