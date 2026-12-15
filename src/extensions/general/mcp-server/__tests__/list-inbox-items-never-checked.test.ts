/**
 * gnubok_list_inbox_items heals items the bank was never looked in for, as the
 * Inkorg's own list read does (invoice-inbox never-checked.test.ts): after the
 * answer, the newest few, through the same selection and the same check.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const scheduled: Array<() => Promise<void> | void> = []
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (work: () => Promise<void> | void) => {
    scheduled.push(work)
  },
}))

const checkNeverChecked = vi.hoisted(() => vi.fn())
vi.mock('@/lib/operations/inbox-bank-match', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/operations/inbox-bank-match')>()),
  checkNeverCheckedInboxItems: checkNeverChecked,
}))

import { NEVER_CHECKED_PER_LIST_READ } from '@/lib/operations/inbox-bank-match'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { tools } from '../server'

const tool = tools.find((candidate) => candidate.name === 'gnubok_list_inbox_items')!

const item = (id: string, created_at: string, overrides: Record<string, unknown> = {}) => ({
  id,
  document_id: `doc-${id}`,
  status: 'received',
  source: 'upload',
  created_at,
  extracted_data: null,
  matched_supplier_id: null,
  matched_transaction_id: null,
  created_supplier_invoice_id: null,
  created_journal_entry_id: null,
  routed_to_arkiv_at: null,
  bank_match_checked_at: null,
  bank_match_source_key: null,
  document_attachments: null,
  document_hold: { journal_entry_id: null, entry: null },
  ...overrides,
})

async function list(rows: unknown[]) {
  const { supabase, enqueue, findCall } = createQueuedMockSupabase()
  enqueue({ data: rows, error: null })
  const result = (await tool.execute({}, 'company-1', 'user-1', supabase as never)) as { items: Array<Record<string, unknown>>; count: number }
  return { result, supabase, findCall }
}

beforeEach(() => {
  vi.clearAllMocks()
  scheduled.length = 0
  checkNeverChecked.mockResolvedValue([])
})

describe('gnubok_list_inbox_items: never-checked items', () => {
  it('answers first, then checks the newest few after the answer', async () => {
    const { result, supabase, findCall } = await list(Array.from({ length: 8 }, (_, i) => item(`i${8 - i}`, `2026-09-0${8 - i}T00:00:00Z`)))
    expect(result.count).toBe(8)
    expect(findCall('invoice_inbox_items', 'select')?.[0]).toContain('bank_match_checked_at, bank_match_source_key')
    expect(result.items[0]).not.toHaveProperty('bank_match_checked_at')
    // Not yet: the check runs after the answer.
    expect(checkNeverChecked).not.toHaveBeenCalled()
    expect(scheduled).toHaveLength(1)
    await scheduled[0]()
    const ids = ['i8', 'i7', 'i6', 'i5', 'i4']
    expect(ids).toHaveLength(NEVER_CHECKED_PER_LIST_READ)
    expect(checkNeverChecked).toHaveBeenCalledWith(supabase, 'company-1', ids, expect.anything())
  })

  it('schedules nothing for items that were checked, are handled, or while a check just landed', async () => {
    await list([item('a', '2026-09-01T00:00:00Z', { bank_match_checked_at: '2026-10-01T00:00:00Z', bank_match_source_key: 'v1:0000abcd-r3' })])
    await list([
      item('b', '2026-09-01T00:00:00Z', { matched_transaction_id: 'tx-1' }),
      item('c', '2026-09-02T00:00:00Z', { document_hold: { journal_entry_id: 'je-1', entry: { status: 'posted' } } }),
    ])
    await list([
      item('d', '2026-09-01T00:00:00Z'),
      item('e', '2026-09-02T00:00:00Z', { bank_match_checked_at: new Date(Date.now() - 1_000).toISOString(), bank_match_source_key: 'v1:0000abcd-r3' }),
    ])
    expect(scheduled).toHaveLength(0)
  })
})
