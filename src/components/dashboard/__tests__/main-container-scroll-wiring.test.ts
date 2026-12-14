import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Back from a record lands where the list stood: MainContainer wires the
 * page panel to lib/navigation/panel-scroll.ts (the decisions are tested
 * there). A link click still lands at the top.
 */
const source = readFileSync(path.resolve(__dirname, '../MainContainer.tsx'), 'utf8')

describe('MainContainer panel scroll wiring', () => {
  it('remembers the panel offset per history entry while the person scrolls', () => {
    expect(source).toContain("main.addEventListener('scroll', onScroll, { passive: true })")
    expect(source).toContain('panelScrollMemory.save(panelScrollKey(window.location), main.scrollTop)')
  })

  it('reads the offset of the entry a back or forward goes to on popstate', () => {
    expect(source).toContain("window.addEventListener('popstate', onPopState)")
    expect(source).toContain('top: panelScrollMemory.saved(panelScrollKey(window.location))')
  })

  it('goes to the top on every other page change, as before', () => {
    expect(source).toContain('const top = panelTopOnPageChange(pathname, traversalRef.current)')
    expect(source).toContain('main.scrollTo(0, 0)')
  })

  it('tries again as the page grows and stops when the person takes over', () => {
    expect(source).toContain('new ResizeObserver(')
    expect(source).toContain('observer.observe(content)')
    expect(source).toContain('if (endsPanelRestore(event)) stop()')
    expect(source).toContain('window.removeEventListener(type, onIntent, true)')
  })

  it('watches the page itself, in both containers', () => {
    expect(source.match(/ref=\{contentRef\}/g)?.length).toBe(2)
  })
})
