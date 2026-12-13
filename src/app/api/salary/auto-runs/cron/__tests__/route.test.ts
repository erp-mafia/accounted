import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createCronRequest } from '@/tests/helpers'

const db = vi.hoisted(() => ({ client: {} as unknown }))
vi.mock('@/lib/supabase/service-client', () => ({ createServiceRoleClient: () => db.client }))

const autoRun = vi.hoisted(() => ({
  readAutoRunSettings: vi.fn(),
  autoRunForCompany: vi.fn(),
  logAutoRun: vi.fn(),
}))
vi.mock('@/lib/salary/auto-run', () => autoRun)

import { GET } from '../route'

const PATH = '/api/salary/auto-runs/cron'
const SETTING = (companyId: string) => ({ company_id: companyId, salary_pay_day: 25, salary_auto_run_days_before: 5, salary_auto_run_by: 'u1' })

describe('GET /api/salary/auto-runs/cron', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv('CRON_SECRET', 'cron-secret')
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://localhost:54321')
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-role')
    autoRun.readAutoRunSettings.mockResolvedValue([SETTING('c1'), SETTING('c2'), SETTING('c3')])
  })

  it('returns 401 without the cron secret and reads nothing', async () => {
    const response = await GET(createCronRequest(PATH, 'Bearer wrong'))
    expect(response.status).toBe(401)
    expect(autoRun.readAutoRunSettings).not.toHaveBeenCalled()
  })

  it('walks every company that turned it on, and one that fails does not stop the rest', async () => {
    autoRun.autoRunForCompany
      .mockResolvedValueOnce({ outcome: 'created', salaryRunId: 'run-1' })
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce({ outcome: 'not_due' })
    const response = await GET(createCronRequest(PATH, 'Bearer cron-secret'))
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toMatchObject({ success: true, companies: 3, created: 1 })
    expect(autoRun.autoRunForCompany).toHaveBeenCalledTimes(3)
    expect(autoRun.logAutoRun).toHaveBeenCalledTimes(2)
  })
})
