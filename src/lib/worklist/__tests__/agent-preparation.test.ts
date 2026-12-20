import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { countPreparedBankRows, readAgentPreparation } from '../agent-preparation'

const NOW = new Date('2026-12-19T10:00:00Z')
const at = (...days: string[]) => days.map((created_at) => ({ created_at }))

let db: ReturnType<typeof createQueuedMockSupabase>
beforeEach(() => {
  vi.clearAllMocks()
  db = createQueuedMockSupabase()
})
const supabase = () => db.supabase as never

describe('readAgentPreparation', () => {
  it('reads three days with work as a rhythm, and the newest as the last one', async () => {
    db.enqueue({ data: at('2026-12-18T09:00:00Z', '2026-12-18T08:00:00Z', '2026-12-11T09:00:00Z', '2026-12-04T09:00:00Z') })
    expect(await readAgentPreparation(supabase(), 'c1', NOW)).toEqual({ lastPreparedAt: '2026-12-18T09:00:00Z', regular: true })
    expect(db.findCall('pending_operations', 'eq')).toEqual(['company_id', 'c1'])
    expect(db.findCall('pending_operations', 'in')).toEqual(['actor_type', ['mcp_oauth', 'api_key']])
    expect(db.findCall('pending_operations', 'gte')).toEqual(['created_at', '2026-11-21T10:00:00.000Z'])
  })

  it('reads many proposals on one day as one day', async () => {
    db.enqueue({ data: at('2026-12-11T09:02:00Z', '2026-12-11T09:01:00Z', '2026-12-11T09:00:00Z') })
    expect(await readAgentPreparation(supabase(), 'c1', NOW)).toEqual({ lastPreparedAt: '2026-12-11T09:02:00Z', regular: false })
  })

  it('counts the days in Swedish time', async () => {
    // 23:30 UTC on the 10th is the 11th in Stockholm: two days, not three.
    db.enqueue({ data: at('2026-12-11T09:00:00Z', '2026-12-10T23:30:00Z', '2026-12-04T09:00:00Z') })
    expect((await readAgentPreparation(supabase(), 'c1', NOW)).regular).toBe(false)
  })

  it('answers nothing prepared for a company without proposals', async () => {
    db.enqueue({ data: [] })
    expect(await readAgentPreparation(supabase(), 'c1', NOW)).toEqual({ lastPreparedAt: null, regular: false })
  })

  it('asks for nothing when the read fails', async () => {
    db.enqueue({ data: null, error: { message: 'boom' } })
    expect(await readAgentPreparation(supabase(), 'c1', NOW)).toEqual({ lastPreparedAt: NOW.toISOString(), regular: true })
  })
})

describe('countPreparedBankRows', () => {
  it('looks up each open bank row a waiting proposal would settle once, in this company only', async () => {
    db.enqueue({
      data: [
        { operation_type: 'categorize_transaction', params: { transaction_id: 't1' } },
        { operation_type: 'bulk_book_transactions', params: { tx_ids: ['t1', 't2'] } },
        { operation_type: 'match_transaction_invoice', params: { transaction_id: 't3', invoice_id: 'i1' } },
        { operation_type: 'categorize_transaction', params: null },
      ],
    })
    db.enqueue({ count: 3 })

    expect(await countPreparedBankRows(supabase(), 'c1')).toBe(3)
    expect(db.findCalls('pending_operations', 'eq')).toEqual([['company_id', 'c1'], ['status', 'pending']])
    expect(db.findCall('pending_operations', 'in')).toEqual(['operation_type', expect.arrayContaining(['categorize_transaction', 'bulk_book_transactions', 'match_transaction_invoice'])])
    expect(db.findCalls('open_bank_rows', 'eq')).toEqual([['company_id', 'c1']])
    expect(db.findCalls('open_bank_rows', 'in')).toEqual([['id', ['t1', 't2', 't3']]])
    expect(db.findCalls('open_bank_rows', 'is')).toEqual([])
  })

  it('counts only untriaged rows where Hem shows that count', async () => {
    db.enqueue({ data: [{ operation_type: 'categorize_transaction', params: { transaction_id: 't1' } }] })
    db.enqueue({ count: 1 })
    expect(await countPreparedBankRows(supabase(), 'c1', { untriagedOnly: true })).toBe(1)
    expect(db.findCalls('open_bank_rows', 'is')).toEqual([['is_business', null]])
  })

  it('adds up a long list slice by slice', async () => {
    db.enqueue({ data: [{ operation_type: 'bulk_book_transactions', params: { tx_ids: Array.from({ length: 250 }, (_, i) => `t${i}`) } }] })
    db.enqueueMany([{ count: 100 }, { count: 90 }, { count: 50 }])
    expect(await countPreparedBankRows(supabase(), 'c1')).toBe(240)
    expect(db.findCalls('open_bank_rows', 'in').map(([, ids]) => (ids as string[]).length)).toEqual([100, 100, 50])
  })

  it('reads no bank rows when no proposal names one', async () => {
    db.enqueue({ data: [] })
    expect(await countPreparedBankRows(supabase(), 'c1')).toBe(0)
    expect(db.supabase.from.mock.calls).toEqual([['pending_operations']])
  })

  it('counts none when a read fails', async () => {
    db.enqueue({ data: null, error: { message: 'boom' } })
    expect(await countPreparedBankRows(supabase(), 'c1')).toBe(0)
    db.enqueue({ data: [{ operation_type: 'categorize_transaction', params: { transaction_id: 't1' } }] })
    db.enqueue({ count: null, error: { message: 'boom' } })
    expect(await countPreparedBankRows(supabase(), 'c1')).toBe(0)
  })
})
