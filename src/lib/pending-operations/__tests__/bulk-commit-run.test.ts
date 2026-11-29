import { describe, it, expect, vi } from 'vitest'
import { runBulkCommit, type BulkChunkAnswer } from '../bulk-commit-run'

const texts = { notAttempted: 'not attempted', noAnswer: 'no answer' }
const ids = (n: number) => Array.from({ length: n }, (_, i) => `op-${i + 1}`)

describe('runBulkCommit', () => {
  it('sends the selection in chunks and keeps every outcome', async () => {
    const send = vi.fn(async (chunk: string[]): Promise<BulkChunkAnswer> => ({
      kind: 'results',
      results: chunk.map((id) => ({ id, status: 'committed' as const })),
    }))

    const results = await runBulkCommit(ids(5), send, texts, 2)

    expect(send.mock.calls.map(([chunk]) => chunk)).toEqual([['op-1', 'op-2'], ['op-3', 'op-4'], ['op-5']])
    expect(results.map((r) => r.status)).toEqual(Array(5).fill('committed'))
  })

  it('sends what the route deferred again, first, until it is done', async () => {
    // The route ran out of time after two commits of each request.
    const send = vi.fn(async (chunk: string[]): Promise<BulkChunkAnswer> => ({
      kind: 'results',
      results: chunk.map((id, i) => ({ id, status: i < 2 ? ('committed' as const) : ('deferred' as const) })),
    }))

    const results = await runBulkCommit(ids(5), send, texts, 4)

    expect(send.mock.calls.map(([chunk]) => chunk)).toEqual([
      ['op-1', 'op-2', 'op-3', 'op-4'],
      ['op-3', 'op-4', 'op-5'],
      ['op-5'],
    ])
    expect(results).toEqual(ids(5).map((id) => ({ id, status: 'committed' })))
  })

  it('reports a chunk without an answer as unknown, never as failed, and sends nothing more', async () => {
    // The request was cut off: the route may have committed part of it.
    const send = vi
      .fn<(chunk: string[]) => Promise<BulkChunkAnswer>>()
      .mockResolvedValueOnce({ kind: 'results', results: [{ id: 'op-1', status: 'committed' }, { id: 'op-2', status: 'committed' }] })
      .mockResolvedValueOnce({ kind: 'no_answer' })

    const results = await runBulkCommit(ids(6), send, texts, 2)

    expect(send).toHaveBeenCalledTimes(2)
    expect(results).toEqual([
      { id: 'op-1', status: 'committed' },
      { id: 'op-2', status: 'committed' },
      { id: 'op-3', status: 'unknown', error: 'no answer' },
      { id: 'op-4', status: 'unknown', error: 'no answer' },
      { id: 'op-5', status: 'skipped', error: 'not attempted' },
      { id: 'op-6', status: 'skipped', error: 'not attempted' },
    ])
    expect(results.some((r) => r.status === 'failed')).toBe(false)
  })

  it('reports a chunk the route refused as failed with its reason, and sends nothing more', async () => {
    const send = vi.fn(async (): Promise<BulkChunkAnswer> => ({ kind: 'refused', message: 'session ended' }))

    const results = await runBulkCommit(ids(3), send, texts, 2)

    expect(send).toHaveBeenCalledTimes(1)
    expect(results).toEqual([
      { id: 'op-1', status: 'failed', error: 'session ended' },
      { id: 'op-2', status: 'failed', error: 'session ended' },
      { id: 'op-3', status: 'skipped', error: 'not attempted' },
    ])
  })

  it('keeps the route\'s own reasons for what it refused or skipped', async () => {
    const send = vi.fn(async (): Promise<BulkChunkAnswer> => ({
      kind: 'results',
      results: [
        { id: 'op-1', status: 'skipped', error: 'Redan hanterad (godkänd)' },
        { id: 'op-2', status: 'rejected', error: 'gone' },
        { id: 'op-3', status: 'failed', error: 'boom' },
      ],
    }))

    expect(await runBulkCommit(ids(3), send, texts, 3)).toEqual([
      { id: 'op-1', status: 'skipped', error: 'Redan hanterad (godkänd)' },
      { id: 'op-2', status: 'rejected', error: 'gone' },
      { id: 'op-3', status: 'failed', error: 'boom' },
    ])
  })

  it('stops instead of looping when a request moved nothing on', async () => {
    const send = vi.fn(async (chunk: string[]): Promise<BulkChunkAnswer> => ({
      kind: 'results',
      results: chunk.map((id) => ({ id, status: 'deferred' as const })),
    }))

    const results = await runBulkCommit(ids(3), send, texts, 2)

    expect(send).toHaveBeenCalledTimes(1)
    expect(results).toEqual(ids(3).map((id) => ({ id, status: 'skipped', error: 'not attempted' })))
  })
})
