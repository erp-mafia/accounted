/**
 * The docked support panel's state: who may open it, when a door falls back
 * to its own dialog, and that it never outlives the dock that draws it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { closeSupportDock, minimizeSupportDock, mountSupportDock, openSupportDock, supportDockState } from '../dock'

const releases: Array<() => void> = []
function mount() {
  const release = mountSupportDock()
  releases.push(release)
  return release
}

afterEach(() => {
  while (releases.length) releases.pop()?.()
  closeSupportDock()
  vi.unstubAllGlobals()
})

describe('openSupportDock', () => {
  it('answers false with no dock on the page, so the door opens its dialog', () => {
    expect(openSupportDock({}, true)).toBe(false)
    expect(supportDockState().open).toBe(false)
  })

  it('answers false on a screen with no room beside the page', () => {
    mount()
    expect(openSupportDock({}, false)).toBe(false)
    expect(supportDockState().open).toBe(false)
  })

  it('opens the dock with the subject of the door', () => {
    mount()
    expect(openSupportDock({ subject: 'Fråga från hjälpsidan' }, true)).toBe(true)
    expect(supportDockState()).toEqual({ open: true, subject: 'Fråga från hjälpsidan' })
  })

  it('leaves an open dock as it is when a second door asks', () => {
    mount()
    openSupportDock({ subject: 'first' }, true)
    const before = supportDockState()
    expect(openSupportDock({ subject: 'second' }, true)).toBe(true)
    expect(supportDockState()).toBe(before)
  })

  it('reads the room from the window when not told: md and up', () => {
    mount()
    const matchMedia = vi.fn((query: string) => ({ matches: query === '(min-width: 768px)' }))
    vi.stubGlobal('window', { matchMedia })
    expect(openSupportDock()).toBe(true)
    closeSupportDock()
    matchMedia.mockReturnValue({ matches: false })
    expect(openSupportDock()).toBe(false)
  })

  it('has no room where there is no window (the server)', () => {
    mount()
    expect(openSupportDock()).toBe(false)
  })
})

describe('minimizing', () => {
  it('folds an open dock and keeps it open with its subject', () => {
    mount()
    openSupportDock({ subject: 'Fråga från hjälpsidan' }, true)
    minimizeSupportDock()
    expect(supportDockState()).toEqual({ open: true, minimized: true, subject: 'Fråga från hjälpsidan' })
  })

  it('does nothing to a closed dock', () => {
    mount()
    minimizeSupportDock()
    expect(supportDockState()).toEqual({ open: false })
  })

  it('any door unfolds it, with the subject it had and not the new one', () => {
    mount()
    openSupportDock({ subject: 'first' }, true)
    minimizeSupportDock()
    expect(openSupportDock({ subject: 'second' }, true)).toBe(true)
    expect(supportDockState()).toEqual({ open: true, subject: 'first' })
  })

  it('a door with no room leaves it folded and opens its own dialog', () => {
    mount()
    openSupportDock({}, true)
    minimizeSupportDock()
    expect(openSupportDock({}, false)).toBe(false)
    expect(supportDockState().minimized).toBe(true)
  })

  it('closing a folded dock closes it, so the next open starts over', () => {
    mount()
    openSupportDock({ subject: 'first' }, true)
    minimizeSupportDock()
    closeSupportDock()
    expect(supportDockState()).toEqual({ open: false })
    openSupportDock({ subject: 'second' }, true)
    expect(supportDockState()).toEqual({ open: true, subject: 'second' })
  })
})

describe('closing', () => {
  it('closeSupportDock closes it', () => {
    mount()
    openSupportDock({}, true)
    closeSupportDock()
    expect(supportDockState()).toEqual({ open: false })
  })

  it('the dock leaving the page closes it, so a later page without one opens dialogs', () => {
    const release = mount()
    openSupportDock({}, true)
    release()
    releases.length = 0
    expect(supportDockState().open).toBe(false)
    expect(openSupportDock({}, true)).toBe(false)
  })

  it('a second mount (strict mode) keeps it open until the last one leaves', () => {
    const first = mount()
    mount()
    openSupportDock({}, true)
    first()
    expect(supportDockState().open).toBe(true)
  })
})
