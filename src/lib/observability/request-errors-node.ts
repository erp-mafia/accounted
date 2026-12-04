import { AsyncLocalStorage } from 'node:async_hooks'
import { globalSingleton } from '@/lib/global-singleton'
import { toError, type ThrownError } from '@/lib/errors/to-error'
import type { Logger } from '@/lib/logger'
import { bindRequestErrorHooks, noteErrorCause } from './request-errors'

/**
 * What one request did with its errors: the server half.
 *
 * A door logs a handler's answer in one info line ("op completed" in
 * withRouteContext). A handler that caught a failure and answered 500 itself,
 * with a sentence for the person and no log line, left nothing else: the cause
 * was gone. Two notes taken inside the door's scope let it close that gap for
 * every route behind it:
 *
 *   - getErrorMessage() notes the error it turns into a message; the last one
 *     is the cause a handler hands the person in its 500;
 *   - the logger notes that an error-level line was written.
 *
 * When the handler answers 500 and no error line was written, the door writes
 * one with the noted cause (runLoggingAnswered500): withRouteContext, withApiV1
 * and the extension dispatcher. withCronContext, which logs every failed run
 * at error level already, puts the noted cause on that line (notedCause).
 *
 * The notes live here, in an AsyncLocalStorage, and reach getErrorMessage and
 * the logger through the hooks this module binds into ./request-errors, which
 * both ride in client bundles: client chunks cannot load node:async_hooks, and
 * all they carry is a call that does nothing until the server has bound the
 * hooks. Only ever import this from server-side code (the request doors).
 */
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

// One scope per process, not per module copy (lib/global-singleton.ts).
const errorStorage = globalSingleton('requestErrorStorage', () => new AsyncLocalStorage<RequestErrorNotes>())

bindRequestErrorHooks({
  cause(err, caller) {
    const notes = errorStorage.getStore()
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
  },
  logged() {
    const notes = errorStorage.getStore()
    if (notes) notes.errorLogged = true
  },
})

/** The stack frames above `fn`, without the header line. */
function framesAbove(fn: (...args: never[]) => unknown): string | undefined {
  const holder: { stack?: string } = {}
  Error.captureStackTrace(holder, fn)
  const stack = holder.stack
  if (typeof stack !== 'string') return undefined
  const newline = stack.indexOf('\n')
  return newline === -1 ? undefined : stack.slice(newline + 1)
}

/** Fresh notes for one request. */
export function newRequestErrorNotes(): RequestErrorNotes {
  return { errorLogged: false }
}

/** Run fn with `notes` taking what it does with its errors, across awaits. */
export function runNotingErrors<T>(notes: RequestErrorNotes, fn: () => Promise<T>): Promise<T> {
  return errorStorage.run(notes, fn)
}

/**
 * The noted cause as the Error a log line takes: name, message, code and
 * stack, never a database error's row values (lib/errors/to-error.ts). A cause
 * that is no Error carries the frames of the call that made the message from
 * it. Undefined when the handler made its last message from no error.
 */
export function notedCause(notes: RequestErrorNotes): ThrownError | undefined {
  if (notes.cause === undefined) return undefined
  const cause = toError(notes.cause)
  if (notes.causeFrames) cause.stack = `${cause.name}: ${cause.message}\n${notes.causeFrames}`
  return cause
}

/**
 * Run a door's handler with fresh notes. A 500 it answers with no error line
 * of its own leaves one: `message` at error level, with the noted cause when
 * there is one. The answer is returned as it is, and a throw passes on to the
 * door's own catch. Other statuses stay quiet: a deliberate 503 (an
 * unconfigured service) is an answer, not a failure to trace.
 */
export async function runLoggingAnswered500<R extends Response>(
  log: Logger,
  handler: () => Promise<R>,
  message = 'op answered 500',
): Promise<R> {
  const notes = newRequestErrorNotes()
  const response = await runNotingErrors(notes, handler)
  if (response?.status === 500 && !notes.errorLogged) log.error(message, notedCause(notes), { status: 500 })
  return response
}
