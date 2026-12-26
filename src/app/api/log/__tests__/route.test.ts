import { describe, it, expect, vi, beforeEach } from 'vitest'

const { rateLimitMock, warn, error } = vi.hoisted(() => ({ rateLimitMock: vi.fn(), warn: vi.fn(), error: vi.fn() }))
vi.mock('@/lib/auth/rate-limit-http', () => ({
  checkRateLimit: (...args: unknown[]) => rateLimitMock(...args),
}))

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ warn, error, info: vi.fn(), debug: vi.fn() }),
}))

import { POST } from '../route'

const post = (body: string, path = '/api/log', headers: Record<string, string> = {}) =>
  POST(new Request(`http://localhost${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.7', ...headers }, body }))

/** A chunked request: no Content-Length, the body arrives as a stream. */
const postStream = (chunks: Uint8Array[], path = '/api/log') => {
  let pulled = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled < chunks.length) controller.enqueue(chunks[pulled++])
      else controller.close()
    },
  })
  const init = { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.7' }, body: stream, duplex: 'half' }
  return { response: POST(new Request(`http://localhost${path}`, init as RequestInit)), pulled: () => pulled }
}

const i18nReport = JSON.stringify({ kind: 'i18n_missing_message', message: 'missing message ns.key', extra: { key: 'ns.key', path: '/' } })

describe('POST /api/log', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    rateLimitMock.mockResolvedValue({ ok: true })
  })

  it('logs a missing message from the browser as a warning of its own, without a session', async () => {
    const response = await post(JSON.stringify({ kind: 'i18n_missing_message', message: 'missing message ns.key', extra: { key: 'ns.key', path: '/payslip/:param' } }))
    expect(response.status).toBe(200)
    expect(rateLimitMock).toHaveBeenCalledWith(expect.objectContaining({ prefix: 'client-log-i18n' }))
    expect(warn).toHaveBeenCalledWith('client missing message', { clientMessage: 'missing message ns.key', extra: { key: 'ns.key', path: '/payslip/:param' } })
    expect(error).not.toHaveBeenCalled()
  })

  it('keeps every other report on the onboarding line', async () => {
    const response = await post(JSON.stringify({ message: 'step failed' }))
    expect(response.status).toBe(200)
    expect(rateLimitMock).toHaveBeenCalledWith(expect.objectContaining({ prefix: 'client-log' }))
    expect(warn).toHaveBeenCalledWith('client onboarding error', { clientMessage: 'step failed', extra: undefined })
  })

  it('answers 400 to a body that is not JSON and logs nothing', async () => {
    const response = await post('{not json')
    expect(response.status).toBe(400)
    expect(warn).not.toHaveBeenCalled()
  })

  it('answers 400 to an unexpected failure and leaves a warning naming it', async () => {
    rateLimitMock.mockRejectedValueOnce(new Error('rate limiter down'))
    const response = await post(JSON.stringify({ message: 'step failed' }))
    expect(response.status).toBe(400)
    expect(warn).toHaveBeenCalledWith('client log request rejected', { name: 'Error', message: 'rate limiter down' })
    expect(error).not.toHaveBeenCalled()
  })

  it('admits ordinary reports after a burst of translation reports has used up its own allowance', async () => {
    // A stateful sliding-window stand-in: every prefix is its own bucket.
    const used = new Map<string, number>()
    rateLimitMock.mockImplementation(async ({ prefix, maxRequests }: { prefix: string; maxRequests: number }) => {
      const n = (used.get(prefix) ?? 0) + 1
      used.set(prefix, n)
      return n > maxRequests ? { ok: false, response: new Response(null, { status: 429 }) } : { ok: true }
    })
    for (let i = 0; i < 30; i++) expect((await post(i18nReport, '/api/log?kind=i18n')).status).toBe(200)
    expect((await post(i18nReport, '/api/log?kind=i18n')).status).toBe(429)

    const response = await post(JSON.stringify({ message: 'upload failed' }))
    expect(response.status).toBe(200)
    expect(warn).toHaveBeenLastCalledWith('client onboarding error', { clientMessage: 'upload failed', extra: undefined })
    expect(used.get('client-log-admission')).toBe(1)
    expect(used.get('client-log')).toBe(1)
  })

  it('chooses the diagnostic quota from the body kind and rejects an ordinary report sent as i18n', async () => {
    const response = await post(JSON.stringify({ message: 'step failed' }), '/api/log?kind=i18n')
    expect(response.status).toBe(400)
    expect(rateLimitMock).toHaveBeenCalledTimes(1)
    expect(rateLimitMock).toHaveBeenCalledWith(expect.objectContaining({ prefix: 'client-log-admission-i18n' }))
    expect(rateLimitMock).not.toHaveBeenCalledWith(expect.objectContaining({ prefix: 'client-log-i18n' }))
    expect(warn).not.toHaveBeenCalled()

    expect((await post(i18nReport, '/api/log?kind=i18n')).status).toBe(200)
    expect(rateLimitMock).toHaveBeenLastCalledWith(expect.objectContaining({ prefix: 'client-log-i18n' }))
  })

  it('rejects a declared oversize Content-Length with 413 before reading', async () => {
    const response = await post('{}', '/api/log', { 'content-length': String(64 * 1024 + 1) })
    expect(response.status).toBe(413)
    expect(warn).toHaveBeenCalledWith('client log payload too large', expect.anything())
  })

  it('enforces the body limit while reading when Content-Length is missing or not a number', async () => {
    const chunk = new Uint8Array(16 * 1024).fill(0x20)
    const chunked = postStream(Array.from({ length: 64 }, () => chunk))
    expect((await chunked.response).status).toBe(413)
    // Reading stopped at the cap instead of buffering the whole 1 MiB body.
    expect(chunked.pulled()).toBeLessThan(64)

    const big = `{"message":"${'x'.repeat(64 * 1024)}"}`
    expect((await post(big, '/api/log', { 'content-length': 'abc' })).status).toBe(413)
    expect(warn).not.toHaveBeenCalledWith('client onboarding error', expect.anything())
  })

  it('accepts a chunked body within the limit', async () => {
    const encoder = new TextEncoder()
    const half = Math.floor(i18nReport.length / 2)
    const chunked = postStream([encoder.encode(i18nReport.slice(0, half)), encoder.encode(i18nReport.slice(half))], '/api/log?kind=i18n')
    expect((await chunked.response).status).toBe(200)
    expect(warn).toHaveBeenCalledWith('client missing message', { clientMessage: 'missing message ns.key', extra: { key: 'ns.key', path: '/' } })
  })

  it('answers the rate limit and logs nothing', async () => {
    rateLimitMock.mockResolvedValue({ ok: false, response: new Response(null, { status: 429 }) })
    const response = await post(JSON.stringify({ kind: 'i18n_missing_message', message: 'x' }))
    expect(response.status).toBe(429)
    expect(warn).not.toHaveBeenCalled()
  })
})
