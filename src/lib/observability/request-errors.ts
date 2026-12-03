/**
 * What one request did with its errors: isomorphic half.
 *
 * withRouteContext logs a handler's answer in one info line, "op completed".
 * A handler that caught a failure and answered 500 itself, with a sentence for
 * the person and no log line, left nothing else: the cause was gone. Two notes
 * taken inside the wrapper's scope let it close that gap for every route:
 *
 *   - getErrorMessage() notes the error it turns into a message; the last one
 *     is the cause a handler hands the person in its 500;
 *   - the logger notes that an error-level line was written.
 *
 * When the handler answers 500 and no error line was written, the wrapper
 * writes one with the noted cause (lib/api/with-route-context.ts).
 *
 * getErrorMessage runs in client bundles too, and client chunks cannot load
 * node:async_hooks: so this module holds only the registry, and the
 * AsyncLocalStorage lives in ./request-errors-node (server-only, imported by
 * the wrapper). Outside a scope (a client bundle, a cron, a script) both notes
 * do nothing. Same split as ./trace-context.
 */
// Relative, like the logger that imports this: no path-alias resolution needed.
import { globalSingleton } from '../global-singleton'

export interface RequestErrorNotes {
  /** The last error getErrorMessage() turned into a message, as it was given. */
  cause?: unknown
  /**
   * The frames of the call that made that message, when the cause is no Error
   * (a database error object has no stack of its own). Without them the
   * logged cause would carry the wrapper's frames, and the error tracker,
   * which groups on frames, would put every route's database 500 in one issue.
   */
  causeFrames?: string
  /** True once an error-level line was logged in the scope. */
  errorLogged: boolean
}

export interface RequestErrorStore {
  getStore(): RequestErrorNotes | undefined
}

// Per process, not per module copy (lib/global-singleton.ts): a handler may
// note through a copy of this module the wrapper's graph never loaded.
const binding = globalSingleton('requestErrorStore', (): { store: RequestErrorStore | null } => ({ store: null }))

/** Bind the server-side AsyncLocalStorage. Called by ./request-errors-node. */
export function bindRequestErrorStore(store: RequestErrorStore): void {
  binding.store = store
}

/**
 * Note the error a message is being made from. `caller` is the function the
 * caller's frames start above (getErrorMessage), so a cause without a stack
 * of its own is placed at the line that made the message.
 */
export function noteErrorCause(err: unknown, caller?: (...args: never[]) => unknown): void {
  const notes = binding.store?.getStore()
  if (!notes) return
  // A message made from no error: a 500 answered with it has no known cause,
  // and an error made into a message before it is not that cause.
  if (err === null || err === undefined) {
    notes.cause = undefined
    notes.causeFrames = undefined
    return
  }
  notes.cause = err
  notes.causeFrames = err instanceof Error ? undefined : framesAbove(caller ?? noteErrorCause)
}

/** The stack frames above `fn`, without the header line. */
function framesAbove(fn: (...args: never[]) => unknown): string | undefined {
  if (typeof Error.captureStackTrace !== 'function') return undefined
  const holder: { stack?: string } = {}
  Error.captureStackTrace(holder, fn)
  const stack = holder.stack
  if (typeof stack !== 'string') return undefined
  const newline = stack.indexOf('\n')
  return newline === -1 ? undefined : stack.slice(newline + 1)
}

/** Note that an error-level line was logged. */
export function noteErrorLogged(): void {
  const notes = binding.store?.getStore()
  if (notes) notes.errorLogged = true
}
