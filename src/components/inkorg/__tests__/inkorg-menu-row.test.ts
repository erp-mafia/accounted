import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

/**
 * The menu's Inkommande row, clicked while Inkommande is showing, shows the
 * list in the view the row's address names, as arriving from another page
 * does. NavLink answers that click with a refresh (or a navigation when only
 * the query differs) and Next keeps the page mounted, so without this a
 * document opened in the focus view stayed open under the row.
 */
const PAGE_SRC = fs.readFileSync(path.resolve(__dirname, '../InkorgPage.tsx'), 'utf8')

describe("Inkommande hears the menu's click on its own row", () => {
  const start = PAGE_SRC.indexOf('useNavClickTo(INKORG_HREF, (href) => {')
  const handler = PAGE_SRC.slice(start, PAGE_SRC.indexOf('})', start))

  it('listens on its own address', () => {
    expect(start).toBeGreaterThan(-1)
    expect(PAGE_SRC).toContain("import { useNavClickTo } from '@/components/dashboard/nav-click'")
  })

  it('opens the view the row names, which closes an open document', () => {
    expect(handler).toContain('chooseView(parseViewKey(new URL(href, window.location.origin).searchParams.get(INKORG_VIEW_QUERY)))')
    const chooseView = PAGE_SRC.slice(PAGE_SRC.indexOf('const chooseView = useCallback('), start)
    expect(chooseView).toContain('setFocusId(null)')
  })

  it('forgets a document asked for and the way back to Att bokföra, as a fresh visit has neither', () => {
    expect(handler).toContain('wantedFocus.current = null')
    expect(handler).toContain('setReturnTo(null)')
    expect(PAGE_SRC).toContain('const [returnTo, setReturnTo] = useState(')
  })

  it('starts at the top of the list', () => {
    expect(handler).toContain('scrollContentTop()')
  })
})
