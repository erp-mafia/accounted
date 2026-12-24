/**
 * The byrå cockpit's one column, as the source wires it. The cockpit is one
 * area, so its pages are rows on the rail and no sidebar stands beside them;
 * settings, whose sections need a list, is the one cockpit page with a
 * sidebar. What the sidebar carried (a byrå's own logo, the person's menu)
 * is on the rail there, on every cockpit page, and never drawn twice.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { NAV_V3_AREAS, areaItems, gateAreas, resolveNavPlace } from '../nav-v3'

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')

describe('the cockpit on the rail', () => {
  const nav = read('src/components/dashboard/DashboardNav.tsx')
  const rail = read('src/components/dashboard/ShellRail.tsx')

  it('lists the pages of the Byrå area, from the same tree as every menu', () => {
    expect(nav).toContain('byraArea.groups.map((group) => group.items.map(railRow))')
    // A gated or coming page is inert on the rail by the test that greys it in a sidebar.
    expect(nav).toContain('href: rowOpens(item) ? item.href : null,')
  })

  it('shows no row for Automationer while every automation is still coming, and keeps its page', () => {
    const shown = gateAreas(NAV_V3_AREAS, (item) => !item.hidden).find((area) => area.id === 'byra')!
    expect(areaItems(shown).map((item) => item.href)).toEqual(['/byra', '/clients', '/byra/activity', '/byra/access', '/byra/tasks', '/byra/time', '/byra/kpi'])
    // The gate every menu asks (the rail, the phone, the palette, the assistant's map) drops a hidden row.
    expect(read('src/lib/navigation/nav-gates.ts')).toContain('if (item.hidden) return false')
    expect(read('src/app/(dashboard)/byra/automations/page.tsx')).toContain("t('automations_title')")
  })

  it('lights the page the address belongs to', () => {
    const byra = NAV_V3_AREAS.find((area) => area.id === 'byra')!
    for (const item of areaItems(byra)) {
      expect(resolveNavPlace(item.href, new URLSearchParams())).toEqual({ area: 'byra', href: item.href })
    }
    expect(nav).toContain('active: isActive(item.href),\n  })')
  })

  it('has a sidebar beside it on the settings pages only, and the row that hides one only there', () => {
    expect(nav).toContain('const hasAreaSidebar = !cockpitMode || onSettings')
    expect(nav).toContain('{hasAreaSidebar && (\n            <AreaSidebar')
    expect(nav).toMatch(/sidebarToggle=\{\s*hasAreaSidebar\s*\?/)
  })

  it('starts the page at the rail for the overlays too', () => {
    expect(nav).toContain('useNoSidebarWidth(!hasAreaSidebar || sideMenu.hidden)')
  })

  it("carries the byrå's logo and the person's menu, which the cockpit's sidebar then leaves out", () => {
    expect(nav).toMatch(/cockpitMode && brand\?\.logoUrl \? \(\s*<div className="[^"]*bg-background[^"]*">\{brandMark\}/)
    expect(nav).toContain('brand={cockpitMode ? undefined : brandMark}')
    expect(nav).toMatch(/cockpitMode \? \(\s*<UserMenu compact [^>]*cockpitMode /)
    expect(nav).toMatch(/userBlock=\{\s*cockpitMode \? null : \(/)
    // Logo first, then search; the person last, under the foot.
    const brand = rail.indexOf('{brand && ')
    const search = rail.indexOf('onClick={onSearch}')
    const foot = rail.indexOf('{foot.length > 0 &&')
    const user = rail.indexOf('{user && ')
    expect(brand).toBeGreaterThan(-1)
    expect(search).toBeGreaterThan(brand)
    expect(user).toBeGreaterThan(foot)
  })

  it('puts three pages in the phone bar, as a company has, and every page under Mer', () => {
    const listed = /const PHONE_BAR_COCKPIT_PAGES: readonly string\[\] = \[([^\]]+)\]/.exec(nav)![1]
    const pages = listed.split(',').map((href) => href.trim().replaceAll("'", ''))
    expect(pages).toEqual(['/byra', '/clients', '/byra/tasks'])
    // Each is a page the cockpit has and shows.
    const shown = areaItems(gateAreas(NAV_V3_AREAS, (item) => !item.hidden).find((area) => area.id === 'byra')!).map((item) => item.href)
    expect(shown).toEqual(expect.arrayContaining(pages))
    expect(nav).toContain('.filter((item) => PHONE_BAR_COCKPIT_PAGES.includes(item.href))')
    // "Mer" lists the area whole, with no such filter.
    expect(nav).toContain(".filter((area) => area.id !== 'settings' && (area.id !== 'byra' || cockpitMode))")
  })

  it('leaves adding a client to the client list and the person menu', () => {
    expect(read('src/app/(dashboard)/clients/page.tsx')).toContain('<AddClientButton />')
    expect(read('src/components/dashboard/UserMenu.tsx')).toContain("{tClients('new_client_company')}")
  })
})
