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
  it('counts each open bank row a waiting proposal names once', async () => {
    db.enqueue({
      data: [
        { operation_type: 'categorize_transaction', params: { transaction_id: 't1' } },
        { operation_type: 'bulk_book_transactions', params: { tx_ids: ['t1', 't2'] } },
        { operation_type: 'categorize_transaction', params: null },
      ],
    })
    db.enqueue({ count: 2 })
    expect(await countPreparedBankRows(supabase(), 'c1')).toBe(2)
  })

  it('reads no bank rows when no proposal names one', async () => {
    db.enqueue({ data: [] })
    expect(await countPreparedBankRows(supabase(), 'c1')).toBe(0)
  })

  it('counts none when a read fails', async () => {
    db.enqueue({ data: null, error: { message: 'boom' } })
    expect(await countPreparedBankRows(supabase(), 'c1')).toBe(0)
    db.enqueue({ data: [{ operation_type: 'categorize_transaction', params: { transaction_id: 't1' } }] })
    db.enqueue({ count: null, error: { message: 'boom' } })
    expect(await countPreparedBankRows(supabase(), 'c1')).toBe(0)
  })
})
