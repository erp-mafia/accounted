/**
 * One rename at a time per account, also across dialog instances: a save made after an earlier
 * one was dismissed waits for that earlier request to settle, so the older name can never land
 * after the newer one (the update has no version check).
 */
const pending = new Map<string, Promise<unknown>>()

export function queueAccountRename<T>(accountId: string, send: () => Promise<T>): Promise<T> {
  const before = pending.get(accountId) ?? Promise.resolve()
  const run = before.catch(() => undefined).then(send) // the earlier rename's caller gets its rejection; this only waits
  pending.set(accountId, run)
  const release = () => { if (pending.get(accountId) === run) pending.delete(accountId) }
  run.then(release, release)
  return run
}
