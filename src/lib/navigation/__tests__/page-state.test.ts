import { describe, expect, it, vi } from 'vitest'
import { createKeyedFallback, createPageStateStore, decodePageState, isAccountRange } from '../page-state'

describe('view state storage', () => {
  it('restores collapsed account sets and filter choices', () => {
    expect(decodePageState('["1630","1930"]', new Set<string>())).toEqual(new Set(['1630', '1930']))
    expect(decodePageState('false', true)).toBe(false)
    expect(decodePageState('"1930"', '')).toBe('1930')
    expect(decodePageState('{"fromDate":"2026-01-01"}', {})).toEqual({ fromDate: '2026-01-01' })
  })
  it('falls back on missing, malformed or incompatible storage', () => {
    for (const raw of [null, '{', 'null', '[]', 'false']) expect(decodePageState(raw, '')).toBe('')
    expect(decodePageState('{}', new Set<string>())).toEqual(new Set())
    expect(decodePageState('null', {})).toEqual({})
  })
  it('restores numeric pagination and rejects incompatible saved values', () => {
    expect(decodePageState('300', 100)).toBe(300)
    expect(decodePageState('"x"', 100)).toBe(100)
  })
  it('preserves cleared and selected nullable dimension filters', () => {
    expect(decodePageState('null', null)).toBeNull()
    expect(decodePageState('{"dimNo":"6","code":"P1"}', null)).toEqual({ dimNo: '6', code: 'P1' })
    expect(decodePageState('"invalid"', null)).toBeNull()
  })
})

describe('page state store', () => {
  function memoryStorage(initial: Record<string, string> = {}) {
    const items = new Map(Object.entries(initial))
    return { items, storage: { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => { items.set(key, value) } } }
  }

  it('answers each caller its own default until something is chosen', () => {
    const { storage } = memoryStorage()
    const store = createPageStateStore(() => storage)
    // A ledger card first rendered closed, then remounted open for a drill-down.
    expect(store.read('card', false)).toBe(false)
    expect(store.read('card', true)).toBe(true)
  })

  it('keeps a chosen or stored value over a later default, false included', () => {
    const { storage } = memoryStorage({ stored: 'false' })
    const store = createPageStateStore(() => storage)
    expect(store.read('stored', false)).toBe(false)
    expect(store.read('stored', true)).toBe(false)
    store.write('chosen', false, false)
    expect(store.read('chosen', true)).toBe(false)
  })

  it('writes to storage only when asked, and tells its listeners', () => {
    const { items, storage } = memoryStorage()
    const store = createPageStateStore(() => storage)
    const listener = vi.fn()
    const unsubscribe = store.subscribe(listener)
    store.write('memory-only', 1, false)
    store.write('saved', new Set(['1930']), true)
    expect(items.has('memory-only')).toBe(false)
    expect(items.get('saved')).toBe('["1930"]')
    expect(listener).toHaveBeenCalledTimes(2)
    unsubscribe()
    store.write('saved', new Set<string>(), true)
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('applies a functional update to the current value through read then write', () => {
    const { storage } = memoryStorage({ count: '2' })
    const store = createPageStateStore(() => storage)
    store.write('count', store.read('count', 0) + 1, true)
    expect(store.read('count', 0)).toBe(3)
  })

  it('survives storage that throws or is missing', () => {
    const broken = { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('quota') } }
    const store = createPageStateStore(() => broken)
    expect(store.read('x', 'default')).toBe('default')
    expect(() => store.write('x', 'chosen', true)).not.toThrow()
    expect(store.read('x', 'default')).toBe('chosen')
    expect(createPageStateStore(() => null).read('y', 5)).toBe(5)
  })

  it('refuses a saved range whose ends are not strings', () => {
    const initial = { from: '', to: '' }
    const { storage } = memoryStorage({ bad: '{"from":{"toString":null},"to":""}', good: '{"from":"1930","to":"1939"}' })
    const store = createPageStateStore(() => storage)
    expect(store.read('bad', initial, isAccountRange)).toBe(initial)
    expect(store.read('good', initial, isAccountRange)).toEqual({ from: '1930', to: '1939' })
    expect(decodePageState('{"from":1,"to":""}', initial, isAccountRange)).toBe(initial)
  })
})

describe('createKeyedFallback', () => {
  it('keeps one default per key and takes the new default when the key changes', () => {
    const fallback = createKeyedFallback<{ from: string; to: string }>()
    const drill = fallback('ledger-range:p1:1930', { from: '1930', to: '1930' })
    expect(fallback('ledger-range:p1:1930', { from: '1930', to: '1930' })).toBe(drill)
    expect(fallback('ledger-range:p1:', { from: '', to: '' })).toEqual({ from: '', to: '' })
  })
})
