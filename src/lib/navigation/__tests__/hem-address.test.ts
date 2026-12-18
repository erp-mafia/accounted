import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { parseHemView } from '@/components/dashboard/need-model'
import { resolveNavPlace } from '@/components/dashboard/nav-v3'
import { HEM_HREF, menuAddress } from '../hem-address'

describe('menuAddress', () => {
  it("leads Hem's row to Hem itself, not to the front door that may open another start page", () => {
    expect(menuAddress('/')).toBe(HEM_HREF)
  })

  it('leaves every other row alone, also the other views of Hem', () => {
    expect(menuAddress('/kpi')).toBe('/kpi')
    expect(menuAddress('/?vy=gjort')).toBe('/?vy=gjort')
  })
})

describe('HEM_HREF', () => {
  const [pathname, query] = HEM_HREF.split('?')

  it('shows the Hem view', () => {
    expect(parseHemView(new URLSearchParams(query).get('vy') ?? undefined)).toBe('hem')
  })

  it("lights Hem's row, as the bare address does", () => {
    expect(resolveNavPlace(pathname, query)).toEqual(resolveNavPlace('/', ''))
  })
})

describe('the links that mean Hem', () => {
  const read = (file: string) => fs.readFileSync(path.resolve(process.cwd(), 'src', file), 'utf8')

  it('the menu and the command palette follow a row through menuAddress', () => {
    expect(read('components/dashboard/NavLink.tsx')).toMatch(/menuAddress\(/)
    expect(read('components/common/CommandPalette.tsx')).toMatch(/router\.push\(menuAddress\(href\)\)/)
  })
})
