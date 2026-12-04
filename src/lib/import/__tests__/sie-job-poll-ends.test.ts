import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

/**
 * The SIE progress poll against its own route. The browser's fetch is answered
 * by GET /api/import/sie/[id] itself, through withRouteContext and the real
 * requireAuth; only the session's Supabase client and the active company are
 * stand-ins. What fetchSIEJob throws decides whether SIEJobProgress and
 * waitForSIEJob ask again (failureEndsPolling).
 */

const { supabase, enqueue, reset } = createQueuedMockSupabase()

vi.mock('@/lib/supabase/client', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => supabase) }))
vi.mock('next/headers', () => ({ headers: vi.fn(async () => ({ get: () => null })) }))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

import { GET } from '@/app/api/import/sie/[id]/route'
import { fetchSIEJob, waitForSIEJob } from '../sie-job-client'
import { failureEndsPolling } from '@/lib/http/failed-request'

const IMPORT_ID = '11111111-1111-4111-8111-111111111111'
const USER = { id: 'user-1', aud: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z' }

/** One progress read, answered by the route: the job, or what fetchSIEJob threw. */
async function poll(): Promise<{ job: unknown } | { failure: unknown }> {
  return fetchSIEJob(IMPORT_ID).then((job) => ({ job }), (failure: unknown) => ({ failure }))
}

describe('the SIE progress poll against GET /api/import/sie/[id]', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    supabase.auth.getUser.mockResolvedValue({ data: { user: USER }, error: null })
    vi.stubGlobal('fetch', (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://localhost')
      return GET(new Request(url, init), { params: Promise.resolve({ id: decodeURIComponent(url.pathname.split('/').at(-1)!) }) })
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('reads the job while it runs', async () => {
    enqueue({ data: { id: IMPORT_ID, company_id: 'company-1', job_state: 'running', chunks_done: 2, chunks_total: 9 } })
    expect(await poll()).toEqual({ job: expect.objectContaining({ job_state: 'running', chunks_done: 2 }) })
  })

  it('ends when the tab is signed out: the route answers 401 until the user signs in again', async () => {
    supabase.auth.getUser.mockResolvedValue({ data: { user: null }, error: null })
    const answer = await poll()
    expect(answer).toEqual({ failure: expect.objectContaining({ status: 401 }) })
    expect(failureEndsPolling((answer as { failure: unknown }).failure)).toBe(true)
  })

  it('ends when the active company has no such import: the route answers 404', async () => {
    enqueue({ data: null })
    const answer = await poll()
    expect(answer).toEqual({ failure: expect.objectContaining({ status: 404 }) })
    expect(failureEndsPolling((answer as { failure: unknown }).failure)).toBe(true)
  })

  it('asks again when the read fails: a failed read is no missing import', async () => {
    enqueue({ error: { code: '57014', message: 'canceling statement due to statement timeout' } })
    const answer = await poll()
    const failure = (answer as { failure: { status: number } }).failure
    expect(failure.status).toBeGreaterThanOrEqual(500)
    expect(failureEndsPolling(failure)).toBe(false)
  })

  // The wait the migration's SIE step and the books act run each year through
  // before they start the next one (waitForSIEJob). It ended at the first
  // failed read, while the year finished on the server.
  describe('waitForSIEJob', () => {
    afterEach(() => vi.useRealTimers())

    it('waits through a failed read to the year the server finished', async () => {
      vi.useFakeTimers()
      enqueue({ error: { code: '57014', message: 'canceling statement due to statement timeout' } })
      enqueue({ data: { id: IMPORT_ID, company_id: 'company-1', job_state: 'completed', job_result: { success: true, journalEntriesCreated: 12, errors: [] } } })
      const outcome = waitForSIEJob(IMPORT_ID).then((result) => ({ result }), (failure: unknown) => ({ failure }))
      await vi.advanceTimersByTimeAsync(5000)
      expect(await outcome).toEqual({ result: expect.objectContaining({ success: true, journalEntriesCreated: 12 }) })
    })

    it('ends when the tab is signed out', async () => {
      supabase.auth.getUser.mockResolvedValue({ data: { user: null }, error: null })
      const outcome = await waitForSIEJob(IMPORT_ID).then((result) => ({ result }), (failure: unknown) => ({ failure }))
      expect(outcome).toEqual({ failure: expect.objectContaining({ status: 401 }) })
    })
  })
})
