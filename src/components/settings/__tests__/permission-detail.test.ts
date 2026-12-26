import { describe, expect, it, vi } from 'vitest'
import { createElement, type ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'
import { TooltipProvider } from '@/components/ui/info-tooltip'
import { ALL_SCOPES, type ApiKeyScope } from '@/lib/auth/scope-catalog'

// The panel asks whether the viewer may write; the permission cell reads the same either way.
vi.mock('@/lib/hooks/use-can-write', () => ({ useCanWrite: () => ({ canWrite: true }) }))

import { McpConnectionsPanel, PermissionDetail, scrollDetailByKey } from '../McpConnectionsPanel'
import type { ApiKeyRow } from '../useApiKeys'
import { grantedScopeGroups, missingScopeGroups, scopeCoverage, scopeVerb } from '../scope-labels'

const IntlProvider = NextIntlClientProvider as (
  props: Omit<ComponentProps<typeof NextIntlClientProvider>, 'children'>,
) => ReturnType<typeof NextIntlClientProvider>

function render(props: ComponentProps<typeof PermissionDetail>, locale: 'sv' | 'en' = 'sv'): string {
  return renderToStaticMarkup(
    createElement(
      IntlProvider,
      { locale, messages: locale === 'sv' ? sv : en },
      createElement(PermissionDetail, props),
    ),
  )
}

/** The text of some markup: tags removed until none is left, so a tag split around another cannot survive. */
function stripTags(html: string): string {
  let text = html
  let previous: string
  do {
    previous = text
    text = text.replace(/<[^>]+>/g, '')
  } while (text !== previous)
  return text
}

/** The text of every <li>, tags stripped. */
function items(html: string): string[] {
  return [...html.matchAll(/<li>(.*?)<\/li>/g)].map((m) => stripTags(m[1]))
}

/** The items before the missing list's heading, and those after it. */
function heldAndMissing(html: string, heading: string): { held: string[]; missing: string[] } {
  const at = html.indexOf(`>${heading}<`)
  return at < 0 ? { held: items(html), missing: [] } : { held: items(html.slice(0, at)), missing: items(html.slice(at)) }
}

/** Every catalogue scope but these. */
const allBut = (...left: ApiKeyScope[]): ApiKeyScope[] => ALL_SCOPES.filter((scope) => !left.includes(scope))

/** The permission cell of a key row in the whole connection list, tags stripped. */
function rowSummary(scopes: string[], locale: 'sv' | 'en' = 'sv'): string {
  const key: ApiKeyRow = {
    id: 'k1',
    key_prefix: 'gnubok_sk_abcd',
    name: 'Kundportal',
    scopes,
    rate_limit_rpm: 100,
    last_used_at: null,
    revoked_at: null,
    created_at: '2026-01-04T10:00:00.000Z',
    client: null,
    source: 'manual',
    is_own: true,
    owner_name: null,
    service_account: null,
  }
  const html = renderToStaticMarkup(
    createElement(
      IntlProvider,
      { locale, messages: locale === 'sv' ? sv : en, timeZone: 'Europe/Stockholm' },
      createElement(TooltipProvider, null, createElement(McpConnectionsPanel, { keys: [key], isLoading: false, onRevoke: async () => {} })),
    ),
  )
  const cell = html.match(/<span class="col-start-4 [^"]*">([\s\S]*?)<\/span><\/span>/)
  return stripTags(cell?.[1] ?? '')
}

describe('grantedScopeGroups', () => {
  it('groups held scopes in the picker order and leaves out groups with nothing held', () => {
    const groups = grantedScopeGroups(['customers:write', 'transactions:read', 'customers:read'])
    expect(groups.map((g) => g.group.domain)).toEqual(['transactions', 'customers'])
    expect(groups[1].scopes).toEqual(['customers:read', 'customers:write'])
  })

  it('counts a scope included in a broader one the key holds as held, as every door does', () => {
    const groups = grantedScopeGroups(['invoices:write', 'invoices:read'])
    expect(groups.map((g) => [g.group.domain, g.scopes])).toEqual([
      ['articles', ['articles:read']],
      ['invoices', ['invoices:read', 'invoices:draft', 'invoices:write']],
      ['dimensions', ['dimensions:read']],
    ])
  })

  it('drops a stored scope the catalogue no longer knows', () => {
    expect(grantedScopeGroups(['retired:scope'])).toEqual([])
  })
})

describe('missingScopeGroups', () => {
  it('names what a key lacks, per group, in the picker order', () => {
    const groups = missingScopeGroups(allBut('tasks:write', 'customers:write', 'customers:read'))
    expect(groups.map((g) => [g.group.domain, g.scopes])).toEqual([
      ['customers', ['customers:read', 'customers:write']],
      ['tasks', ['tasks:write']],
    ])
  })

  it('does not count a narrow scope as missing when the key holds the broader one that includes it', () => {
    // A key made before transactions:bank_invite existed: transactions:write opens its doors already.
    expect(missingScopeGroups(allBut('transactions:bank_invite', 'invoices:draft', 'dimensions:read'))).toEqual([])
    expect(missingScopeGroups(['invoices:write']).find((g) => g.group.domain === 'invoices')?.scopes).toEqual(['invoices:read'])
  })

  it('counts a narrow scope as missing when nothing includes it', () => {
    const groups = missingScopeGroups(allBut('transactions:bank_invite', 'transactions:write'))
    expect(groups.map((g) => g.scopes)).toEqual([['transactions:bank_invite', 'transactions:write']])
  })
})

describe('scopeCoverage', () => {
  it('counts the scopes a key has out of the catalogue, in agreement with what is missing', () => {
    expect(scopeCoverage(allBut('tasks:write', 'reports:read'))).toEqual({ held: ALL_SCOPES.length - 2, total: ALL_SCOPES.length })
    // reports:read also carried dimensions:read: without either, both are missing.
    expect(scopeCoverage(allBut('reports:read', 'dimensions:read', 'invoices:read', 'invoices:draft', 'invoices:write')).held).toBe(ALL_SCOPES.length - 5)
  })

  it('counts an included scope as held, and a scope the catalogue no longer knows as nothing', () => {
    expect(scopeCoverage(['invoices:write', 'retired:scope'])).toEqual({ held: 2, total: ALL_SCOPES.length })
    expect(scopeCoverage([]).held).toBe(0)
  })
})

describe('scopeVerb', () => {
  it('is the part of a scope label before ": "', () => {
    expect(scopeVerb('Skriv: skapa kunder')).toBe('Skriv')
    expect(scopeVerb('Läs')).toBe('Läs')
  })
})

describe('PermissionDetail', () => {
  it('lists each held group with its verbs', () => {
    const html = render({ scopes: ['invoices:read', 'invoices:write', 'reports:read'], source: 'manual' })
    expect(heldAndMissing(html, sv.settings_api_keys.permissions_missing).held).toEqual([
      'Artiklar: läs',
      'Fakturor: läs, utkast, skriv',
      'Dimensioner: läs',
      'Rapporter: läs',
    ])
  })

  it('then lists what the key lacks, so a key behind the catalogue shows it', () => {
    const html = render({ scopes: allBut('tasks:write', 'customers:write'), source: 'manual' })
    const { held, missing } = heldAndMissing(html, sv.settings_api_keys.permissions_missing)
    expect(missing).toEqual(['Kunder: skriv', 'Byråuppgifter: skriv'])
    expect(held).toContain('Kunder: läs')
    expect(html).toContain(sv.settings_api_keys.permissions_change_key)
  })

  it('lists nothing as missing that a broader scope the key holds includes', () => {
    const html = render({ scopes: allBut('transactions:bank_invite', 'tasks:write'), source: 'manual' })
    expect(heldAndMissing(html, sv.settings_api_keys.permissions_missing).missing).toEqual(['Byråuppgifter: skriv'])
  })

  it('shows only the hint for a key that has nothing: the summary already says it', () => {
    const html = render({ scopes: [], source: 'manual' })
    expect(items(html)).toEqual([])
    expect(html).not.toContain(sv.settings_api_keys.permissions_missing)
  })

  it('tells a key how to get other permissions: a new key, since a key cannot be edited', () => {
    const html = render({ scopes: ['reports:read'], source: 'manual' })
    expect(html).toContain(sv.settings_api_keys.permissions_change_key)
    expect(html).not.toContain(sv.settings_api_keys.permissions_change_signin)
  })

  it('tells a sign-in connection to reconnect instead', () => {
    const html = render({ scopes: ['reports:read'], source: 'signin' })
    expect(html).toContain(sv.settings_api_keys.permissions_change_signin)
  })

  it('shows only the hint when every scope is held: the summary already says it', () => {
    const html = render({ scopes: ALL_SCOPES, source: 'manual' })
    expect(items(html)).toEqual([])
    expect(html).toContain(sv.settings_api_keys.permissions_change_key)
  })

  it('counts a key whose only gaps are included scopes as holding them all', () => {
    const html = render({ scopes: allBut('transactions:bank_invite'), source: 'manual' })
    expect(items(html)).toEqual([])
  })

  it('reads in English too', () => {
    const html = render({ scopes: ['customers:read', 'customers:write'], source: 'manual' }, 'en')
    expect(heldAndMissing(html, en.settings_api_keys.permissions_missing).held).toEqual(['Customers: read, write'])
    const behind = render({ scopes: allBut('tasks:write'), source: 'manual' }, 'en')
    expect(heldAndMissing(behind, en.settings_api_keys.permissions_missing).missing).toEqual(['Firm tasks: write'])
  })
})

describe('the permission cell of a connection row', () => {
  const total = ALL_SCOPES.length

  it('says how many permissions the key has out of all there are', () => {
    expect(rowSummary(allBut('tasks:write'))).toBe(`${total - 1}/${total} behörigheter`)
    expect(rowSummary(['reports:read', 'invoices:read'])).toBe(`4/${total} behörigheter`)
    expect(rowSummary(allBut('tasks:write'), 'en')).toBe(`${total - 1}/${total} permissions`)
  })

  it('says all or none when that is what the key has', () => {
    expect(rowSummary(ALL_SCOPES)).toBe(sv.settings_api_keys.all_permissions)
    expect(rowSummary(allBut('invoices:draft'))).toBe(sv.settings_api_keys.all_permissions)
    expect(rowSummary([])).toBe(sv.settings_api_keys.no_permissions)
  })
})

describe('scrollDetailByKey', () => {
  /** A detail 600px tall in a 200px window onto it, scrolled to `top`. */
  const tall = (top = 0) => ({ scrollTop: top, scrollHeight: 600, clientHeight: 200 })

  it('scrolls an overflowing detail a line with the arrows and a screenful with Page Up and Down', () => {
    const detail = tall()
    expect(scrollDetailByKey(detail, 'ArrowDown')).toBe(true)
    expect(detail.scrollTop).toBe(40)
    expect(scrollDetailByKey(detail, 'PageDown')).toBe(true)
    expect(detail.scrollTop).toBe(200)
    expect(scrollDetailByKey(detail, 'ArrowUp')).toBe(true)
    expect(detail.scrollTop).toBe(160)
    expect(scrollDetailByKey(detail, 'PageUp')).toBe(true)
    expect(detail.scrollTop).toBe(0)
  })

  it('goes to either end with Home and End, and never past them', () => {
    const detail = tall(100)
    expect(scrollDetailByKey(detail, 'End')).toBe(true)
    expect(detail.scrollTop).toBe(400)
    expect(scrollDetailByKey(detail, 'ArrowDown')).toBe(true)
    expect(detail.scrollTop).toBe(400)
    expect(scrollDetailByKey(detail, 'Home')).toBe(true)
    expect(detail.scrollTop).toBe(0)
    expect(scrollDetailByKey(detail, 'ArrowUp')).toBe(true)
    expect(detail.scrollTop).toBe(0)
  })

  it('leaves the key to the page when the detail fits, is closed, or the key is not a scrolling one', () => {
    const fits = { scrollTop: 0, scrollHeight: 200, clientHeight: 200 }
    expect(scrollDetailByKey(fits, 'ArrowDown')).toBe(false)
    expect(fits.scrollTop).toBe(0)
    expect(scrollDetailByKey(null, 'ArrowDown')).toBe(false)
    const detail = tall(40)
    expect(scrollDetailByKey(detail, 'Tab')).toBe(false)
    expect(scrollDetailByKey(detail, 'Escape')).toBe(false)
    expect(scrollDetailByKey(detail, 'Enter')).toBe(false)
    expect(detail.scrollTop).toBe(40)
  })
})
