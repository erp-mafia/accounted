import { describe, expect, it } from 'vitest'
import {
  PANEL_PERSON_INPUT_EVENTS,
  PANEL_RESTORE_INTENT_EVENTS,
  PANEL_RESTORE_WINDOW_MS,
  createPanelScrollMemory,
  createPanelScrollSession,
  endsPanelRestore,
  panelRestoreStep,
  panelScrollKey,
  panelTopOnPageChange,
} from '../panel-scroll'

/** An address as window.location gives it. */
function at(url: string): { pathname: string; search: string } {
  const q = url.indexOf('?')
  return q === -1 ? { pathname: url, search: '' } : { pathname: url.slice(0, q), search: url.slice(q) }
}

/**
 * A tab driven the way MainContainer drives it: a page change runs after the
 * address is the new page's (Next writes history in the same commit), a
 * back or forward is noted on popstate before the page changes.
 */
function tab() {
  const session = createPanelScrollSession(createPanelScrollMemory())
  let url = '/'
  let top = 0
  const pageChange = (next: string) => {
    url = next
    top = session.pageChanged(at(next).pathname, at(url))
    return top
  }
  return {
    session,
    open: (next: string) => pageChange(next),
    scroll: (to: number) => {
      top = to
      session.scrolled(at(url), top)
    },
    /** A press or key of the person's (a link, a row, a filter, the sidebar). */
    press: () => session.acted(at(url), top),
    /** The address moves without a page change and without a scroll (a query-only push or replaceState). */
    address: (next: string) => {
      url = next
    },
    back: (to: string) => {
      url = to
      session.traversed(at(url))
      return pageChange(to)
    },
  }
}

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

describe('createPanelScrollSession', () => {
  it('returns a back to where the list stood', () => {
    const t = tab()
    t.open('/invoices')
    t.scroll(2400)
    t.press()
    t.open('/invoices/inv-1')
    t.press()
    expect(t.back('/invoices')).toBe(2400)
  })

  it('lands a link click or router.push at the top', () => {
    const t = tab()
    t.open('/invoices')
    t.scroll(2400)
    t.press()
    expect(t.open('/invoices/inv-1')).toBe(0)
  })

  it('remembers a page change that landed at the top, with no scroll event to say so', () => {
    // The review's sequence: a list left at row 60 once, then reached again
    // from the sidebar (top) and left from there.
    const t = tab()
    t.open('/invoices')
    t.scroll(2400)
    t.press()
    t.open('/invoices/inv-1')
    t.press()
    t.open('/')
    t.press()
    t.open('/invoices')
    // No scroll and no press recorded on the list this time: landing is enough.
    t.open('/invoices/inv-2')
    expect(t.back('/invoices')).toBe(0)
  })

  it('remembers where the panel stood on an address reached without a scroll (a query-only push)', () => {
    const t = tab()
    t.open('/invoices')
    t.address('/invoices?status=paid')
    t.scroll(500)
    t.press()
    t.address('/invoices')
    t.scroll(3000)
    // A filter link: the address moves, the panel stays at 3000, no scroll fires.
    t.press()
    t.address('/invoices?status=paid')
    // A row on the filtered list.
    t.press()
    t.open('/invoices/inv-9')
    expect(t.back('/invoices?status=paid')).toBe(3000)
  })

  it('remembers it when a list writes its filters into the address (replaceState)', () => {
    const t = tab()
    t.open('/supplier-invoices')
    t.address('/supplier-invoices?q=hyra')
    t.scroll(1800)
    t.press()
    // Later the same search again, typed with the panel at the top.
    t.address('/supplier-invoices')
    t.scroll(0)
    t.press()
    t.address('/supplier-invoices?q=hyra')
    t.press()
    t.open('/supplier-invoices/si-3')
    expect(t.back('/supplier-invoices?q=hyra')).toBe(0)
  })

  it('keeps a back noted for a page not shown yet while another back commits first', () => {
    const t = tab()
    t.open('/customers')
    t.scroll(1500)
    t.press()
    t.open('/customers/c-1')
    t.press()
    t.open('/customers/c-1/invoices')
    t.press()
    // Two fast backs: the browser stands on /customers when /customers/c-1 commits.
    t.session.traversed(at('/customers/c-1'))
    t.session.traversed(at('/customers'))
    expect(t.session.pageChanged('/customers/c-1', at('/customers'))).toBe(0)
    expect(t.session.pageChanged('/customers', at('/customers'))).toBe(1500)
  })

  it('lets a back noted on one page never restore a later forward to another', () => {
    const t = tab()
    t.open('/settings/company')
    t.scroll(600)
    t.press()
    // A back that stays on the page (a hash): noted, no page change.
    t.session.traversed(at('/settings/company'))
    expect(t.open('/invoices')).toBe(0)
    expect(t.open('/settings/company')).toBe(0)
  })

  it("writes down on the person's press and key", () => {
    expect([...PANEL_PERSON_INPUT_EVENTS].sort()).toEqual(['keydown', 'pointerdown'])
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
