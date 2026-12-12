import { describe, it, expect, vi, beforeEach } from 'vitest'

const { rateLimitMock, warn, error } = vi.hoisted(() => ({ rateLimitMock: vi.fn(), warn: vi.fn(), error: vi.fn() }))
vi.mock('@/lib/auth/rate-limit-http', () => ({
  checkRateLimit: (...args: unknown[]) => rateLimitMock(...args),
}))

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ warn, error, info: vi.fn(), debug: vi.fn() }),
}))

import { POST } from '../route'

const post = (body: string) =>
  POST(new Request('http://localhost/api/log', { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.7' }, body }))

describe('POST /api/log', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    rateLimitMock.mockResolvedValue({ ok: true })
  })

  it('logs a missing message from the browser as a warning of its own, without a session', async () => {
    const response = await post(JSON.stringify({ kind: 'i18n_missing_message', message: 'missing message ns.key', extra: { key: 'ns.key', path: '/payslip/:param' } }))
    expect(response.status).toBe(200)
    expect(warn).toHaveBeenCalledWith('client missing message', { clientMessage: 'missing message ns.key', extra: { key: 'ns.key', path: '/payslip/:param' } })
    expect(error).not.toHaveBeenCalled()
  })

  it('keeps every other report on the onboarding line', async () => {
    const response = await post(JSON.stringify({ message: 'step failed' }))
    expect(response.status).toBe(200)
    expect(warn).toHaveBeenCalledWith('client onboarding error', { clientMessage: 'step failed', extra: undefined })
  })

  it('answers 400 to a body that is not JSON and logs nothing', async () => {
    const response = await post('{not json')
    expect(response.status).toBe(400)
    expect(warn).not.toHaveBeenCalled()
  })

  it('answers the rate limit and logs nothing', async () => {
    rateLimitMock.mockResolvedValue({ ok: false, response: new Response(null, { status: 429 }) })
    const response = await post(JSON.stringify({ kind: 'i18n_missing_message', message: 'x' }))
    expect(response.status).toBe(429)
    expect(warn).not.toHaveBeenCalled()
  })
})
