import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FortnoxClient } from '@/lib/providers/fortnox/client'
import { TokenBucketRateLimiter } from '@/lib/providers/rate-limiter'
import { withRetry } from '@/lib/providers/retry'
import { ExecutionBudgetExceeded, executionBudgetSignal, withExecutionDeadline, waitInExecutionBudget, queryInExecutionBudget } from '../execution-budget'

describe('execution deadlines reach the actual work', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubEnv('UPSTASH_REDIS_REST_URL', '')
    vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', '')
  })
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs() })

  it('does not invoke an operation after the deadline', async () => {
    const operation = vi.fn()
    await expect(withExecutionDeadline(Date.now(), 'test', operation)).rejects.toBeInstanceOf(ExecutionBudgetExceeded)
    expect(operation).not.toHaveBeenCalled()
  })

  it('rejects a retry delay that cannot fit without scheduling another attempt', async () => {
    const met = new Error('transient')
    const operation = vi.fn().mockRejectedValue(met)
    const cut = await withExecutionDeadline(Date.now() + 100, 'listing', () =>
      withRetry(operation, { initialDelayMs: 2000 }),
    ).catch((error: unknown) => error)
    expect(cut).toBeInstanceOf(ExecutionBudgetExceeded)
    // What the last attempt met: a service that was away is not work that was too slow.
    expect((cut as Error).cause).toBe(met)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(operation).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('says the same of an attempt cut in flight, and names nothing for a first one', async () => {
    const met = new Error('transient')
    const hangs = () => waitInExecutionBudget(60_000)
    const cutOf = async (operation: () => Promise<unknown>) => {
      const running = withExecutionDeadline(Date.now() + 90_000, 'download', () => withRetry(operation, { initialDelayMs: 1000 }))
        .catch((error: unknown) => error)
      await vi.runAllTimersAsync()
      return running
    }
    expect(((await cutOf(vi.fn().mockImplementationOnce(async () => { await hangs(); throw met }).mockImplementation(hangs))) as Error).cause).toBe(met)
    expect(((await cutOf(() => waitInExecutionBudget(120_000))) as Error).cause).toBeUndefined()
  })

  it('throws a server statement timeout as the database error it is, never as the budget running out', async () => {
    const thrown = await withExecutionDeadline(Date.now() + 10_000, 'candidates', () =>
      queryInExecutionBudget(Promise.resolve({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })),
    ).catch((error: unknown) => error)
    expect(thrown).not.toBeInstanceOf(ExecutionBudgetExceeded)
    expect(thrown).toMatchObject({ code: '57014', message: 'candidates: canceling statement due to statement timeout' })
  })

  it('reads it as the budget running out where the caller keeps that handling', async () => {
    await expect(withExecutionDeadline(Date.now() + 10_000, 'consent', () =>
      queryInExecutionBudget(Promise.resolve({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }),
        { statementTimeout: 'defer' }),
    )).rejects.toMatchObject({ name: 'ExecutionBudgetExceeded', stage: 'consent' })
  })

  it('leaves a statement timeout outside any budget as the query\'s own answer', async () => {
    const answer = { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }
    await expect(queryInExecutionBudget(Promise.resolve(answer))).resolves.toBe(answer)
  })

  it('aborts the Fortnox request and never retries the invocation deadline', async () => {
    let signal: AbortSignal | undefined
    const fetch = vi.fn((_url, init) => new Promise((_resolve, reject) => {
      signal = init.signal
      signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })
    }))
    vi.stubGlobal('fetch', fetch)
    const request = withExecutionDeadline(Date.now() + 100, 'listing', () => new FortnoxClient().get('test-token', '/invoices'))
    const assertion = expect(request).rejects.toBeInstanceOf(ExecutionBudgetExceeded)
    await vi.advanceTimersByTimeAsync(100)
    await assertion
    await vi.advanceTimersByTimeAsync(120_000)
    expect(signal?.aborted).toBe(true)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('does not let a cancelled local waiter consume a later token', async () => {
    const limiter = new TokenBucketRateLimiter({ maxRequests: 1, windowMs: 1000 })
    await limiter.acquire('connection')
    await expect(withExecutionDeadline(Date.now() + 100, 'limiter', () => limiter.acquire('connection')))
      .rejects.toBeInstanceOf(ExecutionBudgetExceeded)
    const next = limiter.acquire('connection')
    await vi.advanceTimersByTimeAsync(1000)
    await expect(next).resolves.toBeUndefined()
  })

  it('cancels a stalled response body even when provider headers arrived immediately', async () => {
    const fetch = vi.fn((_url: string, init: RequestInit) => Promise.resolve(new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"Invoices":'))
        init.signal!.addEventListener('abort', () => controller.error(init.signal!.reason), { once: true })
      },
    }), { headers: { 'Content-Type': 'application/json' } })))
    vi.stubGlobal('fetch', fetch)
    const request = withExecutionDeadline(Date.now() + 100, 'listing-body', () => new FortnoxClient().get('test-token', '/invoices'))
    const assertion = expect(request).rejects.toBeInstanceOf(ExecutionBudgetExceeded)
    await vi.advanceTimersByTimeAsync(100)
    await assertion
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('keeps overlapping callers and nested deadlines independent', async () => {
    let signalA: AbortSignal | undefined
    let signalB: AbortSignal | undefined
    const a = withExecutionDeadline(Date.now() + 100, 'a', async () => {
      signalA = executionBudgetSignal()
      await waitInExecutionBudget(50)
    })
    const b = withExecutionDeadline(Date.now() + 1000, 'b', async () => {
      signalB = executionBudgetSignal()
      await waitInExecutionBudget(200)
      expect(signalB!.aborted).toBe(false)
    })
    await vi.advanceTimersByTimeAsync(200)
    await Promise.all([a, b])
    expect(signalA).not.toBe(signalB)
    expect(executionBudgetSignal()).toBeUndefined()
  })
})
