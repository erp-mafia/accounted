import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextResponse } from 'next/server'
import { parseJsonResponse, createQueuedMockSupabase } from '@/tests/helpers'

const { supabase: mockSupabase, enqueue, reset } = createQueuedMockSupabase()

vi.mock('@/lib/auth/cron', () => ({ verifyCronSecret: vi.fn(() => null) }))
vi.mock('@/lib/supabase/service-client', () => ({ createServiceRoleClient: vi.fn(() => mockSupabase) }))
vi.mock('@/lib/arkiv/agreements/observe', () => ({ observeObligations: vi.fn() }))
vi.mock('@/lib/documents/jobs/queue', () => ({ enqueueDocumentJob: vi.fn() }))
vi.mock('@/lib/arkiv/facts/derive-company', () => ({ deriveCompanyFacts: vi.fn(async () => ({ recorded: 3, retired: 1, predicates: ['revenue_12m'] })) }))
vi.mock('@/lib/commitments/agreements', () => ({ refreshManualAgreements: vi.fn() }))
// Asks the real question of a real database in tests/tool-pg/archived-company-sweeps.tool.test.ts.
vi.mock('@/lib/company/live-company', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/company/live-company')>()),
  liveCompanyIds: async (_supabase: unknown, ids: readonly string[]) => new Set(ids.filter((id) => id !== 'co-archived')),
}))

// Only the error level is swapped: the run's one error line is asserted.
const logError = vi.hoisted(() => vi.fn())
vi.mock('@/lib/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/logger')>()
  return {
    ...actual,
    createLogger: (module: string, base?: Parameters<typeof actual.createLogger>[1]) => ({
      ...actual.createLogger(module, base),
      error: logError,
    }),
  }
})

import { GET } from '../route'
import { verifyCronSecret } from '@/lib/auth/cron'
import { observeObligations } from '@/lib/arkiv/agreements/observe'
import { enqueueDocumentJob } from '@/lib/documents/jobs/queue'
import { refreshManualAgreements } from '@/lib/commitments/agreements'
import { deriveCompanyFacts } from '@/lib/arkiv/facts/derive-company'

const call = () => GET(new Request('http://localhost/api/arkiv/derive/cron'))
const weekAgo = new Date(Date.now() - 8 * 86_400_000).toISOString()
const yesterday = new Date(Date.now() - 86_400_000).toISOString()

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://localhost'
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'key'
  process.env.ARKIV_BRAIN_COMPANY_IDS = 'co-1'
})

afterEach(() => {
  delete process.env.ARKIV_BRAIN_COMPANY_IDS
  delete process.env.BOLAGET_COMPANY_IDS
})

