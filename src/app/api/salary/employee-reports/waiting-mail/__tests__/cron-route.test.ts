import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createCronRequest, parseJsonResponse } from '@/tests/helpers'

/** The morning mail about employee reports that wait: the cron secret guards it, and it runs on the service role. */
const runMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/operations/employee-reports-waiting-mail', () => ({
  runEmployeeReportsWaitingMail: (...args: unknown[]) => runMock(...args),
}))
vi.mock('@/lib/supabase/service-client', () => ({ createServiceRoleClient: () => ({ tag: 'cron-service' }) }))

import { GET } from '../cron/route'

const PATH = '/api/salary/employee-reports/waiting-mail/cron'

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('CRON_SECRET', 'secret')
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://db.example.se')
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-key')
})
afterEach(() => {
  vi.unstubAllEnvs()
})

describe('GET /api/salary/employee-reports/waiting-mail/cron', () => {
  it('refuses a missing or wrong secret', async () => {
    expect((await GET(createCronRequest(PATH))).status).toBe(401)
    expect((await GET(createCronRequest(PATH, 'Bearer wrong'))).status).toBe(401)
    expect(runMock).not.toHaveBeenCalled()
  })

  it('runs on the service role and answers the summary', async () => {
    const summary = { companies: 2, mails_sent: 3, mails_failed: 0, failed_companies: 0 }
    runMock.mockResolvedValue(summary)
    const { status, body } = await parseJsonResponse(await GET(createCronRequest(PATH, 'Bearer secret')))
    expect(status).toBe(200)
    expect(body).toEqual(summary)
    expect(runMock).toHaveBeenCalledWith({ tag: 'cron-service' }, expect.anything())
  })
})
