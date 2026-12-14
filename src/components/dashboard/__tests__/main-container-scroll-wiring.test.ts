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
  it('drives one panel scroll session per container', () => {
    expect(source).toContain('const [scrollSession] = useState(() => createPanelScrollSession())')
  })

  it('writes down the panel offset on its scroll, outside a restore', () => {
    expect(source).toContain("main.addEventListener('scroll', onScroll, { passive: true })")
    expect(source).toContain('if (!restoringRef.current) scrollSession.scrolled(window.location, main.scrollTop)')
  })

  it("writes it down on each press and key of the person's, anywhere in the window", () => {
    expect(source).toContain('const onPersonInput = () => scrollSession.acted(window.location, main.scrollTop)')
    expect(source).toContain('window.addEventListener(type, onPersonInput, { capture: true, passive: true })')
    expect(source).toContain('window.removeEventListener(type, onPersonInput, true)')
  })

  it('notes a back or forward on popstate', () => {
    expect(source).toContain("window.addEventListener('popstate', onPopState)")
    expect(source).toContain('const onPopState = () => scrollSession.traversed(window.location)')
  })

  it('asks the session where a page change goes, and goes to the top otherwise, as before', () => {
    expect(source).toContain('const top = scrollSession.pageChanged(pathname, window.location)')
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
