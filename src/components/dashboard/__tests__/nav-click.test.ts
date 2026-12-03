import { describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { announceNavClick, subscribeNavClick } from '../nav-click'

describe('a menu click, told to the page it leads to', () => {
  it('reaches a page listening on the link path, with the href as clicked', () => {
    const heard = vi.fn()
    const stop = subscribeNavClick('/inkorg', heard)
    announceNavClick('/inkorg')
    announceNavClick('/inkorg?view=missing')
    stop()
    expect(heard.mock.calls).toEqual([['/inkorg'], ['/inkorg?view=missing']])
  })

  it('passes by a page on another path', () => {
    const heard = vi.fn()
    const stop = subscribeNavClick('/inkorg', heard)
    announceNavClick('/')
    announceNavClick('/inkorgen')
    announceNavClick('/e/general/invoice-inbox')
    stop()
    expect(heard).not.toHaveBeenCalled()
  })

  it('no longer reaches a page that stopped listening', () => {
    const heard = vi.fn()
    subscribeNavClick('/inkorg', heard)()
    announceNavClick('/inkorg')
    expect(heard).not.toHaveBeenCalled()
  })
})

describe('NavLink tells the page every plain click', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '..', 'NavLink.tsx'), 'utf8')

  it('after the new-tab checks, with the address read before the page answers', () => {
    const target = source.indexOf("rest.target !== '_self'")
    const read = source.indexOf('const currentPage = isCurrentPageHref(href, window.location.pathname, window.location.search)')
    const announce = source.indexOf('announceNavClick(href)')
    const refresh = source.indexOf('router.refresh()')
    expect(target).toBeGreaterThan(-1)
    expect(read).toBeGreaterThan(target)
    expect(announce).toBeGreaterThan(read)
    expect(refresh).toBeGreaterThan(announce)
    expect(source).toMatch(/if \(!currentPage\) return/)
  })
})
