/**
 * The area sidebar hidden by the person (Dölj menyn on the rail), as the
 * source wires it. The rail stays and holds the one button that hides and
 * shows the sidebar; the sidebar stays in the page, only not drawn; the
 * overlays that start where the page starts follow its width; settings,
 * whose sections are the sidebar, gets its section picker back; and every
 * shell is handed the stored choice, so a hidden sidebar is never drawn on
 * first paint and then pulled away.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
const count = (source: string, snippet: string) => source.split(snippet).length - 1

describe('the row on the rail', () => {
  const rail = read('src/components/dashboard/ShellRail.tsx')
  const nav = read('src/components/dashboard/DashboardNav.tsx')

  it('is a disclosure of the sidebar, named for what a press does', () => {
    expect(rail).toContain('<span className={RAIL_LABEL_CLASS}>{sidebarToggle.label}</span>')
    expect(rail).toContain('aria-expanded={!sidebarToggle.hidden}')
    expect(rail).toContain('aria-controls={sidebarToggle.controls}')
    expect(nav).toContain("label: tNav(sideMenu.hidden ? 'v3_menu_show' : 'v3_menu_hide')")
    expect(nav).toContain('controls: AREA_SIDEBAR_ID')
  })

  it('sits under the foot, where it is in view in both states', () => {
    const foot = rail.indexOf('{foot.length > 0 &&')
    const toggle = rail.indexOf('{sidebarToggle && (')
    expect(foot).toBeGreaterThan(-1)
    expect(toggle).toBeGreaterThan(foot)
  })

  it('has a name in both languages', () => {
    for (const locale of ['sv', 'en']) {
      const messages = JSON.parse(read(`src/messages/${locale}.json`)) as { nav: Record<string, string> }
      expect(messages.nav.v3_menu_hide).toBeTruthy()
      expect(messages.nav.v3_menu_show).toBeTruthy()
    }
  })
})

describe('the hidden sidebar', () => {
  const sidebar = read('src/components/dashboard/AreaSidebar.tsx')
  const hook = read('src/components/dashboard/use-nav-side-hidden.ts')
  const sheet = read('src/components/agent/AgentSheet.tsx')

  it('stays in the page with the id the button names, and is drawn from md only while shown', () => {
    expect(sidebar).toContain('id={AREA_SIDEBAR_ID}')
    expect(sidebar).toContain("!hidden && 'md:flex'")
    expect(sidebar).not.toMatch(/border-r-hairline md:flex"/)
  })

  it('has no width on the document, so --nav-w is the rail alone for the overlays', () => {
    expect(hook).toContain("root.style.setProperty('--side-w', '0px')")
    expect(hook).toContain("root.style.removeProperty('--side-w')")
  })

  it('moves the assistant panel clamp too: it watches the document style as well as the shell', () => {
    expect(sheet).toContain("mo.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] })")
  })

  it('is stored under a key of its own, never the retired nav_collapsed of the old sidebar', () => {
    expect(hook).toContain('saveUiState({ nav_side_hidden })')
    expect(hook).not.toContain('nav_collapsed')
  })
})

describe('settings with the sidebar hidden', () => {
  it('draws its section picker on a wide screen too', () => {
    const shell = read('src/components/settings/SettingsShell.tsx')
    expect(shell).toContain('const sideHidden = useIsNavSideHidden()')
    expect(shell).toContain("<div className={sideHidden ? undefined : 'md:hidden'}>")
  })

  it('reads the choice from the shell around the page', () => {
    const nav = read('src/components/dashboard/DashboardNav.tsx')
    expect(nav).toContain('<NavSideHiddenContext value={sideMenu.hidden}>{children}</NavSideHiddenContext>')
  })
})

describe('the stored choice reaches every shell', () => {
  it('each shell the dashboard layout renders is handed it', () => {
    const layout = read('src/app/(dashboard)/layout.tsx')
    const shells = count(layout, '<DashboardNav\n')
    expect(shells).toBeGreaterThan(0)
    expect(count(layout, 'navSideHidden={navSideHidden}')).toBe(shells)
    expect(layout).toContain('.nav_side_hidden === true')
  })
})
