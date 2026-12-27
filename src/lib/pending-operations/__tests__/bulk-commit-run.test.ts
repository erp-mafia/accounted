import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import {
  PROGRESS_READ_MS,
  countBulkResults,
  outcomeAfterLostAnswer,
  runBulkCommit,
  type BulkCommitItemResult,
  type BulkCommitSendResult,
} from '../bulk-commit-run'
import type { PendingOperationStatus } from '@/types'

const ids = (n: number) => Array.from({ length: n }, (_, i) => `op-${i + 1}`)

/**
 * A server that commits at most `perRequest` proposals per request and
 * answers the rest 'not_started', as the route does once its start budget is
 * spent.
 */
function budgetedServer(perRequest: number) {
  const committed: string[] = []
  const send = vi.fn(async (chunk: string[]): Promise<BulkCommitSendResult> => ({
    ok: true,
    results: chunk.map((id, index): BulkCommitItemResult => {
      if (index >= perRequest) return { id, status: 'not_started' }
      committed.push(id)
      return { id, status: 'committed' }
    }),
  }))
  return { send, committed }
}

const noLookup = vi.fn(async () => null)

describe('runBulkCommit', () => {
  it('carries a batch of 120 through request after request until every proposal is committed, in order', async () => {
    const server = budgetedServer(28)
    const progress: number[] = []

    const results = await runBulkCommit({
      ids: ids(120),
      send: server.send,
      readStatuses: noLookup,
      onProgress: (done) => progress.push(done),
    })

    expect(results.map((r) => r.status)).toEqual(Array(120).fill('committed'))
    expect(server.committed).toEqual(ids(120))
    // 120 at 28 a request: five requests, each at most the chunk size.
    expect(server.send).toHaveBeenCalledTimes(5)
    for (const [chunk] of server.send.mock.calls) expect(chunk.length).toBeLessThanOrEqual(50)
    // The held proposals lead the next request.
    expect(server.send.mock.calls[1][0][0]).toBe('op-29')
    expect(progress).toEqual([28, 56, 84, 112, 120])
    expect(noLookup).not.toHaveBeenCalled()
  })

  it('keeps every per-proposal answer the route gives: refused, closed, skipped', async () => {
    const send = vi.fn(async (): Promise<BulkCommitSendResult> => ({
      ok: true,
      results: [
        { id: 'op-1', status: 'committed' },
        { id: 'op-2', status: 'failed', error: 'Perioden är låst' },
        { id: 'op-3', status: 'rejected', error: 'Transaktionen är redan bokförd' },
        { id: 'op-4', status: 'skipped', error: 'Hög risk: kräver individuellt godkännande' },
      ],
    }))

    const results = await runBulkCommit({ ids: ids(4), send, readStatuses: noLookup })

    expect(results).toEqual([
      { id: 'op-1', status: 'committed' },
      { id: 'op-2', status: 'failed', error: 'Perioden är låst' },
      { id: 'op-3', status: 'rejected', error: 'Transaktionen är redan bokförd' },
      { id: 'op-4', status: 'skipped', error: 'Hög risk: kräver individuellt godkännande' },
    ])
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('looks up a request whose answer was lost instead of calling every proposal failed (the 50-row timeout)', async () => {
    // 48 committed, one cut off mid-commit, one never reached: what a batch
    // of 50 held after the platform cut its request off at 300 s.
    const stored = new Map<string, PendingOperationStatus>(ids(50).map((id) => [id, 'committed']))
    stored.set('op-49', 'committing')
    stored.set('op-50', 'pending')
    const send = vi.fn(async (): Promise<BulkCommitSendResult> => ({
      ok: false,
      error: 'Det tog för lång tid att få svar. Försök igen om en stund.',
      refused: false,
    }))
    const readStatuses = vi.fn(async () => stored)

    const results = await runBulkCommit({ ids: ids(50), send, readStatuses })

    expect(readStatuses).toHaveBeenCalledWith(ids(50))
    const counts = countBulkResults(results)
    expect(counts).toMatchObject({ committed: 48, running: 1, not_started: 1, failed: 0 })
    expect(results[48]).toEqual({ id: 'op-49', status: 'running' })
    expect(results[49]).toEqual({
      id: 'op-50',
      status: 'not_started',
      error: 'Det tog för lång tid att få svar. Försök igen om en stund.',
    })
  })

  it('stops after a lost answer: the later requests stay untried and their proposals wait', async () => {
    const send = vi
      .fn<(chunk: string[]) => Promise<BulkCommitSendResult>>()
      .mockImplementationOnce(async (chunk) => ({ ok: true, results: chunk.map((id) => ({ id, status: 'committed' })) }))
      .mockImplementationOnce(async () => ({ ok: false, error: 'Begäran nådde inte servern.', refused: false }))
    const readStatuses = vi.fn(async (chunk: string[]) => new Map(chunk.map((id) => [id, 'pending' as const])))

    const results = await runBulkCommit({ ids: ids(120), send, readStatuses })

    expect(send).toHaveBeenCalledTimes(2)
    expect(countBulkResults(results)).toMatchObject({ committed: 50, not_started: 70 })
    // The lost request's proposals carry its error; the untried rest none.
    expect(results[50]).toEqual({ id: 'op-51', status: 'not_started', error: 'Begäran nådde inte servern.' })
    expect(results[100]).toEqual({ id: 'op-101', status: 'not_started' })
  })

  it('does not look anything up when the server turned the request away before starting', async () => {
    const send = vi.fn(async (): Promise<BulkCommitSendResult> => ({ ok: false, error: 'Logga in igen.', refused: true }))
    const readStatuses = vi.fn(async () => new Map())

    const results = await runBulkCommit({ ids: ids(2), send, readStatuses })

    expect(readStatuses).not.toHaveBeenCalled()
    expect(results).toEqual([
      { id: 'op-1', status: 'not_started', error: 'Logga in igen.' },
      { id: 'op-2', status: 'not_started', error: 'Logga in igen.' },
    ])
  })

  it('says unconfirmed when the lookup after a lost answer fails too', async () => {
    const send = vi.fn(async (): Promise<BulkCommitSendResult> => ({ ok: false, error: 'Timeout', refused: false }))
    const readStatuses = vi.fn(async () => {
      throw new Error('offline')
    })

    const results = await runBulkCommit({ ids: ids(1), send, readStatuses })

    expect(results).toEqual([{ id: 'op-1', status: 'unconfirmed', error: 'Timeout' }])
  })

  it('never sends the same ids forever: a request that answers nothing ends the run', async () => {
    const send = vi.fn(async (chunk: string[]): Promise<BulkCommitSendResult> => ({
      ok: true,
      results: chunk.map((id) => ({ id, status: 'not_started' as const })),
    }))

    const results = await runBulkCommit({ ids: ids(3), send, readStatuses: noLookup })

    expect(send).toHaveBeenCalledTimes(1)
    expect(results.map((r) => r.status)).toEqual(['not_started', 'not_started', 'not_started'])
  })

  it("keeps the route's reason when it starts nothing: the person may no longer approve here", async () => {
    const error = 'Du har inte behörighet att göra det här i företaget.'
    const send = vi.fn(async (chunk: string[]): Promise<BulkCommitSendResult> => ({
      ok: true,
      results: chunk.map((id) => ({ id, status: 'not_started' as const, error })),
    }))

    const results = await runBulkCommit({ ids: ids(51), send, readStatuses: noLookup })

    expect(send).toHaveBeenCalledTimes(1)
    expect(results[0]).toEqual({ id: 'op-1', status: 'not_started', error })
    expect(results[50]).toEqual({ id: 'op-51', status: 'not_started' })
  })

  it('sends an id the answer left out again, with the held ones', async () => {
    const send = vi
      .fn<(chunk: string[]) => Promise<BulkCommitSendResult>>()
      .mockImplementationOnce(async () => ({ ok: true, results: [{ id: 'op-1', status: 'committed' }] }))
      .mockImplementationOnce(async (chunk) => ({ ok: true, results: chunk.map((id) => ({ id, status: 'committed' })) }))

    const results = await runBulkCommit({ ids: ids(2), send, readStatuses: noLookup })

    expect(send.mock.calls[1][0]).toEqual(['op-2'])
    expect(results.map((r) => r.status)).toEqual(['committed', 'committed'])
  })
})

describe('runBulkCommit, the count while a request runs', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  /** A server that finishes one proposal every `ms` and answers when the whole request is done, as the route does. */
  function slowServer(ms: number) {
    const stored = new Map<string, PendingOperationStatus>()
    const send = async (chunk: string[]): Promise<BulkCommitSendResult> => {
      for (const id of chunk) stored.set(id, 'pending')
      for (const id of chunk) {
        stored.set(id, 'committing')
        await new Promise((resolve) => setTimeout(resolve, ms))
        stored.set(id, 'committed')
      }
      return { ok: true, results: chunk.map((id) => ({ id, status: 'committed' })) }
    }
    const readStatuses = vi.fn(async (chunk: string[]) => new Map(chunk.map((id) => [id, stored.get(id)!])))
    return { send, readStatuses }
  }

  it('follows the proposals the server is done with, across requests, and never counts the one it is working on', async () => {
    const server = slowServer(4_000)
    const progress: Array<[number, number]> = []

    const run = runBulkCommit({
      ids: ids(6),
      chunkSize: 4,
      send: server.send,
      readStatuses: server.readStatuses,
      onProgress: (done, total) => progress.push([done, total]),
    })
    // Two reads in: one proposal done after 4 s, the second still running.
    await vi.advanceTimersByTimeAsync(2 * PROGRESS_READ_MS)
    expect(progress).toEqual([[1, 6]])

    await vi.runAllTimersAsync()
    const results = await run
    expect(results.map((r) => r.status)).toEqual(Array(6).fill('committed'))
    expect(progress.map(([done]) => done)).toEqual([1, 2, 3, 4, 5, 6])
  })

  it('stops reading once the request has answered, and a read that lands late changes nothing', async () => {
    let answerRead: (statuses: Map<string, PendingOperationStatus>) => void = () => {}
    const readStatuses = vi.fn(
      () => new Promise<ReadonlyMap<string, PendingOperationStatus>>((resolve) => { answerRead = resolve }),
    )
    let answerRequest: (result: BulkCommitSendResult) => void = () => {}
    const send = vi.fn(() => new Promise<BulkCommitSendResult>((resolve) => { answerRequest = resolve }))
    const progress: number[] = []

    const run = runBulkCommit({ ids: ids(2), send, readStatuses, onProgress: (done) => progress.push(done) })
    // One read at a time: the first has not answered, so no second starts.
    await vi.advanceTimersByTimeAsync(5 * PROGRESS_READ_MS)
    expect(readStatuses).toHaveBeenCalledTimes(1)

    answerRequest({
      ok: true,
      results: [
        { id: 'op-1', status: 'committed' },
        { id: 'op-2', status: 'failed', error: 'Perioden är låst' },
      ],
    })
    await run
    answerRead(new Map([['op-1', 'committed']]))
    await vi.runAllTimersAsync()

    expect(progress).toEqual([2])
    expect(readStatuses).toHaveBeenCalledTimes(1)
  })

  it('goes on when a read fails: the count waits for the next one', async () => {
    const server = slowServer(5_000)
    server.readStatuses.mockRejectedValueOnce(new Error('offline'))
    const progress: number[] = []

    const run = runBulkCommit({
      ids: ids(3),
      send: server.send,
      readStatuses: server.readStatuses,
      onProgress: (done) => progress.push(done),
    })
    await vi.runAllTimersAsync()

    expect((await run).map((r) => r.status)).toEqual(['committed', 'committed', 'committed'])
    expect(progress).toEqual([1, 2, 3])
  })
})

describe('outcomeAfterLostAnswer', () => {
  it.each<[PendingOperationStatus | undefined, BulkCommitItemResult]>([
    ['committed', { id: 'op', status: 'committed' }],
    ['committing', { id: 'op', status: 'running' }],
    ['pending', { id: 'op', status: 'not_started', error: 'lost' }],
    ['rejected', { id: 'op', status: 'rejected' }],
    ['failed_partial', { id: 'op', status: 'failed' }],
    ['unknown', { id: 'op', status: 'failed' }],
    [undefined, { id: 'op', status: 'unconfirmed', error: 'lost' }],
  ])('maps a stored %s to its outcome', (stored, expected) => {
    expect(outcomeAfterLostAnswer('op', stored, 'lost')).toEqual(expected)
  })
})

describe('countBulkResults', () => {
  it('counts every status, zero included', () => {
    expect(
      countBulkResults([{ status: 'committed' }, { status: 'committed' }, { status: 'running' }, { status: 'skipped' }]),
    ).toEqual({ committed: 2, failed: 0, skipped: 1, rejected: 0, not_started: 0, running: 1, unconfirmed: 0 })
  })
})
