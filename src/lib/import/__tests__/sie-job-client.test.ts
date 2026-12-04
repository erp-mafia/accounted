import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase/client', () => ({ createClient: vi.fn() }))

import { SIEJobFailedError, waitForSIEJob } from '../sie-job-client'

const jobResponse = (job: Record<string, unknown>) =>
  new Response(JSON.stringify({ data: job }), { status: 200, headers: { 'Content-Type': 'application/json' } })

describe('waitForSIEJob', () => {
  const fetchMock = vi.fn()
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => vi.unstubAllGlobals())

  it('throws a typed failure carrying the job reason, its errors and the import reference', async () => {
    fetchMock.mockResolvedValueOnce(jobResponse({
      id: 'imp-1', job_state: 'failed', chunks_done: 3, chunks_total: 9,
      error_message: 'SIE-verifikation LESSLIE2 (2025-01-02) ligger utanför räkenskapsåret.',
      job_result: { errors: ['Verifikation A 12 balanserar inte (differens: 1.00 kr)'] },
    }))
    const error = await waitForSIEJob('imp-1').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SIEJobFailedError)
    expect((error as SIEJobFailedError).message).toBe(
      'SIE-verifikation LESSLIE2 (2025-01-02) ligger utanför räkenskapsåret.\n' +
      '• Verifikation A 12 balanserar inte (differens: 1.00 kr)\n' +
      'Referens: import imp-1',
    )
    expect((error as SIEJobFailedError).job.chunks_done).toBe(3)
  })

  it('points a paused job at the import history', async () => {
    fetchMock.mockResolvedValueOnce(jobResponse({ id: 'imp-2', job_state: 'paused', error_message: null, job_result: null }))
    const error = await waitForSIEJob('imp-2').catch((e: unknown) => e)
    expect((error as SIEJobFailedError).failure.message).toBe('Importen behöver granskas. Fortsätt eller ångra under Importhistorik.')
  })

  it('returns the result of a completed job', async () => {
    fetchMock.mockResolvedValueOnce(jobResponse({ id: 'imp-3', job_state: 'completed', job_result: { success: true, errors: [] } }))
    await expect(waitForSIEJob('imp-3')).resolves.toMatchObject({ success: true })
  })
})

// A status read that fails is no outcome: the import runs on the server
// whatever the tab reads. One dropped read ended the wait with an error while
// the year finished, so the later years, the register import and the underlag
// import never started. The other status polls ask again (failureEndsPolling).
describe('waitForSIEJob: a status read that fails', () => {
  const fetchMock = vi.fn()
  beforeEach(() => {
    vi.clearAllMocks()
    // Answers a case left unread must not reach the next case.
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  /** The wait's outcome, held so that a rejection is never left unhandled while the clock moves. */
  const settle = (wait: Promise<unknown>) => wait.then((result) => ({ result }), (failure: unknown) => ({ failure }))
  const answer = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  const completed = () => jobResponse({ id: 'imp-4', job_state: 'completed', job_result: { success: true, journalEntriesCreated: 12, errors: [] } })

  it('asks again after a dropped connection and ends with the year the server finished', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce(completed())
    const outcome = settle(waitForSIEJob('imp-4'))
    await vi.advanceTimersByTimeAsync(2000)
    expect(await outcome).toEqual({ result: expect.objectContaining({ success: true, journalEntriesCreated: 12 }) })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('asks again after a 5xx answer and after an answer that is not JSON', async () => {
    fetchMock
      .mockResolvedValueOnce(answer(503, { error: { code: 'TRANSIENT_ERROR', message: 'Tillfälligt fel.' } }))
      .mockResolvedValueOnce(new Response('<html>Bad Gateway</html>', { status: 502 }))
      .mockResolvedValueOnce(completed())
    const progress = vi.fn()
    const outcome = settle(waitForSIEJob('imp-4', progress))
    await vi.advanceTimersByTimeAsync(4000)
    expect(await outcome).toEqual({ result: expect.objectContaining({ success: true }) })
    expect(fetchMock).toHaveBeenCalledTimes(3)
    // A failed read reports no progress; the read after it does.
    expect(progress).toHaveBeenCalledTimes(1)
  })

  it.each([
    [401, 'UNAUTHORIZED'],
    [404, 'NOT_FOUND'],
  ])('stops at a %i, which answers the same again, without another read', async (status, code) => {
    fetchMock.mockResolvedValueOnce(answer(status, { error: { code, message: 'x' } }))
    const outcome = settle(waitForSIEJob('imp-4'))
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await outcome).toEqual({ failure: expect.objectContaining({ status }) })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('stops when the step leaves the screen while its reads fail', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    const controller = new AbortController()
    const outcome = settle(waitForSIEJob('imp-4', undefined, controller.signal))
    await vi.advanceTimersByTimeAsync(3000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const left = new DOMException('The step left the screen', 'AbortError')
    controller.abort(left)
    expect(await outcome).toEqual({ failure: left })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
