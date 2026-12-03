import { describe, expect, it, vi } from 'vitest'

/**
 * Which failed requests are worth asking again. The refusals are the ones the
 * code answers with: requireAuth for a request without a session (every
 * cookie-session route and the extension dispatcher), and the error registry
 * for a missing record, a transient failure and a rate limit.
 */

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('next/headers', () => ({ headers: vi.fn(async () => ({ get: () => null })) }))

import { failureEndsPolling, sessionRefused } from '../failed-request'
import { requireAuth } from '@/lib/auth/require-auth'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { createClient } from '@/lib/supabase/server'

const log = { warn: vi.fn(), error: vi.fn() }

/** requireAuth's answer when the browser brings no session. */
async function signedOutAnswer(): Promise<Response> {
  vi.mocked(createClient).mockResolvedValue({
    auth: {
      getClaims: vi.fn().mockResolvedValue({ data: null, error: null }),
      getUser: vi.fn().mockResolvedValue({ data: { user: null }, error: null }),
    },
  } as never)
  const auth = await requireAuth()
  if (!auth.error) throw new Error('requireAuth let a signed-out request through')
  return auth.error
}

const registryAnswer = (code: string) => errorResponseFromCode(code, log, { requestId: 'req-1' })
const withStatus = (status: number) => Object.assign(new Error('read failed'), { status })

describe('sessionRefused', () => {
  it('is a request without a session', async () => {
    expect(sessionRefused(await signedOutAnswer())).toBe(true)
    expect(sessionRefused(withStatus(401))).toBe(true)
  })

  it('is PostgREST refusing the anonymous role a signed-out tab reads as', () => {
    expect(sessionRefused({ code: '42501', status: 401, message: 'permission denied for function user_company_ids' })).toBe(true)
  })

  it('is nothing else', () => {
    for (const failure of [withStatus(403), withStatus(404), withStatus(500), new TypeError('fetch failed'), null, undefined, 'Unauthorized']) {
      expect(sessionRefused(failure)).toBe(false)
    }
  })
})

describe('failureEndsPolling', () => {
  it('ends at a refused session: it answers the same until the user signs in again', async () => {
    expect(failureEndsPolling(await signedOutAnswer())).toBe(true)
  })

  it('ends at a record the route does not know: asking again does not make it appear', () => {
    expect(failureEndsPolling(registryAnswer('NOT_FOUND'))).toBe(true)
    expect(failureEndsPolling(withStatus(404))).toBe(true)
  })

  it('asks again after a transient failure, a rate limit or a server error', () => {
    expect(failureEndsPolling(registryAnswer('TRANSIENT_ERROR'))).toBe(false)
    expect(failureEndsPolling(registryAnswer('RATE_LIMITED'))).toBe(false)
    expect(failureEndsPolling(withStatus(500))).toBe(false)
    expect(failureEndsPolling(withStatus(502))).toBe(false)
  })

  it('asks again after a dropped connection', () => {
    expect(failureEndsPolling(new TypeError('fetch failed'))).toBe(false)
    expect(failureEndsPolling(new SyntaxError('Unexpected token < in JSON'))).toBe(false)
  })
})