describe('GET /api/arkiv/derive/cron', () => {
  it('rejects a request without the cron secret', async () => {
    ;(verifyCronSecret as ReturnType<typeof vi.fn>).mockReturnValueOnce(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }))
    expect((await parseJsonResponse(await call())).status).toBe(401)
    expect(observeObligations).not.toHaveBeenCalled()
  })

  it('observes every company in the rollout and re-queues agreements older than a week', async () => {
    enqueue({
      data: [
        { company_id: 'co-1', source_document_id: 'doc-old', derived_at: weekAgo },
        { company_id: 'co-1', source_document_id: 'doc-fresh', derived_at: yesterday },
        { company_id: 'co-outside', source_document_id: 'doc-x', derived_at: weekAgo },
      ],
    })
    ;(observeObligations as ReturnType<typeof vi.fn>).mockResolvedValue({ checked: 3, matched: 1, missed: 1 })
    ;(enqueueDocumentJob as ReturnType<typeof vi.fn>).mockResolvedValue(true)
    const { status, body } = await parseJsonResponse(await call())
    expect(status).toBe(200)
    expect(body).toEqual({ ok: true, companies: 1, checked: 3, matched: 1, missed: 1, rederived: 1, failed: 0, skipped: 0, facts: { companies: 1, recorded: 3, retired: 1, failed: 0, skipped: 0 } })
    expect(observeObligations).toHaveBeenCalledTimes(1)
    expect(observeObligations).toHaveBeenCalledWith(mockSupabase, 'co-1', expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/))
    expect(enqueueDocumentJob).toHaveBeenCalledTimes(1)
    expect(enqueueDocumentJob).toHaveBeenCalledWith(mockSupabase, 'co-1', 'doc-old', 'derive')
  })

  it('leaves an archived company in the rollout out of all three passes', async () => {
    process.env.ARKIV_BRAIN_COMPANY_IDS = 'co-archived,co-1'
    process.env.BOLAGET_COMPANY_IDS = 'co-archived,co-1'
    enqueue({
      data: ['co-archived', 'co-1'].map((company_id) => ({ company_id, source_document_id: `doc-${company_id}`, derived_at: weekAgo })),
    })
    enqueue({ data: [{ company_id: 'co-archived' }, { company_id: 'co-1' }] })
    ;(observeObligations as ReturnType<typeof vi.fn>).mockResolvedValue({ checked: 0, matched: 0, missed: 0 })
    ;(enqueueDocumentJob as ReturnType<typeof vi.fn>).mockResolvedValue(true)
    ;(refreshManualAgreements as ReturnType<typeof vi.fn>).mockResolvedValue(1)
    expect((await parseJsonResponse(await call())).status).toBe(200)
    for (const work of [observeObligations, enqueueDocumentJob, refreshManualAgreements, deriveCompanyFacts]) {
      expect([...new Set((work as ReturnType<typeof vi.fn>).mock.calls.map((args) => args[1]))]).toEqual(['co-1'])
    }
  })

  it('reads agreements past the 1000-row page, so a rollout company on the second page is observed', async () => {
    enqueue({ data: Array.from({ length: 1000 }, (_, i) => ({ company_id: 'co-outside', source_document_id: `doc-${i}`, derived_at: yesterday })) })
    enqueue({ data: [{ company_id: 'co-1', source_document_id: 'doc-late', derived_at: yesterday }] })
    ;(observeObligations as ReturnType<typeof vi.fn>).mockResolvedValue({ checked: 0, matched: 0, missed: 0 })
    const { status, body } = await parseJsonResponse(await call())
    expect(status).toBe(200)
    expect(body).toMatchObject({ companies: 1 })
    expect(observeObligations).toHaveBeenCalledWith(mockSupabase, 'co-1', expect.any(String))
  })

  it('keeps going when one company fails, and reports it as one error', async () => {
    process.env.ARKIV_BRAIN_COMPANY_IDS = 'co-1,co-2,co-3'
    enqueue({
      data: ['co-1', 'co-2', 'co-3'].map((company_id) => ({ company_id, source_document_id: `doc-${company_id}`, derived_at: yesterday })),
    })
    ;(observeObligations as ReturnType<typeof vi.fn>).mockImplementation(async (_s: unknown, companyId: string) => {
      if (companyId === 'co-1') throw new Error('transactions fetch failed: timeout')
      return { checked: 2, matched: 1, missed: 0 }
    })
    const { status, body } = await parseJsonResponse(await call())
    // Before: co-1 threw, co-2 and co-3 were never observed, and the run answered 500.
    expect(status).toBe(200)
    expect(body).toMatchObject({ ok: true, companies: 3, checked: 4, matched: 2, failed: 1 })
    expect(observeObligations).toHaveBeenCalledTimes(3)
    expect(logError).toHaveBeenCalledTimes(1)
    expect(logError).toHaveBeenCalledWith('arkiv derive failed for some companies', {
      observeFailed: 1,
      factsFailed: 0,
      manualFailed: 0,
      companies: ['co-1'],
    })
  })

  it('answers 500 when every company failed', async () => {
    enqueue({ data: [{ company_id: 'co-1', source_document_id: 'doc-1', derived_at: yesterday }] })
    ;(observeObligations as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('boom'))
    const { status, body } = await parseJsonResponse(await call())
    expect(status).toBe(500)
    expect(body).toMatchObject({ ok: false, companies: 1, failed: 1 })
  })

  it('answers 500 when the agreements cannot be read', async () => {
    enqueue({ error: { message: 'boom' } })
    const { status, body } = await parseJsonResponse(await call())
    expect(status).toBe(500)
    expect(body).toMatchObject({ ok: false })
  })

  it('leaves the manual agreements alone while the Bolaget rollout names nobody', async () => {
    enqueue({ data: [] })
    const { status, body } = await parseJsonResponse(await call())
    expect(status).toBe(200)
    expect(body).not.toHaveProperty('manual')
    expect(refreshManualAgreements).not.toHaveBeenCalled()
  })

  it('refreshes the manual agreements of rollout companies and observes them unless the brain pass did', async () => {
    process.env.BOLAGET_COMPANY_IDS = 'co-1,co-2'
    // The brain's documents' agreements: co-1 only.
    enqueue({ data: [{ company_id: 'co-1', source_document_id: 'doc-fresh', derived_at: yesterday }] })
    // Active manual agreements: co-1, co-2 and a company outside the rollout.
    enqueue({ data: [{ company_id: 'co-1' }, { company_id: 'co-2' }, { company_id: 'co-2' }, { company_id: 'co-outside' }] })
    ;(observeObligations as ReturnType<typeof vi.fn>).mockResolvedValue({ checked: 2, matched: 1, missed: 0 })
    ;(refreshManualAgreements as ReturnType<typeof vi.fn>).mockImplementation(async (_s: unknown, companyId: string) => ({
      agreementIds: [`${companyId}-a`],
      refreshed: 1,
    }))
    const { status, body } = await parseJsonResponse(await call())
    expect(status).toBe(200)
    expect((body as { manual: unknown }).manual).toEqual({ companies: 2, refreshed: 2, checked: 2, matched: 1, missed: 0, failed: 0, skipped: 0 })
    expect(refreshManualAgreements).toHaveBeenCalledTimes(2)
    // co-1 was observed whole by the brain pass; co-2 only for its manual agreements.
    expect(observeObligations).toHaveBeenCalledTimes(2)
    expect(observeObligations).toHaveBeenCalledWith(mockSupabase, 'co-2', expect.any(String), { agreementIds: ['co-2-a'] })
  })

  it('refreshes every company\'s manual agreements, not only the first 50', async () => {
    process.env.BOLAGET_COMPANY_IDS = '*'
    enqueue({ data: [] })
    const many = Array.from({ length: 60 }, (_, i) => ({ company_id: `co-${String(i).padStart(2, '0')}` }))
    enqueue({ data: many })
    ;(observeObligations as ReturnType<typeof vi.fn>).mockResolvedValue({ checked: 0, matched: 0, missed: 0 })
    ;(refreshManualAgreements as ReturnType<typeof vi.fn>).mockResolvedValue({ agreementIds: [], refreshed: 1 })
    const { status, body } = await parseJsonResponse(await call())
    expect(status).toBe(200)
    expect((body as { manual: { companies: number; refreshed: number; skipped: number } }).manual).toMatchObject({ companies: 60, refreshed: 60, skipped: 0 })
    const reached = new Set((refreshManualAgreements as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[1]))
    expect(reached.size).toBe(60)
    expect(reached.has('co-59')).toBe(true)
  })

  it('counts the companies a run had no time for, and starts the next day elsewhere in the list', async () => {
    process.env.BOLAGET_COMPANY_IDS = '*'
    const firsts: string[] = []
    for (const day of ['2026-11-30T12:00:00Z', '2026-12-01T12:00:00Z']) {
      reset()
      vi.clearAllMocks()
      vi.useFakeTimers()
      vi.setSystemTime(new Date(day))
      enqueue({ data: [] })
      enqueue({ data: [{ company_id: 'co-a' }, { company_id: 'co-b' }, { company_id: 'co-c' }] })
      ;(observeObligations as ReturnType<typeof vi.fn>).mockResolvedValue({ checked: 0, matched: 0, missed: 0 })
      // The first company takes the whole budget.
      ;(refreshManualAgreements as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        vi.setSystemTime(Date.now() + 250_000)
        return { agreementIds: [], refreshed: 1 }
      })
      try {
        const { body } = await parseJsonResponse(await call())
        expect((body as { manual: unknown }).manual).toMatchObject({ companies: 3, refreshed: 1, skipped: 2 })
        firsts.push((refreshManualAgreements as ReturnType<typeof vi.fn>).mock.calls[0]![1] as string)
      } finally {
        vi.useRealTimers()
      }
    }
    expect(firsts[0]).not.toBe(firsts[1])
  })

  it('keeps the brain result when the manual agreements cannot be read', async () => {
    process.env.BOLAGET_COMPANY_IDS = '*'
    enqueue({ data: [{ company_id: 'co-1', source_document_id: 'doc-old', derived_at: weekAgo }] })
    enqueue({ error: { message: 'column agreements.origin does not exist' } })
    ;(observeObligations as ReturnType<typeof vi.fn>).mockResolvedValue({ checked: 1, matched: 0, missed: 0 })
    ;(enqueueDocumentJob as ReturnType<typeof vi.fn>).mockResolvedValue(true)
    const { status, body } = await parseJsonResponse(await call())
    expect(status).toBe(200)
    expect(body).toMatchObject({ ok: true, companies: 1, rederived: 1, manual: { companies: 0, refreshed: 0 } })
  })
})
