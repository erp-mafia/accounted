import { AsyncLocalStorage } from 'node:async_hooks'
import { globalSingleton } from '@/lib/global-singleton'
import { bindRequestErrorStore, type RequestErrorNotes } from './request-errors'

/**
 * Server-only half of the request error notes (see ./request-errors for why
 * the split exists). Importing this module binds the AsyncLocalStorage into
 * the isomorphic registry. Only ever import this from server-side code (the
 * request doors): never from anything reachable by a client component bundle.
 */
const errorStorage = globalSingleton('requestErrorStorage', () => new AsyncLocalStorage<RequestErrorNotes>())

bindRequestErrorStore(errorStorage)

/** Fresh notes for one request. */
export function newRequestErrorNotes(): RequestErrorNotes {
  return { errorLogged: false }
}

/** Run fn with `notes` taking what it does with its errors, across awaits. */
export function runNotingErrors<T>(notes: RequestErrorNotes, fn: () => Promise<T>): Promise<T> {
  return errorStorage.run(notes, fn)
}
