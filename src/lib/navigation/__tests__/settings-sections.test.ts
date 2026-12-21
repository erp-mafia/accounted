import { describe, it, expect } from 'vitest'
import {
  byraSettingsEntry,
  BYRA_SETTINGS_GROUP_ORDER,
  BYRA_SETTINGS_HREF,
  BYRA_SIGNUP_ACCESS_HREF,
  BYRA_TEMPLATES_HREF,
  SETTINGS_GROUP_ORDER,
  SETTINGS_SECTION_PARENT,
  SETTINGS_SECTIONS_IN_AGENTS,
  settingsGroupOrder,
  settingsMessageKey,
  visibleSettingsSections,
} from '../settings-sections'

const ids = (scope: Parameters<typeof visibleSettingsSections>[0]) => visibleSettingsSections(scope).map((s) => s.id)

describe('visibleSettingsSections', () => {
  it('inside a company: every company section, API only with the MCP extension, no byrå sections', () => {
    const scope = { hasCompany: true, byraScope: false, byraRole: null, hasMcpExtension: false }
    expect(ids(scope)).toEqual([
      'account',
      'security',
      'company',
      'anpassa',
      'members',
      'billing',
      'bookkeeping',
      'fiscal-years',
      'tax',
      'salary',
      'templates',
      'invoicing',
      'sending',
      'collections',
      'attest',
      'ways-in',
      'data-sharing',
    ])
    expect(ids({ ...scope, hasMcpExtension: true })).toContain('api')
  })

  it('has no Kopplingar row: Källor holds every connection, and the old address is one of its pages', () => {
    const scope = { hasCompany: true, byraScope: false, byraRole: null, hasMcpExtension: true }
    expect(ids(scope)).not.toContain('connections')
    expect(SETTINGS_SECTION_PARENT.connections).toBe('ways-in')
    for (const page of ['banking', 'bank-payments', 'skatteverket', 'peppol', 'whatsapp', 'pos', 'spend', 'payment-feeds']) {
      expect(SETTINGS_SECTION_PARENT[page], page).toBe('ways-in')
    }
  })

  it('in byrå scope: the byrå\'s own sections and the person\'s, brand and billing for owners and admins', () => {
    const member = { hasCompany: true, byraScope: true, byraRole: 'member' as const, hasMcpExtension: true }
    expect(ids(member)).toEqual(['account', 'security', 'team', 'byra-templates', 'api'])
    expect(ids({ ...member, byraRole: 'owner' })).toEqual(['account', 'security', 'team', 'brand', 'byra-templates', 'api'])
    // Betalning shows while the page has something to show, as the layout read it, for owners and admins only.
    expect(ids({ ...member, byraRole: 'admin', byraBillingOpen: true })).toEqual([
      'account',
      'security',
      'team',
      'brand',
      'byra-templates',
      'byra-billing',
      'api',
    ])
    expect(ids({ ...member, byraBillingOpen: true })).not.toContain('byra-billing')
  })

  it('lists no byrå section inside a company, whatever the byrå role', () => {
    const scope = { hasCompany: true, byraScope: false, byraRole: 'owner' as const, byraBillingOpen: true, hasMcpExtension: true }
    for (const id of ['team', 'brand', 'byra-templates', 'byra-billing']) expect(ids(scope)).not.toContain(id)
  })

  it('files the byrå\'s sections in its group, each at its own page', () => {
    const owner = { hasCompany: true, byraScope: true, byraRole: 'owner' as const, byraBillingOpen: true, hasMcpExtension: true }
    const byra = visibleSettingsSections(owner).filter((s) => s.group === 'byra')
    expect(byra.map((s) => [s.id, s.href])).toEqual([
      ['team', '/settings/team'],
      ['brand', '/settings/brand'],
      ['byra-templates', '/settings/byra-templates'],
      ['byra-billing', '/settings/byra-billing'],
    ])
    expect(settingsMessageKey('byra-templates')).toBe('byra_templates')
    expect(BYRA_SETTINGS_HREF).toBe('/settings/team?ctx=byra')
    expect(BYRA_SIGNUP_ACCESS_HREF).toBe('/settings/brand?ctx=byra')
    expect(BYRA_TEMPLATES_HREF).toBe('/settings/byra-templates?ctx=byra')
  })

  it('files API och MCP under Du: a connection is the person\'s, not the open company\'s', () => {
    const member = { hasCompany: true, byraScope: true, byraRole: 'member' as const, hasMcpExtension: true }
    expect(visibleSettingsSections(member).find((s) => s.id === 'api')).toEqual({
      id: 'api',
      href: '/settings/api',
      group: 'account',
    })
    // Same gates as inside a company: the MCP extension, and a company to connect.
    expect(ids({ ...member, hasMcpExtension: false })).not.toContain('api')
    expect(ids({ ...member, hasCompany: false })).not.toContain('api')
    // Every Källor och data section stays company-scoped.
    expect(ids(member)).not.toContain('ways-in')
    expect(ids(member)).not.toContain('data-sharing')
  })

  it('maps a section id to its settings_nav key', () => {
    expect(settingsMessageKey('fiscal-years')).toBe('fiscal_years')
    expect(settingsMessageKey('bookkeeping')).toBe('bookkeeping')
  })

  it('groups the sidebar in the order a company is set up, then Du; byrå scope puts the byrå first', () => {
    expect(SETTINGS_GROUP_ORDER).toEqual(['company', 'accounting', 'sales', 'tools', 'account', 'byra'])
    expect(BYRA_SETTINGS_GROUP_ORDER).toEqual(['byra', 'account'])
    expect(settingsGroupOrder(false)).toBe(SETTINGS_GROUP_ORDER)
    expect(settingsGroupOrder(true)).toBe(BYRA_SETTINGS_GROUP_ORDER)
    const owner = { hasCompany: true, byraScope: true, byraRole: 'owner' as const, hasMcpExtension: true }
    const group = (id: string) => visibleSettingsSections(owner).find((s) => s.id === id)?.group
    expect(group('team')).toBe('byra')
    expect(group('brand')).toBe('byra')
    expect(group('account')).toBe('account')
    // Every section shown in byrå scope belongs to a group that scope draws.
    for (const s of visibleSettingsSections(owner)) expect(BYRA_SETTINGS_GROUP_ORDER, s.id).toContain(s.group)
    const company = { hasCompany: true, byraScope: false, byraRole: null, hasMcpExtension: true }
    const companyGroup = (id: string) => visibleSettingsSections(company).find((s) => s.id === id)?.group
    expect(companyGroup('collections')).toBe('sales')
    expect(companyGroup('attest')).toBe('sales')
    expect(companyGroup('salary')).toBe('accounting')
    expect(companyGroup('data-sharing')).toBe('tools')
  })

  it('keeps every hub child pointing at a section that exists', () => {
    const company = { hasCompany: true, byraScope: false, byraRole: null, hasMcpExtension: true }
    const sections = new Set(ids(company))
    for (const [child, hub] of Object.entries(SETTINGS_SECTION_PARENT)) {
      expect(sections.has(hub), `${child} -> ${hub}`).toBe(true)
      expect(sections.has(child), `${child} has a row of its own and a hub`).toBe(false)
    }
    // Koppla en agent (Agenter) opens the API section; the Inställningar sidebar leaves it to that area.
    expect([...SETTINGS_SECTIONS_IN_AGENTS].every((id) => sections.has(id))).toBe(true)
  })
})

