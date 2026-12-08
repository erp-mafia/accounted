import { describe, expect, it } from 'vitest'
import type { TeamBrandRef } from '../home-domain'
import {
  decideOpenCompany,
  isOpenCompanyPath,
  openCompanyDestination,
  openCompanyHref,
} from '../open-link'

const COMPANY = '0b6f5a1e-3c2d-4e5f-8a9b-1c2d3e4f5a6b'
const BRAND_TEAM = 'team-brand'
const brand: TeamBrandRef = { domain: 'byra.example.se', appName: 'Byrån' }

function decide(overrides: Partial<Parameters<typeof decideOpenCompany>[0]> = {}) {
  return decideOpenCompany({
    companyId: COMPANY,
    target: { name: 'Exempel AB', teamId: null },
    activeCompanyId: 'another-company',
    destination: '/salary/runs/run-1',
    brandByTeam: new Map(),
    hostBrandTeamId: null,
    canonicalDomain: 'app.example.se',
    ...overrides,
  })
}

describe('openCompanyDestination', () => {
  it('keeps a path inside the app, with its query', () => {
    expect(openCompanyDestination('/salary/runs/run-1')).toBe('/salary/runs/run-1')
    expect(openCompanyDestination('/invoices?status=draft')).toBe('/invoices?status=draft')
  })

  it('drops anything that leaves the app, and an absent or repeated next', () => {
    for (const next of ['https://evil.example', '//evil.example', '/\\evil.example', '/..//evil.example', 'salary', '']) {
      expect(openCompanyDestination(next)).toBeNull()
    }
    expect(openCompanyDestination(undefined)).toBeNull()
    expect(openCompanyDestination(['/a', '/b'])).toBeNull()
  })
})

describe('openCompanyHref', () => {
  it('is the link with the destination encoded, or the bare link without one', () => {
    expect(openCompanyHref(COMPANY, '/invoices?status=draft')).toBe(
      `/oppna/${COMPANY}?next=%2Finvoices%3Fstatus%3Ddraft`,
    )
    expect(openCompanyHref(COMPANY, null)).toBe(`/oppna/${COMPANY}`)
  })
})

describe('isOpenCompanyPath', () => {
  it('is the link page and nothing that only starts alike', () => {
    expect(isOpenCompanyPath(`/oppna/${COMPANY}`)).toBe(true)
    expect(isOpenCompanyPath('/oppna')).toBe(false)
    expect(isOpenCompanyPath('/oppnaxyz/1')).toBe(false)
  })
})

describe('decideOpenCompany', () => {
  it('tells a person without a live membership only that they have no access', () => {
    expect(decide({ target: null })).toEqual({ kind: 'no_access' })
    // Whatever the host and the brands: nothing about the company leaks.
    expect(decide({ target: null, hostBrandTeamId: BRAND_TEAM, brandByTeam: new Map([[BRAND_TEAM, brand]]) })).toEqual(
      { kind: 'no_access' },
    )
  })

  it('switches to a member company homed here that is not open yet', () => {
    expect(decide()).toEqual({ kind: 'switch' })
  })

  it('goes straight on when the company is already the open one', () => {
    expect(decide({ activeCompanyId: COMPANY })).toEqual({ kind: 'already_open' })
  })

  it("points a byrå client company opened on the platform domain to the byrå's domain, with the same link", () => {
    expect(
      decide({ target: { name: 'Exempel AB', teamId: BRAND_TEAM }, brandByTeam: new Map([[BRAND_TEAM, brand]]) }),
    ).toEqual({
      kind: 'elsewhere',
      domain: 'byra.example.se',
      href: `https://byra.example.se/oppna/${COMPANY}?next=%2Fsalary%2Fruns%2Frun-1`,
    })
  })

  it('points a platform company opened on a byrå domain back to the platform domain', () => {
    expect(
      decide({ hostBrandTeamId: BRAND_TEAM, brandByTeam: new Map([[BRAND_TEAM, brand]]), destination: null }),
    ).toEqual({ kind: 'elsewhere', domain: 'app.example.se', href: `https://app.example.se/oppna/${COMPANY}` })
  })

  it('opens a byrå client company on its own domain', () => {
    expect(
      decide({
        target: { name: 'Exempel AB', teamId: BRAND_TEAM },
        hostBrandTeamId: BRAND_TEAM,
        brandByTeam: new Map([[BRAND_TEAM, brand]]),
      }),
    ).toEqual({ kind: 'switch' })
  })

  it('leaves the answer to the dashboard signpost when there is no home domain to name', () => {
    expect(decide({ hostBrandTeamId: BRAND_TEAM, brandByTeam: new Map([[BRAND_TEAM, brand]]), canonicalDomain: '' })).toEqual({
      kind: 'switch',
    })
  })
})
