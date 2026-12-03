import { describe, expect, it } from 'vitest'
import { resolveWalkKey, walkKeyLegend, type WalkKeyContext, type WalkKeyPress } from '../review-walk-keys'

const press = (key: string, extra: Partial<WalkKeyPress> = {}): WalkKeyPress => ({
  key,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  defaultPrevented: false,
  ...extra,
})

const open: WalkKeyContext = {
  overlayOpen: false,
  typing: false,
  onControl: false,
  hasNext: true,
  hasPrevious: true,
  canApprove: true,
  canReject: true,
  books: true,
}

describe('resolveWalkKey', () => {
  it('steps on with j or the right arrow, back with k or the left arrow', () => {
    expect(resolveWalkKey(press('j'), open)).toBe('next')
    expect(resolveWalkKey(press('ArrowRight'), open)).toBe('next')
    expect(resolveWalkKey(press('k'), open)).toBe('previous')
    expect(resolveWalkKey(press('ArrowLeft'), open)).toBe('previous')
  })

  it('does not step past either end', () => {
    expect(resolveWalkKey(press('j'), { ...open, hasNext: false })).toBeNull()
    expect(resolveWalkKey(press('k'), { ...open, hasPrevious: false })).toBeNull()
  })

  it('approves on Enter only when the primary may be pressed', () => {
    expect(resolveWalkKey(press('Enter'), open)).toBe('approve')
    expect(resolveWalkKey(press('Enter'), { ...open, canApprove: false })).toBeNull()
  })

  it('ignores a held Enter, so its repeats cannot make the second press of a proposal that cannot be undone', () => {
    expect(resolveWalkKey(press('Enter', { repeat: true }), open)).toBeNull()
    expect(resolveWalkKey(press('Enter', { repeat: false }), open)).toBe('approve')
  })

  it('leaves Enter to a focused button, link or file', () => {
    expect(resolveWalkKey(press('Enter'), { ...open, onControl: true })).toBeNull()
    // The letter keys still act there: only Enter is the control's own.
    expect(resolveWalkKey(press('x'), { ...open, onControl: true })).toBe('reject')
    expect(resolveWalkKey(press('j'), { ...open, onControl: true })).toBe('next')
  })

  it('opens the reasons with x, and with e for a proposal that books', () => {
    expect(resolveWalkKey(press('x'), open)).toBe('reject')
    expect(resolveWalkKey(press('e'), open)).toBe('wrong_account')
    expect(resolveWalkKey(press('e'), { ...open, books: false })).toBeNull()
    expect(resolveWalkKey(press('x'), { ...open, books: false })).toBe('reject')
  })

  it('rejects nothing when the person may not', () => {
    const locked = { ...open, canReject: false }
    expect(resolveWalkKey(press('x'), locked)).toBeNull()
    expect(resolveWalkKey(press('e'), locked)).toBeNull()
  })

  it('leaves for the list on Escape', () => {
    expect(resolveWalkKey(press('Escape'), open)).toBe('leave')
  })

  it('acts on nothing while a modifier is held', () => {
    for (const modifier of ['metaKey', 'ctrlKey', 'altKey'] as const) {
      for (const key of ['j', 'k', 'Enter', 'e', 'x', 'Escape']) {
        expect(resolveWalkKey(press(key, { [modifier]: true }), open)).toBeNull()
      }
    }
  })

  it('acts on nothing while typing, while an overlay is open, or once handled', () => {
    for (const key of ['j', 'ArrowLeft', 'Enter', 'e', 'x', 'Escape']) {
      expect(resolveWalkKey(press(key), { ...open, typing: true })).toBeNull()
      expect(resolveWalkKey(press(key), { ...open, overlayOpen: true })).toBeNull()
      expect(resolveWalkKey(press(key, { defaultPrevented: true }), open)).toBeNull()
    }
  })

  it('ignores the capital letters, as the walk always has (Shift is no shortcut)', () => {
    expect(resolveWalkKey(press('J'), open)).toBeNull()
    expect(resolveWalkKey(press('X'), open)).toBeNull()
    expect(resolveWalkKey(press('E'), open)).toBeNull()
  })

  it('ignores every other key', () => {
    expect(resolveWalkKey(press('a'), open)).toBeNull()
    expect(resolveWalkKey(press(' '), open)).toBeNull()
  })
})

describe('walkKeyLegend', () => {
  it('names every key that works, in order', () => {
    expect(walkKeyLegend({ several: true, canWrite: true, books: true })).toEqual([
      { keys: ['J', 'K'], action: 'browse' },
      { keys: ['⏎'], action: 'approve' },
      { keys: ['E'], action: 'wrong_account' },
      { keys: ['X'], action: 'reject' },
    ])
  })

  it('leaves out the account key for a proposal that books nothing', () => {
    expect(walkKeyLegend({ several: true, canWrite: true, books: false }).map((entry) => entry.action)).toEqual([
      'browse',
      'approve',
      'reject',
    ])
  })

  it('names only browsing for a read-only member', () => {
    expect(walkKeyLegend({ several: true, canWrite: false, books: true }).map((entry) => entry.action)).toEqual(['browse'])
  })

  it('leaves out browsing when there is one proposal', () => {
    expect(walkKeyLegend({ several: false, canWrite: true, books: true }).map((entry) => entry.action)).toEqual([
      'approve',
      'wrong_account',
      'reject',
    ])
    expect(walkKeyLegend({ several: false, canWrite: false, books: true })).toEqual([])
  })
})
