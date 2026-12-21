import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createCronRequest, createQueuedMockSupabase } from '@/tests/helpers'

const db = vi.hoisted(() => ({ client: null as unknown }))
vi.mock('@/lib/supabase/service-client', () => ({ createServiceRoleClient: () => db.client }))
vi.mock('@/lib/bolaget/capital/deadlines', () => ({ raiseLedgerKu31Deadlines: vi.fn() }))

import { raiseLedgerKu31Deadlines } from '@/lib/bolaget/capital/deadlines'

import { GET } from '../route'

const PATH = '/api/deadlines/status/cron'

describe('GET /api/deadlines/status/cron', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv('CRON_SECRET', 'cron-secret')
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://localhost:54321')
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-role')
    vi.mocked(raiseLedgerKu31Deadlines).mockResolvedValue({ year: 2026, raised: 2, reopened: 1, moved: 1, failed: 0 })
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
    expect(await response.json()).toEqual({ success: true, updated: 3, newlyOverdue: 1, newlyActionNeeded: 2, ku31_reminders: { year: 2026, raised: 2, reopened: 1, moved: 1, failed: 0 } })
  })

  it('updates the statuses when the KU31 reminder step fails, and answers it as null', async () => {
    vi.mocked(raiseLedgerKu31Deadlines).mockRejectedValueOnce(new Error('companies_with_dividend_payouts failed: timeout'))
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [{ id: 'd1' }] })
    enqueue({ data: [] })
    db.client = supabase

    const response = await GET(createCronRequest(PATH, 'Bearer cron-secret'))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ success: true, updated: 1, newlyOverdue: 1, newlyActionNeeded: 0, ku31_reminders: null })
  })

  it('answers an error when an update failed: a run that moved nothing must not look like a quiet day', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ error: { message: 'canceling statement due to statement timeout' } })
    enqueue({ data: [] })
    db.client = supabase

    const response = await GET(createCronRequest(PATH, 'Bearer cron-secret'))
    expect(response.status).toBeGreaterThanOrEqual(500)
  })
})
