/**
 * The editors a person books in wait for the booking plan, so a plan that
 * never answers must not keep them shut: the wait ends on its own.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PLAN_WAIT_MS, readBookingPlan } from '../use-booking-plan'

const PLAN = { plan: { form: 'direct' }, preview_token: 'token' }
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

describe('readBookingPlan', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  /** A request that answers when the test says so. */
  function heldRequest() {
    let answer: (res: Response) => void = () => {}
    const fetched = vi.fn((_url: string, _init: RequestInit) => new Promise<Response>((resolve) => { answer = resolve }))
    vi.stubGlobal('fetch', fetched)
    return { fetched, answer: (res: Response) => answer(res) }
  }

  it('answers with the plan, once, and nothing more when the wait would have ended', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ data: PLAN })))
    const answered = vi.fn()
    readBookingPlan('/plan', answered)
    await vi.advanceTimersByTimeAsync(PLAN_WAIT_MS * 2)
    expect(answered.mock.calls).toEqual([[PLAN]])
  })

  it.each([
    ['a refusal', async () => json({ error: 'nej' }, 500)],
    ['no connection', async () => { throw new TypeError('Failed to fetch') }],
    ['an answer that is no JSON', async () => new Response('<html>', { status: 200 })],
  ])('answers with no plan on %s', async (_label, fetched) => {
    vi.stubGlobal('fetch', vi.fn(fetched))
    const answered = vi.fn()
    readBookingPlan('/plan', answered)
    await vi.advanceTimersByTimeAsync(0)
    expect(answered.mock.calls).toEqual([[null]])
  })

  it('a request that hangs holds nobody back after the wait, and its plan still counts when it comes', async () => {
    const request = heldRequest()
    const answered = vi.fn()
    readBookingPlan('/plan', answered)
    await vi.advanceTimersByTimeAsync(PLAN_WAIT_MS - 1)
    expect(answered).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(answered.mock.calls).toEqual([[null]])
    request.answer(json({ data: PLAN }))
    await vi.advanceTimersByTimeAsync(0)
    expect(answered.mock.calls).toEqual([[null], [PLAN]])
  })

  it('a read that was ended answers nothing', async () => {
    const request = heldRequest()
    const answered = vi.fn()
    const end = readBookingPlan('/plan', answered)
    end()
    expect(request.fetched.mock.calls[0][1].signal?.aborted).toBe(true)
    request.answer(json({ data: PLAN }))
    await vi.advanceTimersByTimeAsync(PLAN_WAIT_MS * 2)
    expect(answered).not.toHaveBeenCalled()
  })
})
