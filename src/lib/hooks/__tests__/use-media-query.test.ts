import { describe, expect, it, vi } from 'vitest'

// The hook only wires a subscription: take it from useSyncExternalStore and drive it by hand.
let subscribe: (onChange: () => void) => () => void
vi.mock('react', () => ({
  useCallback: <T>(fn: T) => fn,
  useSyncExternalStore: (next: typeof subscribe) => { subscribe = next; return false },
}))

import { useMediaQuery } from '../use-media-query'

function media() {
  const listeners = new Set<() => void>()
  vi.stubGlobal('window', {
    matchMedia: () => ({
      matches: false,
      addEventListener: (_: string, fn: () => void) => listeners.add(fn),
      removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
    }),
  })
  return { listeners, change: () => listeners.forEach((fn) => fn()) }
}

describe('useMediaQuery', () => {
  it('runs beforeChange before it reports the change, and unsubscribes', () => {
    const { listeners, change } = media()
    const calls: string[] = []
    useMediaQuery('(max-width: 767px)', () => calls.push('before'))
    const stop = subscribe(() => calls.push('change'))
    change()
    expect(calls).toEqual(['before', 'change'])
    stop()
    expect(listeners.size).toBe(0)
  })

  it('reports the change without a callback', () => {
    const { change } = media()
    const onChange = vi.fn()
    useMediaQuery('(max-width: 767px)')
    subscribe(onChange)
    change()
    expect(onChange).toHaveBeenCalledTimes(1)
  })
})