describe('byraSettingsEntry: the way from inside a company to the byrå\'s own settings', () => {
  it('is one row in the byrå\'s group for every byrå team member inside a company', () => {
    for (const byraRole of ['owner', 'admin', 'member'] as const) {
      expect(byraSettingsEntry({ byraScope: false, byraRole })).toEqual({
        id: 'byra-settings',
        href: '/settings/team?ctx=byra',
        group: 'byra',
      })
    }
  })

  it('is not there in byrå scope, outside a byrå, or for the invoicing-only role', () => {
    expect(byraSettingsEntry({ byraScope: true, byraRole: 'owner' })).toBeNull()
    expect(byraSettingsEntry({ byraScope: false, byraRole: null })).toBeNull()
    expect(byraSettingsEntry({ byraScope: false, byraRole: 'owner', role: 'invoicer' })).toBeNull()
  })

  it('is never a section of the company, so the assistant\'s map of the company does not list it', () => {
    const scope = { hasCompany: true, byraScope: false, byraRole: 'owner' as const, byraBillingOpen: true, hasMcpExtension: true }
    expect(ids(scope)).not.toContain('byra-settings')
    expect(SETTINGS_GROUP_ORDER.at(-1)).toBe('byra')
  })
})

describe('the invoicing-only role', () => {
  it('is listed its own account and no section that would send it back to Fakturor', () => {
    expect(ids({ hasCompany: true, byraScope: false, byraRole: null, hasMcpExtension: true, role: 'invoicer' })).toEqual(['account'])
  })

  it('changes nothing for the other roles, or when the role is not known', () => {
    const scope = { hasCompany: true, byraScope: false, byraRole: null, hasMcpExtension: true }
    for (const role of ['owner', 'admin', 'member', 'viewer', null, undefined]) {
      expect(ids({ ...scope, role })).toEqual(ids(scope))
    }
  })
})
