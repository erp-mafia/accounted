/**
 * The page's bulk approval: a selection sent to the bulk-commit route in
 * request-sized chunks, until every id has an answer.
 *
 * Two things the route can answer besides an outcome per operation:
 * - deferred: the request's time ran out before the operation was tried. It
 *   is still pending and goes out again in the next request, first.
 * - no answer at all (the request was cut off, a server error, the network):
 *   the route may have committed part of the chunk before it stopped, so its
 *   rows are reported as unknown, never as failed. Saying they failed invites
 *   approving them again; the reloaded list shows what really happened.
 */
import { BULK_CHUNK_SIZE } from './shared-acknowledgment'

/** One operation's answer from the bulk-commit route. */
export interface BulkCommitItemResult {
  id: string
  /** `deferred`: not tried, the request's time ran out; still pending. */
  status: 'committed' | 'failed' | 'skipped' | 'rejected' | 'deferred'
  error?: string
}

/** One operation's outcome of the whole run, as the page reports it. */
export interface BulkRunItemResult {
  id: string
  /** `unknown`: its request got no answer, so it may or may not have been approved. */
  status: 'committed' | 'failed' | 'skipped' | 'rejected' | 'unknown'
  error?: string
}

/** What one request came back with. */
export type BulkChunkAnswer =
  | { kind: 'results'; results: BulkCommitItemResult[] }
  /** The route answered with an error before it approved anything (4xx). */
  | { kind: 'refused'; message: string }
  /** No answer about the operations: cut off, a server error, or the network. */
  | { kind: 'no_answer' }

export interface BulkRunTexts {
  /** For an operation never sent because an earlier request failed. */
  notAttempted: string
  /** For an operation whose request got no answer. */
  noAnswer: string
}

export async function runBulkCommit(
  ids: readonly string[],
  sendChunk: (chunk: string[]) => Promise<BulkChunkAnswer>,
  texts: BulkRunTexts,
  chunkSize: number = BULK_CHUNK_SIZE,
): Promise<BulkRunItemResult[]> {
  const queue = [...ids]
  const results: BulkRunItemResult[] = []
  const giveUp = (rest: string[]) => {
    for (const id of rest) results.push({ id, status: 'skipped', error: texts.notAttempted })
  }

  while (queue.length > 0) {
    const chunk = queue.splice(0, chunkSize)
    const answer = await sendChunk(chunk)

    if (answer.kind === 'refused') {
      for (const id of chunk) results.push({ id, status: 'failed', error: answer.message })
      giveUp(queue)
      break
    }
    if (answer.kind === 'no_answer') {
      for (const id of chunk) results.push({ id, status: 'unknown', error: texts.noAnswer })
      giveUp(queue)
      break
    }

    const deferred: string[] = []
    for (const result of answer.results) {
      if (result.status === 'deferred') deferred.push(result.id)
      else results.push({ id: result.id, status: result.status, ...(result.error ? { error: result.error } : {}) })
    }
    // The route always starts one commit; a request that moved nothing on
    // would repeat forever, so the run stops instead.
    if (deferred.length === chunk.length) {
      giveUp([...deferred, ...queue])
      break
    }
    queue.unshift(...deferred)
  }

  return results
}
