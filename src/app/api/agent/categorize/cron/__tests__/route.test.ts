/**
 * The cron shell around the assistant reads: authorization, the kill
 * switch, the AI gate, and one stored read per planned transaction that got
 * its reservation. The plan and the read itself are covered in
 * lib/agent/categorize/__tests__, the day's ceiling in ./daily-ceiling.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextResponse } from 'next/server'

vi.mock('@/lib/auth/cron', () => ({ verifyCronSecret: vi.fn(() => null) }))
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: vi.fn(() => ({})) }))
const aiStatus = vi.fn()
vi.mock('@/lib/ai', () => ({ getAiStatus: () => aiStatus() }))
const planAssistantReads = vi.fn()
const readTransaction = vi.fn()
const storeRead = vi.fn()
const loadAssistantReadBudget = vi.fn()
const reserveAssistantRead = vi.fn()
vi.mock('@/lib/agent/categorize/plan-reads', () => ({
  planAssistantReads: (...a: unknown[]) => planAssistantReads(...a),
}))
vi.mock('@/lib/agent/categorize/read-budget', () => ({
  loadAssistantReadBudget: (...a: unknown[]) => loadAssistantReadBudget(...a),
  reserveAssistantRead: (...a: unknown[]) => reserveAssistantRead(...a),
}))
vi.mock('@/lib/agent/categorize/read', () => ({
  readTransaction: (...a: unknown[]) => readTransaction(...a),
  storeRead: (...a: unknown[]) => storeRead(...a),
}))

import { verifyCronSecret } from '@/lib/auth/cron'
import { createServiceClient } from '@/lib/supabase/server'
import { GET } from '../route'

const ORIGINAL_MODE = process.env.ASSISTANT_READS_MODE
const request = () => new Request('https://app.accounted.se/api/agent/categorize/cron')

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(verifyCronSecret).mockReturnValue(null)
  aiStatus.mockReturnValue({ configured: true })
  planAssistantReads.mockResolvedValue([])
  loadAssistantReadBudget.mockResolvedValue({ used: 3, usedByCompany: new Map() })
  reserveAssistantRead.mockResolvedValue(true)
  readTransaction.mockResolvedValue({ read: { transaction_id: 'tx-1', account: '5410', confidence: 0.7, has_underlag: false } })
  storeRead.mockResolvedValue(undefined)
  delete process.env.ASSISTANT_READS_MODE
})

afterEach(() => {
  if (ORIGINAL_MODE === undefined) delete process.env.ASSISTANT_READS_MODE
  else process.env.ASSISTANT_READS_MODE = ORIGINAL_MODE
})

describe('GET /api/agent/categorize/cron', () => {
  it('rejects an unauthorized caller without touching the database', async () => {
    vi.mocked(verifyCronSecret).mockReturnValueOnce(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }))
    const res = await GET(request())
    expect(res.status).toBe(401)
    expect(vi.mocked(createServiceClient)).not.toHaveBeenCalled()
    expect(planAssistantReads).not.toHaveBeenCalled()
  })

  it('is off when ASSISTANT_READS_MODE=off', async () => {
    process.env.ASSISTANT_READS_MODE = 'off'
    const res = await GET(request())
    const body = await res.json()
    expect(body.skipped).toBe(true)
    expect(planAssistantReads).not.toHaveBeenCalled()
  })

  it('skips quietly when no AI backend is configured', async () => {
    aiStatus.mockReturnValue({ configured: false })
    const body = await (await GET(request())).json()
    expect(body).toMatchObject({ success: true, skipped: true, reason: 'ai_unconfigured' })
    expect(planAssistantReads).not.toHaveBeenCalled()
  })

  it('reads and stores each planned transaction, and one failure does not stop the rest', async () => {
    const tx = (id: string) => ({ id, company_id: 'co-1', amount: -100, description: 'x' })
    planAssistantReads.mockResolvedValue([
      { companyId: 'co-1', entityType: 'aktiebolag', vatRegistered: true, kind: 'document', tx: tx('tx-1') },
      { companyId: 'co-1', entityType: 'aktiebolag', vatRegistered: true, kind: 'bank_line', tx: tx('tx-2') },
    ])
    readTransaction
      .mockRejectedValueOnce(new Error('model down'))
      .mockResolvedValueOnce({ read: { transaction_id: 'tx-2', account: '6570', confidence: 0.9, has_underlag: true } })
    const body = await (await GET(request())).json()
    expect(body).toMatchObject({ success: true, planned: 2, succeeded: 1, failed: 1 })
    expect(storeRead).toHaveBeenCalledTimes(1)
    expect(storeRead.mock.calls[0][2]).toMatchObject({ transaction_id: 'tx-2' })
    expect(readTransaction.mock.calls[0][3]).toMatchObject({ entityType: 'aktiebolag', vatRegistered: true, samples: 2 })
    expect(reserveAssistantRead.mock.calls.map((call) => call.slice(1))).toEqual([['co-1', 'document'], ['co-1', 'bank_line']])
  })

  it('plans from what the day has spent, and asks the model nothing for a row that got no reservation', async () => {
    const item = (id: string) => ({ companyId: 'co-1', entityType: 'aktiebolag', vatRegistered: true, kind: 'document', tx: { id } })
    planAssistantReads.mockResolvedValue([item('tx-1'), item('tx-2')])
    reserveAssistantRead.mockResolvedValueOnce(false)
    const body = await (await GET(request())).json()
    expect(planAssistantReads.mock.calls[0][1]).toMatchObject({ budget: { used: 3 } })
    expect(body).toMatchObject({ success: true, planned: 2, succeeded: 1, refused: 1, failed: 0 })
    expect(readTransaction.mock.calls.map((call) => call[2].id)).toEqual(['tx-2'])
  })
})
