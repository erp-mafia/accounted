import { afterEach, describe, expect, it, vi } from 'vitest'
import { forgetTypedPersonalNumber, forgetTypedPersonalNumbers, keepTypedPersonalNumber, recallTypedPersonalNumber } from '../typed-personal-number'

const NUMBER = '199001012385'

/** This tab's session storage, or a browser that blocks it. */
function storage(blocked = false): Map<string, string> {
  const kept = new Map<string, string>()
  vi.stubGlobal('window', {
    get sessionStorage() {
      if (blocked) throw new Error('SecurityError')
      return {
        get length() {
          return kept.size
        },
        key: (i: number) => [...kept.keys()][i] ?? null,
        getItem: (key: string) => kept.get(key) ?? null,
        setItem: (key: string, value: string) => kept.set(key, value),
        removeItem: (key: string) => kept.delete(key),
      }
    },
  })
  return kept
}

afterEach(() => vi.unstubAllGlobals())

describe('the number typed before the person signs on the page of the bank', () => {
  it('is there on the way back, for that signing alone, until it is read', () => {
    storage()
    keepTypedPersonalNumber('0d1d0000-0000-4000-8000-000000000001', NUMBER)

    expect(recallTypedPersonalNumber('0d1d0000-0000-4000-8000-000000000001')).toBe(NUMBER)
    expect(recallTypedPersonalNumber('0d1d0001-0000-4000-8000-000000000001')).toBeNull()

    forgetTypedPersonalNumber('0d1d0000-0000-4000-8000-000000000001')
    expect(recallTypedPersonalNumber('0d1d0000-0000-4000-8000-000000000001')).toBeNull()
  })

  it('is kept without the token of the link it was typed on, and not at all when nothing was typed', () => {
    const kept = storage()
    keepTypedPersonalNumber('abcdefgh-the-rest-is-secret', NUMBER)
    keepTypedPersonalNumber('another-link', null)

    expect([...kept.keys()]).toEqual(['betala:pn:abcdefgh'])
  })

  it('stays behind for no signing that was left, and nothing else of the tab goes with it', () => {
    const kept = storage()
    keepTypedPersonalNumber('batch-1-left', NUMBER)
    keepTypedPersonalNumber('batch-2-left', NUMBER)
    kept.set('something:else', 'kept')

    forgetTypedPersonalNumbers()

    expect([...kept.keys()]).toEqual(['something:else'])
  })

  it('is typed again where the browser keeps nothing', () => {
    storage(true)
    keepTypedPersonalNumber('batch-1', NUMBER)
    forgetTypedPersonalNumber('batch-1')
    forgetTypedPersonalNumbers()
    expect(recallTypedPersonalNumber('batch-1')).toBeNull()
  })
})
