const standingPage = () => (globalThis as { document?: unknown }).document

/**
 * Makes a timer belong to the test file that set it. `turn` says which file
 * the worker is on: a timer still waiting when that has changed never fires,
 * as it never would have in a process of the file's own.
 *
 * One set while a page stood (the document that tests/render-hook.ts stubs)
 * belongs to that page too, as in a browser, where a page's timers go with
 * it: still waiting when the test has taken its page down, it never fires.
 *
 * It is silenced and not cleared: a package that keeps its timer and calls
 * refresh() on it would meet a timer without a callback.
 */
export function timersOfTheirOwnFile(turn: () => number): void {
  for (const name of ['setTimeout', 'setInterval'] as const) {
    const real = globalThis[name]
    const own = (callback: unknown, ...rest: unknown[]) => {
      if (typeof callback !== 'function') return Reflect.apply(real, globalThis, [callback, ...rest])
      const setIn = turn()
      const page = standingPage()
      const inItsPlace = function (this: unknown, ...args: unknown[]) {
        if (turn() === setIn && (!page || page === standingPage())) Reflect.apply(callback, this, args)
      }
      return Reflect.apply(real, globalThis, [inItsPlace, ...rest])
    }
    // util.promisify(setTimeout) takes its version off the function.
    globalThis[name] = Object.defineProperties(own, Object.getOwnPropertyDescriptors(real)) as unknown as never
  }
}
