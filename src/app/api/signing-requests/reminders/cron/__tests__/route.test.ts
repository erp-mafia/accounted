import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createCronRequest, parseJsonResponse } from '@/tests/helpers'

vi.mock('@/lib/auth/cron', () => ({ verifyCronSecret: vi.fn(() => null) }))
const reminders = vi.hoisted(() => ({ sendDueSigningReminders: vi.fn() }))
vi.mock('@/lib/signing/auto-reminders', () => reminders)

import { GET } from '../route'
import { verifyCronSecret } from '@/lib/auth/cron'

const URL = '/api/signing-requests/reminders/cron'

describe('GET /api/signing-requests/reminders/cron', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://example.supabase.co')
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-role-key')
    reminders.sendDueSigningReminders.mockResolvedValue({ requests: 3, reminded: 2, notMailed: 1, failed: 0 })
  })

  it('rejects a caller without the cron secret, sending nothing', async () => {
    vi.mocked(verifyCronSecret).mockReturnValueOnce(new Response('no', { status: 401 }) as never)
    const res = await GET(createCronRequest(URL))
    expect(res.status).toBe(401)
    expect(reminders.sendDueSigningReminders).not.toHaveBeenCalled()
  })

  it('sends the due reminders as the service role and answers the counts only', async () => {
    const { status, body } = await parseJsonResponse<Record<string, unknown>>(await GET(createCronRequest(URL)))
    expect(status).toBe(200)
    expect(reminders.sendDueSigningReminders).toHaveBeenCalledTimes(1)
    expect(body).toEqual({ success: true, requests: 3, reminded: 2, notMailed: 1, failed: 0 })
  })
})
