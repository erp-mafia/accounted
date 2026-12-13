/**
 * Tests for the pending_operations expiry cron: stale (>30 days) pending
 * staged operations are auto-rejected with the commit dispatcher's
 * result_data shape ({ auto_rejected: true, reason: 'expired' }) so the
 * /pending UI can render them as "Utgick automatiskt".
 *
 * The same run also invokes the stuck-'committing' recovery sweep (#843,
 * lib/pending-operations/recover-stuck-committing.ts), mocked here: its
 * decision logic has its own unit + pg-real tests.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'

vi.mock('@/lib/auth/cron', () => ({
  verifyCronSecret: vi.fn(() => null),
}))

vi.mock('@/lib/pending-operations/recover-stuck-committing', () => ({
  recoverStuckCommittingOperations: vi.fn(async () => ({
    scanned: 0,
    committed: 0,
    rejected: 0,
    skipped: 0,
  })),
}))

vi.mock('@/lib/suggestions/sweep', () => ({
  runScheduledSuggestions: vi.fn(async () => ({ ran: false, companies: 0, staged: 0, skipped_full: 0, stopped_early: false })),
}))

interface FilterCall {
  method: string
  args: unknown[]
}

interface UpdateCapture {
  payload: Record<string, unknown> | null
  filters: FilterCall[]
}

const updateCalls: UpdateCapture[] = []
let updateResults: Array<{ data: unknown; error: unknown }> = []

vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: vi.fn(() => ({
    from: vi.fn(() => {
      const capture: UpdateCapture = { payload: null, filters: [] }
      updateCalls.push(capture)
      const result = updateResults.shift() ?? { data: [], error: null }
      const chain: Record<string, unknown> = {}
      chain.update = vi.fn((payload: Record<string, unknown>) => {
        capture.payload = payload
        return chain
      })
      chain.eq = vi.fn((...args: unknown[]) => {
        capture.filters.push({ method: 'eq', args })
        return chain
      })
      chain.lt = vi.fn((...args: unknown[]) => {
        capture.filters.push({ method: 'lt', args })
        return chain
      })
      chain.select = vi.fn((...args: unknown[]) => {
        capture.filters.push({ method: 'select', args })
        return chain
      })
      // Thenable: awaiting the builder resolves the queued result.
      chain.then = (resolve: (v: unknown) => unknown) => Promise.resolve(result).then(resolve)
      return chain
    }),
  })),
}))

import { GET } from '../route'
import { verifyCronSecret } from '@/lib/auth/cron'
import { eventBus } from '@/lib/events/bus'
import { createServiceClient } from '@/lib/supabase/server'
import { recoverStuckCommittingOperations } from '@/lib/pending-operations/recover-stuck-committing'
import { createCronRequest } from '@/tests/helpers'

function daysAgo(iso: string): number {
  return (Date.now() - new Date(iso).getTime()) / 86_400_000
}

beforeEach(() => {
  vi.clearAllMocks()
  updateCalls.length = 0
  updateResults = []
})

describe('GET /api/pending-operations/expire/cron', () => {
  it('flips stale pending rows to rejected with the auto-expired marker', async () => {
    updateResults = [
      { data: [{ id: 'op-1', company_id: 'c-1' }, { id: 'op-2', company_id: 'c-2' }], error: null },
    ]

    const response = await GET(createCronRequest('/api/pending-operations/expire/cron'))
    const json = await response.json()

    expect(json.success).toBe(true)
    expect(json.expired).toBe(2)
    expect(daysAgo(json.cutoff)).toBeCloseTo(30, 0)

    expect(updateCalls).toHaveLength(1)
    const call = updateCalls[0]

    // The update payload: terminal rejected status + the exact result_data
    // shape the commit dispatcher uses for its own auto-rejects, with the
    // strict 'expired' reason the UI badge keys on. The category is the
    // system's 'expired', never a person's; no free-text reason is invented.
    expect(call.payload).toBeTruthy()
    expect(call.payload!.status).toBe('rejected')
    expect(Number.isNaN(new Date(call.payload!.resolved_at as string).getTime())).toBe(false)
    expect(call.payload!.result_data).toEqual({ auto_rejected: true, reason: 'expired' })
    expect(call.payload!.rejection_category).toBe('expired')
    expect(call.payload).not.toHaveProperty('rejection_reason')

    // CAS on status='pending' (skips concurrently-claimed 'committing' rows)
    // + the 30-day created_at cutoff.
    const eq = call.filters.find((f) => f.method === 'eq')!
    expect(eq.args).toEqual(['status', 'pending'])
    const lt = call.filters.find((f) => f.method === 'lt')!
    expect(lt.args[0]).toBe('created_at')
    expect(daysAgo(lt.args[1] as string)).toBeCloseTo(30, 0)
    // .select() must be chained: without it PostgREST returns no rows and
    // the endpoint would permanently report expired: 0.
    expect(call.filters.some((f) => f.method === 'select')).toBe(true)
  })

  it('sends pending_operation.rejected for each expired proposal, and an event that fails never fails the run', async () => {
    updateResults = [{ data: [{ id: 'op-1', company_id: 'c-1', user_id: 'u-1' }, { id: 'op-2', company_id: 'c-2', user_id: 'u-2' }], error: null }]
    const emit = vi.spyOn(eventBus, 'emit').mockRejectedValueOnce(new Error('down'))

    const response = await GET(createCronRequest('/api/pending-operations/expire/cron'))

    expect(await response.json()).toMatchObject({ success: true, expired: 2 })
    expect(emit.mock.calls.map(([event]) => event)).toEqual(
      [
        ['op-1', 'c-1', 'u-1'],
        ['op-2', 'c-2', 'u-2'],
      ].map(([operationId, companyId, userId]) => ({
        type: 'pending_operation.rejected',
        payload: expect.objectContaining({ operationId, companyId, userId, status: 'rejected', taskState: 'cancelled', rejectionCategory: 'expired' }),
      })),
    )
    emit.mockRestore()
  })

  it('reports zero when no rows are stale', async () => {
    updateResults = [{ data: [], error: null }]

    const response = await GET(createCronRequest('/api/pending-operations/expire/cron'))
    const json = await response.json()

    expect(json).toEqual({
      success: true,
      expired: 0,
      cutoff: expect.any(String),
      recovery: { scanned: 0, committed: 0, rejected: 0, skipped: 0 },
      suggestions: { ran: false, companies: 0, staged: 0, skipped_full: 0, stopped_early: false },
    })
  })

  it('runs the scheduled suggestions with the service client, and survives their failure', async () => {
    const { runScheduledSuggestions } = await import('@/lib/suggestions/sweep')
    updateResults = [{ data: [], error: null }]
    await GET(createCronRequest('/api/pending-operations/expire/cron'))
    expect(vi.mocked(runScheduledSuggestions)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(runScheduledSuggestions).mock.calls[0][0]).toBe(vi.mocked(createServiceClient).mock.results[0].value)

    updateResults = [{ data: [], error: null }]
    vi.mocked(runScheduledSuggestions).mockRejectedValueOnce(new Error('boom'))
    const response = await GET(createCronRequest('/api/pending-operations/expire/cron'))
    const json = await response.json()
    expect(json.success).toBe(true)
    expect(json.suggestions).toEqual({ error: 'suggestions_sweep_failed' })
  })

  it('invokes the stuck-committing recovery sweep with the service client', async () => {
    updateResults = [{ data: [], error: null }]
    vi.mocked(recoverStuckCommittingOperations).mockResolvedValueOnce({
      scanned: 3,
      committed: 1,
      partial: 0,
      unknown: 2,
      skipped: 0,
    })

    const response = await GET(createCronRequest('/api/pending-operations/expire/cron'))
    const json = await response.json()

    expect(vi.mocked(recoverStuckCommittingOperations)).toHaveBeenCalledTimes(1)
    const [client, opts] = vi.mocked(recoverStuckCommittingOperations).mock.calls[0]
    expect(client).toBe(vi.mocked(createServiceClient).mock.results[0].value)
    expect(opts?.log).toBeDefined()
    expect(json.recovery).toEqual({ scanned: 3, committed: 1, partial: 0, unknown: 2, skipped: 0 })
  })

  it('a recovery sweep failure never masks a successful expiry pass', async () => {
    updateResults = [{ data: [{ id: 'op-1', company_id: 'c-1' }], error: null }]
    vi.mocked(recoverStuckCommittingOperations).mockRejectedValueOnce(new Error('sweep boom'))

    const response = await GET(createCronRequest('/api/pending-operations/expire/cron'))
    const json = await response.json()

    expect(response.status).toBe(200)
    expect(json.success).toBe(true)
    expect(json.expired).toBe(1)
    // Static marker only: the raw error stays in the structured log.
    expect(json.recovery).toEqual({ error: 'recovery_sweep_failed' })
  })

  it('returns 401 without touching the database when cron auth fails', async () => {
    vi.mocked(verifyCronSecret).mockReturnValueOnce(
      NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    )

    const response = await GET(createCronRequest('/api/pending-operations/expire/cron'))

    expect(response.status).toBe(401)
    expect(vi.mocked(createServiceClient)).not.toHaveBeenCalled()
    expect(vi.mocked(recoverStuckCommittingOperations)).not.toHaveBeenCalled()
  })

  it('returns an error envelope when the update fails', async () => {
    updateResults = [{ data: null, error: { message: 'boom', code: 'XX000' } }]

    const response = await GET(createCronRequest('/api/pending-operations/expire/cron'))

    expect(response.status).toBeGreaterThanOrEqual(500)
  })
})
