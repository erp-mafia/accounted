import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { countStore, readNeedCountBasis } from '../need-count'

const MINUTE = 60_000

/** The browser session the counts are kept in. */
function stubSession(stored = new Map<string, string>()): Map<string, string> {
  vi.stubGlobal('window', {
    sessionStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
    },
  })
  return stored
}

describe('a menu count that grows old', () => {
  beforeEach(() => void stubSession())
  afterEach(() => vi.unstubAllGlobals())

  it('is due for a new read once it is old enough, and still stands until then', () => {
    const counts = countStore('test:')
    counts.publish('a', 42, 0)
    counts.expire('a', 5 * MINUTE, 5 * MINUTE - 1)
    expect(counts.isDue('a')).toBe(false)
    counts.expire('a', 5 * MINUTE, 5 * MINUTE)
    expect(counts.isDue('a')).toBe(true)
    expect(counts.read('a')).toBe(42)
  })

  it('is no longer due once it is read again, the same number too', () => {
    const counts = countStore('test:')
    counts.publish('a', 42, 0)
    counts.expire('a', MINUTE, 10 * MINUTE)
    counts.publish('a', 42, 10 * MINUTE)
    expect(counts.isDue('a')).toBe(false)
    // The new reading starts a new age.
    counts.expire('a', 5 * MINUTE, 12 * MINUTE)
    expect(counts.isDue('a')).toBe(false)
    counts.publish('a', 3, 13 * MINUTE)
    expect(counts.read('a')).toBe(3)
  })

  it('keeps its age across a reload of the page', () => {
    const stored = stubSession()
    countStore('test:').publish('a', 42, 0)
    expect(stored.get('test:a')).toBe('{"count":42,"at":0}')
    const reloaded = countStore('test:')
    reloaded.expire('a', 5 * MINUTE, 4 * MINUTE)
    expect(reloaded.isDue('a')).toBe(false)
    reloaded.expire('a', 5 * MINUTE, 6 * MINUTE)
    expect(reloaded.isDue('a')).toBe(true)
  })

  it('reads a count stored before counts had a time, as an old one', () => {
    stubSession(new Map([['test:a', '35']]))
    const counts = countStore('test:')
    expect(counts.read('a')).toBe(35)
    counts.expire('a', 5 * MINUTE)
    expect(counts.isDue('a')).toBe(true)
  })

  it('says nothing about a company with no count, and keeps companies apart', () => {
    const counts = countStore('test:')
    counts.expire('a', 0, MINUTE)
    expect(counts.isDue('a')).toBe(false)
    counts.publish('a', 1, 0)
    counts.publish('b', 2, 0)
    counts.expire('a', MINUTE, MINUTE)
    expect(counts.isDue('a')).toBe(true)
    expect(counts.isDue('b')).toBe(false)
  })

  it('ignores something else under the key', () => {
    stubSession(new Map([['test:a', '{"count":"3"}'], ['test:b', 'not json']]))
    const counts = countStore('test:')
    expect(counts.read('a')).toBeNull()
    expect(counts.read('b')).toBeNull()
  })
})

describe("what Hem's count was made of", () => {
  beforeEach(() => void stubSession())
  afterEach(() => vi.unstubAllGlobals())

  it('is read back from the session, and nothing else under the key is', () => {
    const basis = { inboxHref: '/inkorg', invoiceSetRows: 0, personAttestRows: 1, bookingScreen: false, other: 2 }
    stubSession(new Map([['accounted:need-basis:a', JSON.stringify(basis)], ['accounted:need-basis:b', '{}'], ['accounted:need-basis:c', 'not json'], ['accounted:need-basis:d', 'null']]))
    expect(readNeedCountBasis('a')).toEqual(basis)
    for (const company of ['b', 'c', 'd', 'none']) expect(readNeedCountBasis(company)).toBeNull()
  })
})
