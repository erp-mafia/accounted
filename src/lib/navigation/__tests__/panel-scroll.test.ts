import { describe, expect, it } from 'vitest'
import {
  PANEL_RESTORE_INTENT_EVENTS,
  PANEL_RESTORE_WINDOW_MS,
  createPanelScrollMemory,
  endsPanelRestore,
  panelRestoreStep,
  panelScrollKey,
  panelTopOnPageChange,
} from '../panel-scroll'

describe('panelScrollKey', () => {
  it('is the path and the query, not the hash', () => {
    expect(panelScrollKey({ pathname: '/invoices', search: '' })).toBe('/invoices')
    expect(panelScrollKey({ pathname: '/invoices', search: '?status=unpaid&page=2' })).toBe('/invoices?status=unpaid&page=2')
    // A Location carries a hash too; it is left out.
    expect(panelScrollKey({ pathname: '/settings', search: '', hash: '#moms' } as Location)).toBe('/settings')
  })

  it('tells two views of the same list apart', () => {
    expect(panelScrollKey({ pathname: '/invoices', search: '?status=paid' })).not.toBe(
      panelScrollKey({ pathname: '/invoices', search: '?status=unpaid' }),
    )
  })
})

describe('createPanelScrollMemory', () => {
  it('answers the offset an entry was last left at', () => {
    const memory = createPanelScrollMemory()
    memory.save('/invoices', 1200)
    memory.save('/invoices', 2400)
    memory.save('/customers', 300)
    expect(memory.saved('/invoices')).toBe(2400)
    expect(memory.saved('/customers')).toBe(300)
  })

  it('answers null for an entry never seen', () => {
    expect(createPanelScrollMemory().saved('/suppliers')).toBeNull()
  })

  it('never keeps a negative offset (an elastic overscroll)', () => {
    const memory = createPanelScrollMemory()
    memory.save('/invoices', -40)
    expect(memory.saved('/invoices')).toBe(0)
  })

  it('drops the entry used longest ago beyond its limit', () => {
    const memory = createPanelScrollMemory(2)
    memory.save('/a', 10)
    memory.save('/b', 20)
    // Using /a again makes /b the oldest.
    memory.save('/a', 11)
    memory.save('/c', 30)
    expect(memory.saved('/a')).toBe(11)
    expect(memory.saved('/b')).toBeNull()
    expect(memory.saved('/c')).toBe(30)
  })
})

describe('panelTopOnPageChange', () => {
  it('lands at the top on a link click or router.push (no traversal noted)', () => {
    expect(panelTopOnPageChange('/invoices/inv-1', null)).toBe(0)
  })

  it('returns a back or forward to the offset its entry had', () => {
    expect(panelTopOnPageChange('/invoices', { pathname: '/invoices', top: 2400 })).toBe(2400)
  })

  it('lands at the top for an entry with no offset seen', () => {
    expect(panelTopOnPageChange('/invoices', { pathname: '/invoices', top: null })).toBe(0)
  })

  it('lets a traversal count only for the page it went to', () => {
    // A back that stayed on /settings (a hash), then a link to /invoices.
    expect(panelTopOnPageChange('/invoices', { pathname: '/settings', top: 800 })).toBe(0)
  })
})

describe('panelRestoreStep', () => {
  it('scrolls to the offset and stops when the page is tall enough', () => {
    expect(panelRestoreStep(2400, 5000, 0)).toEqual({ top: 2400, done: true })
    expect(panelRestoreStep(2400, 2400, 0)).toEqual({ top: 2400, done: true })
  })

  it('takes a fractional offset on a scaled screen as reached', () => {
    expect(panelRestoreStep(2400.5, 2400, 0)).toEqual({ top: 2400.5, done: true })
  })

  it('goes as far as a page still filling in allows, and tries again', () => {
    expect(panelRestoreStep(2400, 900, 120)).toEqual({ top: 900, done: false })
    expect(panelRestoreStep(2400, 0, 120)).toEqual({ top: 0, done: false })
    expect(panelRestoreStep(2400, -5, 120)).toEqual({ top: 0, done: false })
  })

  it('stops as close as it got once the window has passed', () => {
    expect(panelRestoreStep(2400, 900, PANEL_RESTORE_WINDOW_MS)).toEqual({ top: 900, done: true })
    expect(panelRestoreStep(2400, 900, PANEL_RESTORE_WINDOW_MS - 1)).toEqual({ top: 900, done: false })
  })

  it('tries for about two seconds', () => {
    expect(PANEL_RESTORE_WINDOW_MS).toBe(2000)
  })
})

describe('endsPanelRestore', () => {
  it('ends at the first vertical wheel, touch, press or key', () => {
    expect(endsPanelRestore({ type: 'wheel', deltaX: 0, deltaY: 40 })).toBe(true)
    expect(endsPanelRestore({ type: 'wheel', deltaX: 2, deltaY: -40 })).toBe(true)
    expect(endsPanelRestore({ type: 'touchstart' })).toBe(true)
    expect(endsPanelRestore({ type: 'pointerdown' })).toBe(true)
    expect(endsPanelRestore({ type: 'keydown', key: 'ArrowDown' })).toBe(true)
    expect(endsPanelRestore({ type: 'keydown', key: 'PageUp' })).toBe(true)
    expect(endsPanelRestore({ type: 'keydown', key: ' ' })).toBe(true)
    expect(endsPanelRestore({ type: 'keydown', key: 'Tab' })).toBe(true)
  })

  it('does not end at a horizontal wheel (the tail of a trackpad swipe back) or a lone modifier', () => {
    expect(endsPanelRestore({ type: 'wheel', deltaX: -60, deltaY: 3 })).toBe(false)
    expect(endsPanelRestore({ type: 'wheel', deltaX: 0, deltaY: 0 })).toBe(false)
    expect(endsPanelRestore({ type: 'keydown', key: 'Shift' })).toBe(false)
    expect(endsPanelRestore({ type: 'keydown', key: 'Meta' })).toBe(false)
  })

  it('listens for exactly the events it judges', () => {
    expect([...PANEL_RESTORE_INTENT_EVENTS].sort()).toEqual(['keydown', 'pointerdown', 'touchstart', 'wheel'])
    expect(endsPanelRestore({ type: 'scroll' })).toBe(false)
  })
})
