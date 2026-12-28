/**
 * The settings menu puts its text keys together at run time: a section's name
 * is settings_nav.<section id>, its search words settings_nav.keywords_<section
 * id>, and the search's own rows are built the same way. No code spells those
 * keys out, so a search for unused texts takes them for unused. The name of the
 * byrå's Betalning was removed that way, and its owners read
 * "settings_nav.byra_billing" in the menu.
 *
 * The real menu is rendered in both languages, where a text that is missing
 * throws by its key (tests/i18n-render.ts).
 */
import { createElement, type ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'
import {
  SETTINGS_SECTION_PARENT,
  SETTINGS_SECTIONS_IN_AGENTS,
  settingsMessageKey,
  visibleSettingsSections,
} from '@/lib/navigation/settings-sections'
import { renderInLocale, visibleText } from '@/tests/i18n-render'

const address = vi.hoisted(() => ({ query: '' }))

vi.mock('next/navigation', () => ({
  usePathname: () => '/settings/account',
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(address.query),
}))
vi.mock('@/components/dashboard/NavLink', () => ({
  NavLink: ({ children, ...rest }: { children?: ReactNode; href: string }) => createElement('a', rest, children),
}))
vi.mock('@/contexts/CompanyContext', () => ({
  useCompany: () => ({
    company: { id: 'company-1' },
    byraTeam: { name: 'Exempelbyrån', role: 'owner' },
    role: 'owner',
    isSandbox: false,
  }),
}))
// The sections that need an extension are listed too, whatever this build has switched on.
vi.mock('@/lib/extensions/_generated/enabled-extensions', () => ({ ENABLED_EXTENSION_IDS: new Set(['mcp-server']) }))

const { SettingsRail } = await import('../SettingsRail')

const TEXTS: Record<'sv' | 'en', Record<string, string>> = { sv: sv.settings_nav, en: en.settings_nav }

const sections = (byraScope: boolean) =>
  visibleSettingsSections({ hasCompany: true, byraScope, byraRole: 'owner', hasMcpExtension: true }).map((s) => s.id)

describe.each(['sv', 'en'] as const)('the texts of the settings menu in %s', (locale) => {
  it.each([
    ['inside a company', false],
    ["in the byrå's own settings", true],
  ])('every section and search row has its name and its search words, %s', (_where, byraScope) => {
    address.query = byraScope ? 'ctx=byra' : ''
    const shown = visibleText(renderInLocale(createElement(SettingsRail, { display: 'rail' }), locale))

    // Inside a company Koppla en agent stands under Agenter, not on this menu.
    const listed = sections(byraScope).filter((id) => byraScope || !SETTINGS_SECTIONS_IN_AGENTS.has(id))
    expect(shown).toEqual(expect.arrayContaining(listed.map((id) => TEXTS[locale][settingsMessageKey(id)])))
  })

  it('every settings page has a name for its header, the pages behind Källor included', () => {
    // The header of a page without one says Inställningar (SettingsTopBar.tsx), and nothing fails.
    const pages = [...sections(false), ...sections(true), ...Object.keys(SETTINGS_SECTION_PARENT)]
    expect(pages.filter((id) => !TEXTS[locale][settingsMessageKey(id)]?.trim())).toEqual([])
  })
})
