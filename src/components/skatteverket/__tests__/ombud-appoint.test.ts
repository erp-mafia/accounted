import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OMBUD_VERIFY_MAX_AUTO_RETRIES } from '@/lib/skatteverket/ombud-verify-retry'
import { OMBUD_LINK_TIMEOUT_MS, requestOmbudDeepLink, verifyOmbudGrantWithRetries } from '../ombud-appoint'

const fetchMock = vi.fn(async (..._a: unknown[]) => new Response())

function refused(seconds?: number): Response {
  return new Response(JSON.stringify({ error: 'Vänta en minut mellan verifieringar.', ...(seconds ? { retry_after_seconds: seconds } : {}) }), {
    status: 429,
    headers: seconds ? { 'Retry-After': String(seconds) } : {},
  })
}

function granted(): Response {
  return new Response(JSON.stringify({ data: { connection: { status: 'active', lasombud_status: 'granted', moms_ombud_status: 'granted' } } }), { status: 200 })
}

beforeEach(() => {
  vi.useFakeTimers()
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('verifyOmbudGrantWithRetries', () => {
  it('a check that is not paced answers at once, with no wait', async () => {
    fetchMock.mockResolvedValueOnce(granted())
    const onWaiting = vi.fn()
    const outcome = await verifyOmbudGrantWithRetries('sv', new AbortController().signal, onWaiting)
    expect(outcome?.result).toBe('granted')
    expect(onWaiting).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('a paced check says it waits, asks again only after the wait the server named, and reports the answer', async () => {
    fetchMock.mockResolvedValueOnce(refused(40)).mockResolvedValueOnce(granted())
    const onWaiting = vi.fn()
    const done = verifyOmbudGrantWithRetries('sv', new AbortController().signal, onWaiting)
    await vi.advanceTimersByTimeAsync(0)
    expect(onWaiting).toHaveBeenCalledWith(41)
    // Not a moment sooner than the server said.
    await vi.advanceTimersByTimeAsync(40_000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect((await done)?.result).toBe('granted')
  })

  it('is bounded: after the automatic retries the refusal goes back to the person', async () => {
    fetchMock.mockImplementation(async () => refused(5))
    const onWaiting = vi.fn()
    const done = verifyOmbudGrantWithRetries('sv', new AbortController().signal, onWaiting)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect((await done)?.result).toBe('rate_limited')
    expect(fetchMock).toHaveBeenCalledTimes(1 + OMBUD_VERIFY_MAX_AUTO_RETRIES)
    expect(onWaiting).toHaveBeenCalledTimes(OMBUD_VERIFY_MAX_AUTO_RETRIES)
  })

  it('waits the full minute when the refusal names no wait', async () => {
    fetchMock.mockResolvedValueOnce(refused()).mockResolvedValueOnce(granted())
    const done = verifyOmbudGrantWithRetries('sv', new AbortController().signal, vi.fn())
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect((await done)?.result).toBe('granted')
  })

  it('an abort during the wait ends it with nothing to report and no further request', async () => {
    fetchMock.mockResolvedValueOnce(refused(40))
    const run = new AbortController()
    const done = verifyOmbudGrantWithRetries('sv', run.signal, vi.fn())
    await vi.advanceTimersByTimeAsync(10_000)
    run.abort()
    expect(await done).toBeNull()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('requestOmbudDeepLink', () => {
  it('hands back the link and the day it stops working, without opening anything', async () => {
    const open = vi.fn()
    vi.stubGlobal('window', { open })
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ data: { djuplank: 'https://sso.skatteverket.se/ea/x', expires_on: '2027-01-03' } }), { status: 200 }),
    )
    const link = await requestOmbudDeepLink('sv')
    expect(link).toEqual({ ok: true, alreadyAppointed: false, url: 'https://sso.skatteverket.se/ea/x', expiresOn: '2027-01-03' })
    expect(fetchMock).toHaveBeenCalledWith('/api/extensions/ext/skatteverket/system-connection/deeplink', {
      method: 'POST',
      signal: expect.any(AbortSignal),
    })
    expect(open).not.toHaveBeenCalled()
  })

  it('a company that already appointed the app gets no link', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ data: { already_appointed: true, connection: {} } }), { status: 200 }))
    expect(await requestOmbudDeepLink('sv')).toEqual({ ok: true, alreadyAppointed: true })
  })

  it("passes the server's refusal on as the person's message", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Systemanslutningen är inte aktiverad i den här installationen.' }), { status: 503 }))
    const link = await requestOmbudDeepLink('sv')
    expect(link.ok).toBe(false)
    expect(!link.ok && link.error).toBeTruthy()
  })

  it('an answer with no link, or no answer at all, is a failure with no message of its own', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ data: {} }), { status: 200 }))
    expect(await requestOmbudDeepLink('sv')).toEqual({ ok: false, error: null })
    fetchMock.mockRejectedValueOnce(new TypeError('network'))
    expect(await requestOmbudDeepLink('sv')).toEqual({ ok: false, error: null })
  })

  it("a failure the server did not explain gets the caller's own sentence", async () => {
    fetchMock.mockResolvedValueOnce(new Response('upstream down', { status: 502 }))
    expect(await requestOmbudDeepLink('sv', 'Länken kunde inte skapas')).toEqual({ ok: false, error: 'Länken kunde inte skapas' })
    fetchMock.mockRejectedValueOnce(new TypeError('network'))
    expect(await requestOmbudDeepLink('sv', 'Länken kunde inte skapas')).toEqual({ ok: false, error: 'Länken kunde inte skapas' })
  })

  it("a request that stalls ends at the deadline as a failure with the caller's sentence", async () => {
    const deadline = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal)
    fetchMock.mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          const signal = (init as RequestInit).signal as AbortSignal
          signal.addEventListener('abort', () => reject(signal.reason))
        }),
    )
    const pending = requestOmbudDeepLink('sv', 'Länken kunde inte skapas')
    expect(timeout).toHaveBeenCalledWith(OMBUD_LINK_TIMEOUT_MS)
    deadline.abort(new DOMException('The operation timed out.', 'TimeoutError'))
    expect(await pending).toEqual({ ok: false, error: 'Länken kunde inte skapas' })
    timeout.mockRestore()
  })
})
