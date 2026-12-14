/**
 * Work a request can answer without. Inside a request it starts at once and
 * next/server after() keeps the instance alive until it settles, so the
 * response does not wait for it; where there is no request (a script, a unit
 * test, a plain node process) after() throws and the caller awaits it, as
 * before.
 *
 * Tasks under one key run one at a time, in the order given, and
 * afterResponseSettled(key) waits for the ones still running in this process.
 * A booking keys its learning by company and waits before it reads, so the
 * next booking of that company in the same process (a bulk approval, the next
 * request on the instance) sees what the one before it learned, as it did when
 * the learning was awaited.
 *
 * Only for work that changes nothing in the books and nothing a later step of
 * the same request reads: what a booking teaches for the next proposal.
 */
import { after } from 'next/server'
import { createLogger } from '@/lib/logger'

const log = createLogger('after-response')

const running = new Map<string, Promise<void>>()

/**
 * Runs `task` after the ones already under `key`. Resolves at once inside a
 * request; outside one, when the task has settled. Never rejects: a failure is
 * logged under `label`.
 */
export function afterResponse(key: string, label: string, task: () => Promise<void>): Promise<void> {
  const run = (running.get(key) ?? Promise.resolve()).then(task).catch((err: unknown) => {
    log.warn('work after the response failed', { label, error: err instanceof Error ? err.message : String(err) })
  })
  running.set(key, run)
  void run.then(() => {
    if (running.get(key) === run) running.delete(key)
  })
  try {
    after(run)
  } catch {
    // No request scope: the caller waits for it, as before.
    return run
  }
  return Promise.resolve()
}

/** Settles once the tasks under `key` this process is still running have. */
export function afterResponseSettled(key: string): Promise<void> {
  return running.get(key) ?? Promise.resolve()
}
