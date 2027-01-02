import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { supersedeIdenticalProposals } from '../identical-proposal'

const STAGER = { userId: 'user-1', actorType: 'api_key', actorId: 'key-1' }
const REPLACEMENT = { stager: STAGER, actorLabel: 'Claude (Anthropic)', channel: 'mcp' as const }
const NUMBER = 128

beforeEach(() => vi.clearAllMocks())

describe('supersedeIdenticalProposals', () => {
  // Two identical cut-offs staged at the same moment (two tabs, or an agent's
  // parallel calls): each looking at every twin would reject the other and
  // leave none waiting. Only a twin with a lower number is its to reject: the
  // number follows commit order, created_at (the transaction's start) does not.
  it('looks only at twins numbered before this one', async () => {
    const { supabase, findCalls } = createQueuedMockSupabase()

    await supersedeIdenticalProposals(
      supabase as never,
      'company-1',
      { id: 'op-new', operationType: 'post_kontantmetod_cutoff', params: { fiscal_period_id: 'fp-1' }, batchId: null, operationNumber: NUMBER },
      REPLACEMENT,
    )

    expect(findCalls('pending_operations', 'lt')).toEqual([['operation_number', NUMBER]])
  })

  it('supersedes nothing when the staged row carries no number to order by', async () => {
    const { supabase, findCalls } = createQueuedMockSupabase()

    const ids = await supersedeIdenticalProposals(
      supabase as never,
      'company-1',
      { id: 'op-new', operationType: 'post_kontantmetod_cutoff', params: { fiscal_period_id: 'fp-1' }, batchId: null, operationNumber: null },
      REPLACEMENT,
    )

    expect(ids).toEqual([])
    expect(findCalls('pending_operations', 'select')).toHaveLength(0)
  })

  it('reads nothing for a type where two identical proposals can be two real events', async () => {
    const { supabase, findCalls } = createQueuedMockSupabase()

    const ids = await supersedeIdenticalProposals(
      supabase as never,
      'company-1',
      { id: 'op-new', operationType: 'create_voucher', params: { lines: [] }, batchId: null, operationNumber: NUMBER },
      REPLACEMENT,
    )

    expect(ids).toEqual([])
    expect(findCalls('pending_operations', 'select')).toHaveLength(0)
  })

  it('takes the omföring of last year\'s result as one intention: a fiscal year has one', async () => {
    const { supabase, findCalls } = createQueuedMockSupabase()

    await supersedeIdenticalProposals(
      supabase as never,
      'company-1',
      {
        id: 'op-new',
        operationType: 'create_voucher',
        params: { fiscal_period_id: 'fp-1', lines: [], moves_prior_result: true },
        batchId: null,
        operationNumber: NUMBER,
      },
      REPLACEMENT,
    )

    expect(findCalls('pending_operations', 'eq')).toContainEqual(['operation_type', 'create_voucher'])
    expect(findCalls('pending_operations', 'lt')).toEqual([['operation_number', NUMBER]])
  })

  it('finds a key by its id, so an older proposal under another actor type is still its own', async () => {
    const { supabase, findCalls } = createQueuedMockSupabase()

    await supersedeIdenticalProposals(
      supabase as never,
      'company-1',
      { id: 'op-new', operationType: 'import_sie', params: {}, batchId: null, operationNumber: NUMBER },
      { ...REPLACEMENT, stager: { ...STAGER, actorType: 'mcp_oauth' } },
    )

    const eqs = findCalls('pending_operations', 'eq').map(([column]) => column)
    expect(eqs).toContain('actor_id')
    expect(eqs).not.toContain('actor_type')
  })

  it('compares params as stored jsonb returns them, key order and undefined aside', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [{ id: 'op-older', params: { mappings: { '1930': '1930' }, filename: 'a.se' } }], error: null })
    enqueue({ data: [{ id: 'op-older', status: 'pending', operation_type: 'import_sie', risk_level: 'high' }], error: null })
    enqueue({ data: [{ id: 'op-older' }], error: null })

    const ids = await supersedeIdenticalProposals(
      supabase as never,
      'company-1',
      { id: 'op-new', operationType: 'import_sie', params: { filename: 'a.se', mappings: { '1930': '1930' }, note: undefined }, batchId: null, operationNumber: NUMBER },
      REPLACEMENT,
    )

    expect(ids).toEqual(['op-older'])
  })

  it('looks within the batch the new operation belongs to', async () => {
    const { supabase, findCall } = createQueuedMockSupabase()

    await supersedeIdenticalProposals(
      supabase as never,
      'company-1',
      { id: 'op-new', operationType: 'reverse_entry', params: { entry_id: 'e-1' }, batchId: 'batch-1', operationNumber: NUMBER },
      REPLACEMENT,
    )
    expect(findCall('pending_operations', 'is')).toBeUndefined()

    const other = createQueuedMockSupabase()
    await supersedeIdenticalProposals(
      other.supabase as never,
      'company-1',
      { id: 'op-new', operationType: 'reverse_entry', params: { entry_id: 'e-1' }, batchId: null, operationNumber: NUMBER },
      REPLACEMENT,
    )
    expect(other.findCalls('pending_operations', 'is')).toContainEqual(['batch_id', null])
  })

  // A link of one verifikat to one invoice can exist once (invoice_payments is
  // unique on journal_entry_id and invoice_id), and an inbox item is deleted
  // once: an agent that staged the same links again, had the new ones
  // approved, and left the old ones in the queue saw every old one fail
  // ("Invoice is already fully paid") when they were approved days later.
  it.each([
    ['link_invoice_voucher', { invoice_id: 'inv-1', journal_entry_id: 'je-1', amount: 811 }],
    ['delete_inbox_item', { inbox_item_id: 'item-1' }],
    // Approved one after the other, they would take the amount off the credit and the invoice twice.
    ['set_off_supplier_credit', { supplier_invoice_id: 'cre-1', allocations: [{ supplier_invoice_id: 'inv-1', amount: 400 }], setoff_date: '2026-05-20' }],
  ])('rejects an older identical %s as superseded', async (operationType, params) => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: [{ id: 'op-older', params }], error: null })
    enqueue({ data: [{ id: 'op-older', status: 'pending', operation_type: operationType, risk_level: 'medium' }], error: null })
    enqueue({ data: [{ id: 'op-older' }], error: null })

    const ids = await supersedeIdenticalProposals(
      supabase as never,
      'company-1',
      { id: 'op-new', operationType, params, batchId: null, operationNumber: NUMBER },
      REPLACEMENT,
    )

    expect(ids).toEqual(['op-older'])
    expect(findCall('pending_operations', 'eq')).toEqual(['company_id', 'company-1'])
  })

  it('never throws: a failed read leaves the twin pending', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: { message: 'connection reset' } })

    await expect(
      supersedeIdenticalProposals(
        supabase as never,
        'company-1',
        { id: 'op-new', operationType: 'reverse_entry', params: { entry_id: 'e-1' }, batchId: null, operationNumber: NUMBER },
        REPLACEMENT,
      ),
    ).resolves.toEqual([])
  })
})
