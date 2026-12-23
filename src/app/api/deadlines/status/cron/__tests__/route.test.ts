import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createCronRequest, createQueuedMockSupabase } from '@/tests/helpers'

const db = vi.hoisted(() => ({ client: null as unknown }))
vi.mock('@/lib/supabase/service-client', () => ({ createServiceRoleClient: () => db.client }))
vi.mock('@/lib/bolaget/capital/deadlines', () => ({ raiseLedgerKu31Deadlines: vi.fn() }))
// The run's own row, which the watch over the scheduled jobs reads.
vi.mock('@/lib/cron/run-ledger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cron/run-ledger')>()),
  startCronRun: vi.fn(async (start: unknown) => ({ id: 'run', start })),
  finishCronRun: vi.fn(),
}))

import { raiseLedgerKu31Deadlines } from '@/lib/bolaget/capital/deadlines'
import { finishCronRun } from '@/lib/cron/run-ledger'

import { GET } from '../route'

const PATH = '/api/deadlines/status/cron'
const KU31 = { year: 2026, raised: 2, reopened: 1, moved: 1, failed: 0, reasons: [], companies: [] }

/** How the run was closed in the ledger. */
const outcome = () => vi.mocked(finishCronRun).mock.calls[0]?.[1]

describe('GET /api/deadlines/status/cron', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv('CRON_SECRET', 'cron-secret')
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://localhost:54321')
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-role')
    vi.mocked(raiseLedgerKu31Deadlines).mockResolvedValue(KU31)
  })

  it('returns 401 without the cron secret', async () => {
    const response = await GET(createCronRequest(PATH, 'Bearer wrong'))
    expect(response.status).toBe(401)
  })

  it('answers the counts when both updates succeed', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [{ id: 'd1' }] })
    enqueue({ data: [{ id: 'd2' }, { id: 'd3' }] })
    db.client = supabase

    const response = await GET(createCronRequest(PATH, 'Bearer cron-secret'))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ success: true, updated: 3, newlyOverdue: 1, newlyActionNeeded: 2, ku31_reminders: KU31 })
    expect(outcome()).toMatchObject({ status: 'ok' })
  })

  it('fails the run, with the reason, when the KU31 reminder step fails: the statuses are updated first', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [{ id: 'd1' }] })
    enqueue({ data: [] })
    db.client = supabase
    vi.mocked(raiseLedgerKu31Deadlines).mockImplementationOnce(async () => {
      expect(supabase.from).toHaveBeenCalledTimes(2)
      throw new Error('company_settings read failed: statement timeout')
    })

    const response = await GET(createCronRequest(PATH, 'Bearer cron-secret'))
    expect(response.status).toBeGreaterThanOrEqual(500)
    expect(outcome()).toMatchObject({ status: 'failed', error: 'Error: KU31 reminders: company_settings read failed: statement timeout' })
  })

  it('fails the run when the KU31 reminder step left something out, and says what it did get done', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [] })
    enqueue({ data: [] })
    db.client = supabase
    vi.mocked(raiseLedgerKu31Deadlines).mockResolvedValueOnce({ ...KU31, failed: 3, reasons: ['companies_with_equity_payouts_among: statement timeout', 'reminder not raised: insert failed'], companies: ['c1', 'c2'] })

    const response = await GET(createCronRequest(PATH, 'Bearer cron-secret'))
    expect(response.status).toBeGreaterThanOrEqual(500)
    expect(outcome()).toMatchObject({
      status: 'failed',
      error: 'Error: KU31 reminders: 3 failed, 2 raised, 1 reopened, 1 moved (companies_with_equity_payouts_among: statement timeout; reminder not raised: insert failed), companies c1, c2',
    })
  })

  it('fails the run when an update failed, and still raises the KU31 reminders: a run that moved nothing must not look like a quiet day', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ error: { message: 'canceling statement due to statement timeout' } })
    enqueue({ data: [] })
    db.client = supabase

    const response = await GET(createCronRequest(PATH, 'Bearer cron-secret'))
    expect(response.status).toBeGreaterThanOrEqual(500)
    expect(raiseLedgerKu31Deadlines).toHaveBeenCalledTimes(1)
    expect(outcome()).toMatchObject({ status: 'failed', error: expect.stringContaining('statement timeout') })
  })
})
