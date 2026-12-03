/**
 * What one request did with its errors: the hooks the route wrapper's scope
 * installs. Isomorphic and import-free on purpose: getErrorMessage and the
 * logger ride in every client bundle, so all they carry is a call that does
 * nothing until ./request-errors-node, which only the server loads, has bound
 * the hooks. The notes themselves live there.
 */

export interface RequestErrorHooks {
  /** Note the error a message is being made from; `caller` is the function the call site's frames start above. */
  cause(err: unknown, caller?: (...args: never[]) => unknown): void
  /** Note that an error-level line was logged. */
  logged(): void
}

// One per process, under the key lib/global-singleton.ts would give it, read
// without importing it: that module is not in the client bundles.
const KEY = '__accounted_requestErrorHooks'

type HookHolder = Record<typeof KEY, RequestErrorHooks | undefined>

/** Bind the server-side hooks. Called by ./request-errors-node. */
export function bindRequestErrorHooks(hooks: RequestErrorHooks): void {
  ;(globalThis as unknown as HookHolder)[KEY] = hooks
}

/** Note the error a message is being made from. Does nothing outside a request scope. */
export function noteErrorCause(err: unknown, caller?: (...args: never[]) => unknown): void {
  ;(globalThis as unknown as HookHolder)[KEY]?.cause(err, caller)
}

/** Note that an error-level line was logged. Does nothing outside a request scope. */
export function noteErrorLogged(): void {
  ;(globalThis as unknown as HookHolder)[KEY]?.logged()
}
