/**
 * The providers read behind Inställningar > Kopplingar, through the real
 * service and the real Connect round trip, with Connect answering the way a
 * deployed service does. The route envelopes (401, the read for a member who
 * may only read) are covered with the service mocked in ../../__tests__.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockRequest, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'
import { eventBus } from '@/lib/events'

const { supabase: mockSupabase, reset } = createQueuedMockSupabase()

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(mockSupabase),
}))

vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

vi.mock('@/lib/auth/api-keys', () => ({ createServiceClientNoCookies: () => ({}) }))

import { setSpendConnectDepsForTesting } from '@/lib/spend/service'
import { GET } from '../route'

const CONFIG = { baseUrl: 'https://connect.example.se', key: 'gnubok_ck_test_key_value_123456' }
const NO_PARAMS = { params: Promise.resolve({}) }

interface Envelope {
  data?: { providers?: unknown[] }
  error?: { code: string }
}

/** Connect answering the providers call, and only that call. */
function connectAnswers(answer: () => Response) {
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
    expect(new URL(url).pathname).toBe('/api/connect/spend/providers')
    expect((init.headers as Record<string, string>)['X-Connector-Company']).toBe('company-1')
    return answer()
  })
  setSpendConnectDepsForTesting({ config: CONFIG, fetch: fetchImpl as unknown as typeof fetch })
  return fetchImpl
}

async function listProviders() {
  return parseJsonResponse<Envelope>(await GET(createMockRequest('/api/spend/providers'), NO_PARAMS))
}

describe('GET /api/spend/providers against Connect', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
    reset()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: { id: 'user-1', email: 'test@test.se' } } })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('answers an empty list, and logs no error, while Connect has no spend family', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    // A Connect deployed without the family serves its own not-found page on the path.
    const fetchImpl = connectAnswers(
      () =>
        new Response('<!DOCTYPE html><html><head><title>404: This page could not be found.</title></head><body></body></html>', {
          status: 404,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
    )
    const { status, body } = await listProviders()
    expect(status).toBe(200)
    expect(body).toEqual({ data: { providers: [] } })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(errors).not.toHaveBeenCalled()
  })

  it('still answers 502, and logs it, when Connect fails', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    connectAnswers(() => new Response('<html><body>502 Bad Gateway</body></html>', { status: 502 }))
    const { status, body } = await listProviders()
    expect(status).toBe(502)
    expect(body.error?.code).toBe('SPEND_CONNECT_FAILED')
    expect(errors).toHaveBeenCalled()
  })
})
