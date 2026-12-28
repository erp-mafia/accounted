import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { asksForMoreYears, moreYearsHref } from '../more-years-link'

const paramsOf = (href: string) => new URL(href, 'https://app.example.test').searchParams

describe('the link to the next run of a longer move', () => {
  it('opens the move for the system the years came from, and is read back as asking for more years', () => {
    const params = paramsOf(moreYearsHref('fortnox'))
    expect(params.get('mode')).toBe('migration')
    expect(params.get('provider')).toBe('fortnox')
    expect(asksForMoreYears(params)).toBe(true)
  })

  it('no other link to the import page asks for more years', () => {
    for (const href of ['/import', '/import?mode=migration', '/import?mode=migration&provider=fortnox', '/import?mode=sie&more_years=1']) {
      expect(asksForMoreYears(paramsOf(href)), href).toBe(false)
    }
  })
})

describe('on the import page', () => {
  const page = readFileSync(join(__dirname, '../../../app/(dashboard)/import/page.tsx'), 'utf8')
  const workspace = readFileSync(join(__dirname, '../../../components/extensions/general/ArcimMigrationWorkspace.tsx'), 'utf8')

  it('the wizard is told, and going back to the choices drops it from the address', () => {
    expect(page).toContain('moreYears={asksForMoreYears(searchParams)}')
    expect(page).toMatch(/DEEP_LINK_MODE_PARAMS = \[[^\]]*MORE_YEARS_PARAM/)
  })

  it('only that link starts the re-run by itself, on a live connection with a completed import', () => {
    const effect = workspace.slice(workspace.indexOf('const rerun = '), workspace.indexOf('void handleSelectProvider(provider.id)'))
    expect(effect).toMatch(/^const rerun = moreYears && connectionStatus\?\.hasCompletedSieImport/)
    expect(effect).toContain('consent.provider === provider.id && consent.status === 1')
    expect(effect).toContain('void handleResync(rerun.provider, rerun.id)')
    // Every other deep link still stops at the list, where Hämta underlag is (PH 245).
    expect(effect).toMatch(/connectionStatus\.consents\.some\([\s\S]*?preselectedRef\.current = true\n      return/)
  })
})
