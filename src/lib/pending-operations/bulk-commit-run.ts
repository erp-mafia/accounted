/**
 * A bulk approval in /pending run to the end, request after request, with
 * each proposal's real outcome.
 *
 * The bulk-commit route starts proposals only while its time budget lasts
 * (bulk-commit-budget.ts) and answers the rest 'not_started'; this loop sends
 * those again until every proposal has an answer. When a request's answer
 * never arrives (the connection dropped, the platform cut it off), the
 * proposals of that request are looked up instead of all being called failed:
 * a proposal the server finished is done, one it is still committing is
 * running, one it never reached still waits.
 *
 * A request answers only when it is done with every proposal it started,
 * minutes later for a large batch. While it runs, the stored status of its
 * proposals is read every few seconds, so the count follows them one by one.
 *
 * Client-safe: no server imports. The page passes the request and the lookup.
 */
import type { AnswerWarning } from '@/components/common/outcome-toast'
import type { PendingOperationStatus } from '@/types'
import { BULK_CHUNK_SIZE } from './shared-acknowledgment'

/**
 * One proposal's outcome. The route answers the first five; the last two come
 * from a lookup after a lost answer: 'running' is still committing on the
 * server, 'unconfirmed' could not be read at all.
 */
export type BulkCommitItemStatus =
  | 'committed'
  | 'failed'
  | 'skipped'
  | 'rejected'
  | 'not_started'
  | 'running'
  | 'unconfirmed'

export interface BulkCommitItemResult {
  id: string
  status: BulkCommitItemStatus
  /** The server's reason, or the request's error after a lost answer. */
  error?: string
  /** On a committed send_payslips: the payslip emails that may have arrived, but got no clear answer. */
  unconfirmed_payslips?: number
  /** On a committed proposal: what it left to look at (unfinishedWarningsOf). */
  warnings?: AnswerWarning[]
}

export type BulkCommitSendResult =
  | { ok: true; results: BulkCommitItemResult[] }
  /**
   * No per-proposal answer. `refused` means the server turned the request
   * away before starting any proposal (a 4xx other than a timeout), so there
   * is nothing to look up.
   */
  | { ok: false; error: string; refused: boolean }

export interface RunBulkCommitOptions {
  /** In commit order (oldestStagedFirst). */
  ids: readonly string[]
  send: (ids: string[]) => Promise<BulkCommitSendResult>
  /** The stored status per id, or null when it could not be read. */
  readStatuses: (ids: string[]) => Promise<ReadonlyMap<string, PendingOperationStatus> | null>
  /** Proposals with an outcome so far: while a request runs and after it. Only ever called with a higher count. */
  onProgress?: (done: number, total: number) => void
  chunkSize?: number
}

/** The pause between two reads of a running request's proposals. */
export const PROGRESS_READ_MS = 3_000

/**
 * Tells how many proposals of a running request the server is done with, from
 * their stored status. One read at a time, the next a pause after the last
 * answered. A failed read is skipped: the request's own answer is what the
 * run goes by, this only counts. Returns what stops it; a read still under
 * way then tells nothing.
 */
function watchRound(
  round: string[],
  readStatuses: RunBulkCommitOptions['readStatuses'],
  onSettled: (count: number) => void,
): () => void {
  let stopped = false
  let timer: ReturnType<typeof setTimeout>
  const readAfterPause = () => {
    timer = setTimeout(async () => {
      const stored = await readStatuses(round).catch(() => null) // a failed read: the count stands until the next one
      if (stopped) return
      const settled = round.filter((id) => {
        const status = stored?.get(id)
        return status !== undefined && status !== 'pending' && status !== 'committing'
      })
      onSettled(settled.length)
      readAfterPause()
    }, PROGRESS_READ_MS)
  }
  readAfterPause()
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}

/**
 * What became of a proposal whose request lost its answer, from its stored
 * status. A proposal still 'pending' was never claimed: it waits, with the
 * request's error as the reason.
 */
export function outcomeAfterLostAnswer(
  id: string,
  stored: PendingOperationStatus | undefined,
  requestError: string,
): BulkCommitItemResult {
  switch (stored) {
    case 'committed':
      return { id, status: 'committed' }
    case 'committing':
      return { id, status: 'running' }
    case 'pending':
      return { id, status: 'not_started', error: requestError }
    case 'rejected':
      return { id, status: 'rejected' }
    case 'failed_partial':
    case 'unknown':
      return { id, status: 'failed' }
    default:
      return { id, status: 'unconfirmed', error: requestError }
  }
}

export async function runBulkCommit({
  ids,
  send,
  readStatuses,
  onProgress,
  chunkSize = BULK_CHUNK_SIZE,
}: RunBulkCommitOptions): Promise<BulkCommitItemResult[]> {
  const outcomes = new Map<string, BulkCommitItemResult>()
  const queue = [...ids]
  let told = 0
  const tell = (done: number) => {
    if (done <= told) return
    told = done
    onProgress?.(done, ids.length)
  }
  const stopWith = (rest: readonly string[]) => {
    for (const id of rest) if (!outcomes.has(id)) outcomes.set(id, { id, status: 'not_started' })
  }

  while (queue.length > 0) {
    const round = queue.splice(0, chunkSize)
    const stopWatching = watchRound(round, readStatuses, (settled) => tell(outcomes.size + settled))
    const answer = await send(round).finally(stopWatching)

    if (!answer.ok) {
      const stored = answer.refused ? null : await readStatuses(round).catch(() => null) // a failed lookup: each proposal 'unconfirmed', never 'failed'
      for (const id of round) {
        outcomes.set(
          id,
          answer.refused
            ? { id, status: 'not_started', error: answer.error }
            : outcomeAfterLostAnswer(id, stored?.get(id), answer.error),
        )
      }
      // The next request would most likely meet the same fault: the rest
      // stays pending, untried.
      stopWith(queue)
      break
    }

    const answered = new Map(answer.results.map((result) => [result.id, result]))
    const held: string[] = []
    for (const id of round) {
      const result = answered.get(id)
      if (!result || result.status === 'not_started') held.push(id)
      else outcomes.set(id, result)
    }
    // The route starts the first proposal it is given unless the person may no
    // longer approve in the company: a round without one outcome is never sent
    // again, and the route's reason stays on its proposals.
    if (held.length === round.length) {
      for (const id of held) outcomes.set(id, answered.get(id) ?? { id, status: 'not_started' })
      stopWith(queue)
      break
    }
    // The held proposals go first in the next request: commit order stays.
    queue.unshift(...held)
    tell(outcomes.size)
  }

  return ids.map((id) => outcomes.get(id) ?? { id, status: 'not_started' })
}

/** Proposals per outcome, every status present. */
export function countBulkResults(
  results: readonly Pick<BulkCommitItemResult, 'status'>[],
): Record<BulkCommitItemStatus, number> {
  const counts: Record<BulkCommitItemStatus, number> = {
    committed: 0,
    failed: 0,
    skipped: 0,
    rejected: 0,
    not_started: 0,
    running: 0,
    unconfirmed: 0,
  }
  for (const result of results) counts[result.status] += 1
  return counts
}
