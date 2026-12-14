import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { supersedeIdenticalProposals } from '../identical-proposal'

const STAGER = { userId: 'user-1', actorType: 'api_key', actorId: 'key-1' }
const REPLACEMENT = { stager: STAGER, actorLabel: 'Claude (Anthropic)', channel: 'mcp' as const }
const CREATED = '2026-12-15T10:00:00.123456+00:00'

beforeEach(() => vi.clearAllMocks())

describe('supersedeIdenticalProposals', () => {
  // Two identical cut-offs staged at the same moment (two tabs, or an agent's
  // parallel calls): each looking at every twin would reject the other and
  // leave none waiting. Only a twin staged before this one is its to reject.
  it('looks only at twins staged before this one', async () => {
    const { supabase, findCalls } = createQueuedMockSupabase()

    await supersedeIdenticalProposals(
      supabase as never,
      'company-1',
      { id: 'op-new', operationType: 'post_kontantmetod_cutoff', params: { fiscal_period_id: 'fp-1' }, batchId: null, createdAt: CREATED },
      REPLACEMENT,
    )

    expect(findCalls('pending_operations', 'lt')).toEqual([['created_at', CREATED]])
  })

  it('reads nothing for a type where two identical proposals can be two real events', async () => {
    const { supabase, findCalls } = createQueuedMockSupabase()

    const ids = await supersedeIdenticalProposals(
      supabase as never,
      'company-1',
      { id: 'op-new', operationType: 'create_voucher', params: { lines: [] }, batchId: null, createdAt: CREATED },
      REPLACEMENT,
    )

    expect(ids).toEqual([])
    expect(findCalls('pending_operations', 'select')).toHaveLength(0)
  })

  it('finds a key by its id, so an older proposal under another actor type is still its own', async () => {
    const { supabase, findCalls } = createQueuedMockSupabase()

    await supersedeIdenticalProposals(
      supabase as never,
      'company-1',
      { id: 'op-new', operationType: 'import_sie', params: {}, batchId: null, createdAt: CREATED },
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
      { id: 'op-new', operationType: 'import_sie', params: { filename: 'a.se', mappings: { '1930': '1930' }, note: undefined }, batchId: null, createdAt: CREATED },
      REPLACEMENT,
    )

    expect(ids).toEqual(['op-older'])
  })

  it('looks within the batch the new operation belongs to', async () => {
    const { supabase, findCall } = createQueuedMockSupabase()

    await supersedeIdenticalProposals(
      supabase as never,
      'company-1',
      { id: 'op-new', operationType: 'reverse_entry', params: { entry_id: 'e-1' }, batchId: 'batch-1', createdAt: CREATED },
      REPLACEMENT,
    )
    expect(findCall('pending_operations', 'is')).toBeUndefined()

    const other = createQueuedMockSupabase()
    await supersedeIdenticalProposals(
      other.supabase as never,
      'company-1',
      { id: 'op-new', operationType: 'reverse_entry', params: { entry_id: 'e-1' }, batchId: null, createdAt: CREATED },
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
  ])('rejects an older identical %s as superseded', async (operationType, params) => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: [{ id: 'op-older', params }], error: null })
    enqueue({ data: [{ id: 'op-older', status: 'pending', operation_type: operationType, risk_level: 'medium' }], error: null })
    enqueue({ data: [{ id: 'op-older' }], error: null })

    const ids = await supersedeIdenticalProposals(
      supabase as never,
      'company-1',
      { id: 'op-new', operationType, params, batchId: null, createdAt: CREATED },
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
        { id: 'op-new', operationType: 'reverse_entry', params: { entry_id: 'e-1' }, batchId: null, createdAt: CREATED },
        REPLACEMENT,
      ),
    ).resolves.toEqual([])
  })
})
