/**
 * The cron shell around the payment feed read: authorization, the
 * no-connector-key exit, the due-connection query, the owed ends and
 * per-connection isolation. The read itself is covered by
 * lib/webshop-orders/payment-feeds/__tests__/sync.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createFakeDb, type FakeDb } from '@/lib/webshop-orders/payment-feeds/__tests__/fake-db'

const h = vi.hoisted(() => ({
  db: null as unknown as FakeDb,
  configured: true,
  sync: vi.fn(),
  owedEnds: vi.fn(),
}))

vi.mock('@/lib/auth/cron', () => ({ verifyCronSecret: vi.fn(() => null) }))
vi.mock('@/lib/auth/api-keys', () => ({ createServiceClientNoCookies: () => h.db.client }))
vi.mock('@/lib/webshop-orders/payment-feeds/connect-client', () => ({ isPaymentFeedsConnectConfigured: () => h.configured }))
vi.mock('@/lib/webshop-orders/payment-feeds/service', () => ({
  paymentFeedsConnectDeps: () => ({}),
  retryOwedPaymentFeedDisconnects: (...args: unknown[]) => h.owedEnds(...args),
}))
vi.mock('@/lib/webshop-orders/payment-feeds/sync', () => ({ syncPaymentFeedConnection: (...args: unknown[]) => h.sync(...args) }))

import { verifyCronSecret } from '@/lib/auth/cron'
import { GET } from '../route'

const request = () => new Request('https://app.accounted.se/api/webshop-orders/payment-feeds/cron')
const synced = (id: string, over: Record<string, unknown> = {}) => ({
  connectionId: id,
  status: 'synced',
  transactions: { imported: 3 },
  payouts: { stored: 1, skipped: {}, issues: [], reports: { imported: 0, withoutConsumerVat: 0, refused: [] } },
  ...over,
})

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(verifyCronSecret).mockReturnValue(null)
  h.configured = true
  h.owedEnds.mockResolvedValue({ ended: 0, failed: 0 })
  h.db = createFakeDb({
    payment_feed_connections: [
      { id: 'due', status: 'active', next_run_at: '2026-01-01T00:00:00Z' },
      { id: 'later', status: 'active', next_run_at: '2999-01-01T00:00:00Z' },
      { id: 'ended', status: 'disconnected', next_run_at: '2026-01-01T00:00:00Z' },
      { id: 'waiting', status: 'reconnect_required', next_run_at: '2026-01-01T00:00:00Z' },
      { id: 'due-2', status: 'active', next_run_at: '2026-01-02T00:00:00Z' },
    ],
  })
})

describe('GET /api/webshop-orders/payment-feeds/cron', () => {
  it('refuses a caller without the cron secret', async () => {
    vi.mocked(verifyCronSecret).mockReturnValue(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }))
    expect((await GET(request())).status).toBe(401)
    expect(h.sync).not.toHaveBeenCalled()
    expect(h.owedEnds).not.toHaveBeenCalled()
  })

  it('ends at once on an installation without a connector key', async () => {
    h.configured = false
    const body = await (await GET(request())).json()
    expect(body).toMatchObject({ skipped: true })
    expect(h.sync).not.toHaveBeenCalled()
  })

  it('reads every active connection that is due, and only those', async () => {
    h.sync.mockImplementation(async (_db: unknown, id: string) => synced(id))
    const body = await (await GET(request())).json()
    expect(h.sync.mock.calls.map((c) => c[1]).sort()).toEqual(['due', 'due-2'])
    expect(body).toMatchObject({ success: true, connections: 2, imported: 6, payouts: 2, failed: 0 })
  })

  it('ends what is owed at Connect before the reads, and reads on when that fails', async () => {
    h.owedEnds.mockResolvedValueOnce({ ended: 2, failed: 1 })
    h.sync.mockImplementation(async (_db: unknown, id: string) => synced(id))
    expect(await (await GET(request())).json()).toMatchObject({ owedEnds: { ended: 2, failed: 1 }, connections: 2 })

    h.owedEnds.mockRejectedValueOnce(new Error('boom'))
    expect(await (await GET(request())).json()).toMatchObject({ success: true, owedEnds: { ended: 0, failed: 0 }, connections: 2 })
  })

  it('hands each connection the run deadline, and counts the ones it stopped or that failed', async () => {
    const before = Date.now()
    h.sync.mockImplementation(async (_db: unknown, id: string) =>
      synced(id, id === 'due-2' ? { stoppedEarly: true } : { status: 'failed', errorCode: 'CONNECTOR_PAYMENT_FEEDS_PROVIDER_ERROR' }),
    )
    const body = await (await GET(request())).json()
    const deadlines = h.sync.mock.calls.map((c) => (c[2] as { deadlineMs: number }).deadlineMs)
    expect(new Set(deadlines).size).toBe(1)
    expect(deadlines[0]).toBeGreaterThanOrEqual(before + 200_000)
    expect(deadlines[0]).toBeLessThanOrEqual(Date.now() + 200_000)
    expect(body).toMatchObject({ stoppedEarly: 1, failed: 1, deferred: 0 })
  })

  it('counts what the runs left for a person: payouts not stored, refused reports, connections that need a look', async () => {
    h.sync.mockImplementation(async (_db: unknown, id: string) =>
      id === 'due'
        ? synced(id, {
            payouts: {
              stored: 0,
              skipped: { no_lines: 2, amount_not_positive: 1 },
              issues: [],
              reports: { imported: 0, withoutConsumerVat: 0, refused: [{ reference: 'PAY1', code: 'KUSTOM_SETTLEMENT_TOTALS_MISMATCH' }] },
            },
            attention: { health: 'degraded', code: 'PAYMENT_FEED_REPORT_REFUSED' },
          })
        : synced(id),
    )
    expect(await (await GET(request())).json()).toMatchObject({ payoutsSkipped: 3, reportsRefused: 1, needingALook: 1, payouts: 1 })

    h.sync.mockImplementation(async (_db: unknown, id: string) => synced(id))
    expect(await (await GET(request())).json()).toMatchObject({ payoutsSkipped: 0, reportsRefused: 0, needingALook: 0 })
  })

  it('keeps going when one connection throws', async () => {
    h.sync.mockImplementation(async (_db: unknown, id: string) => {
      if (id === 'due') throw new Error('boom')
      return synced(id)
    })
    const body = await (await GET(request())).json()
    expect(h.sync).toHaveBeenCalledTimes(2)
    expect(body).toMatchObject({ success: true, connections: 2, imported: 3, errors: 1 })
  })
})
