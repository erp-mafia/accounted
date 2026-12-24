import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { downloadDocumentObject } from '@/lib/core/documents/storage-key'
import { isOutage } from '@/lib/errors/outage'
import { createServiceRoleClient } from '../service-client'
import { STORAGE_ANSWER_LIMIT_MS, withStorageAnswerLimit } from '../storage-answer-limit'

const PROJECT = 'https://project.supabase.co'
const OBJECT = `${PROJECT}/storage/v1/object/documents/documents/co-1/u-1/kvitto.pdf`
const COMPANY = '7f0c3f6e-2d3b-4a53-9a55-0c2f7f0f8f11'

/** A server that takes the request and says nothing: fetch settles only when its signal is aborted, with the signal's reason. */
const silent = () =>
  vi.fn<typeof fetch>((_input, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal!.reason))
  }))

/** The signal the request was sent with. */
const signalOf = (base: ReturnType<typeof silent>) => base.mock.calls[0][1]?.signal

beforeEach(() => {
  // supabase-js resolves a WebSocket when it builds its realtime client; Node 20 (CI) has none.
  if (!('WebSocket' in globalThis)) vi.stubGlobal('WebSocket', class {})
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('withStorageAnswerLimit', () => {
  it.each(['GET', 'HEAD', undefined])('gives up a file read that gets no answer (%s)', async (method) => {
    const base = silent()
    const read = withStorageAnswerLimit(base)(OBJECT, { method })
    const failure = expect(read).rejects.toMatchObject({ name: 'TimeoutError', message: 'Storage did not answer within 30 s' })

    await vi.advanceTimersByTimeAsync(STORAGE_ANSWER_LIMIT_MS - 1)
    expect(signalOf(base)?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)

    await failure
    expect(signalOf(base)?.aborted).toBe(true)
  })

  it('lets a file that has begun to arrive take its time', async () => {
    const answer = new Response('%PDF')
    const base = vi.fn<typeof fetch>(async () => answer)

    expect(await withStorageAnswerLimit(base)(OBJECT, { method: 'GET' })).toBe(answer)
    await vi.advanceTimersByTimeAsync(10 * STORAGE_ANSWER_LIMIT_MS)

    expect(base.mock.calls[0][1]?.signal?.aborted).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("still ends when the caller's own signal says so", async () => {
    const caller = new AbortController()
    const read = withStorageAnswerLimit(silent())(OBJECT, { signal: caller.signal })
    const failure = expect(read).rejects.toThrow('the caller left')

    caller.abort(new Error('the caller left'))

    await failure
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([
    ['an upload, answered once it is all sent', OBJECT, { method: 'POST' }],
    ['an upload to a signed URL', `${PROJECT}/storage/v1/object/upload/sign/documents/x`, { method: 'PUT' }],
    ['a database read', `${PROJECT}/rest/v1/companies?select=id`, { method: 'GET' }],
    ['a relative address', '/storage/v1/object/x', undefined],
  ])('sends %s as it is', async (_label, url, init) => {
    const base = vi.fn<typeof fetch>(async () => new Response('{}'))

    await withStorageAnswerLimit(base)(url, init)

    expect(base).toHaveBeenCalledExactlyOnceWith(url, init)
    expect(vi.getTimerCount()).toBe(0)
  })
})

it('a document storage never answers for reads as storage being away, so it is tried again', async () => {
  const client = createServiceRoleClient(PROJECT, 'service-key', { global: { fetch: silent() } })
  const download = downloadDocumentObject(client, `documents/${COMPANY}/u-1/kvitto.pdf`, COMPANY)

  await vi.advanceTimersByTimeAsync(STORAGE_ANSWER_LIMIT_MS)

  const { blob, error } = await download
  expect(blob).toBeNull()
  expect(error).toMatchObject({ name: 'StorageUnknownError', message: 'Storage did not answer within 30 s' })
  expect(isOutage(error)).toBe(true)
})
