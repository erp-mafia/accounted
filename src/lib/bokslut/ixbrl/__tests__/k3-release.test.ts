import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetCompanyFeatureSnapshot, setCompanyFeatureRows } from '@/lib/company-features/rollout'
import { k3IxbrlEnabled, k3IxbrlEnabledFor, k3IxbrlReleased } from '../k3-release'

const SWITCHED = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', '')
  vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', '')
  vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', '')
})

afterEach(() => {
  vi.unstubAllEnvs()
  resetCompanyFeatureSnapshot()
})

describe('k3IxbrlEnabled and k3IxbrlReleased', () => {
  // The iXBRL document is the K3 årsredovisning in another format: it opens
  // only once the K3 report itself is released, never on its own flag.
  it.each([
    ['', '', false],
    ['true', '', false],
    ['', 'true', false],
    ['true', 'true', true],
  ])('K3 årsredovisning %j and K3 iXBRL %j: %s, for every company alike', (arsredovisning, ixbrl, enabled) => {
    vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', arsredovisning)
    vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', ixbrl)
    expect(k3IxbrlReleased()).toBe(enabled)
    expect(k3IxbrlEnabled(null)).toBe(enabled)
    expect(k3IxbrlEnabled(OTHER)).toBe(enabled)
  })
})

describe('the company K3 switch', () => {
  it('builds the K3 document for the company the variable names, and no other, with both flags off', () => {
    vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', SWITCHED.toUpperCase())
    expect(k3IxbrlEnabled(SWITCHED)).toBe(true)
    expect(k3IxbrlEnabled(OTHER)).toBe(false)
    expect(k3IxbrlEnabled(null)).toBe(false)
  })

  it('does the same for a company switched on in company_features', () => {
    setCompanyFeatureRows([{ company_id: SWITCHED, feature_key: 'k3_arsredovisning' }])
    expect(k3IxbrlEnabled(SWITCHED)).toBe(true)
    expect(k3IxbrlEnabled(OTHER)).toBe(false)
  })

  it('never releases K3 for filing: the release flags alone decide that', () => {
    vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', SWITCHED)
    setCompanyFeatureRows([{ company_id: SWITCHED, feature_key: 'k3_arsredovisning' }])
    expect(k3IxbrlReleased()).toBe(false)
    vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', 'true')
    expect(k3IxbrlReleased()).toBe(false)
  })

  it('opens nothing for `*`: it names companies, never every company', () => {
    vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', '*')
    expect(k3IxbrlEnabled(SWITCHED)).toBe(false)
    expect(k3IxbrlEnabled(OTHER)).toBe(false)
  })
})

describe('k3IxbrlEnabledFor: the company and its legal form', () => {
  // The K3 entry point is the aktiebolag's (K3 AB risbs): no other form gets
  // a K3 iXBRL document, whether the switch or the release flags are on.
  it('builds it for a switched-on aktiebolag and for no other form', () => {
    vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', SWITCHED)
    expect(k3IxbrlEnabledFor('aktiebolag', SWITCHED)).toBe(true)
    expect(k3IxbrlEnabledFor('aktiebolag', OTHER)).toBe(false)
    for (const form of ['ekonomisk_forening', 'bostadsrattsforening', 'ideell_forening', 'not_a_form']) {
      expect(k3IxbrlEnabledFor(form, SWITCHED)).toBe(false)
    }
  })

  it('asks the form with the release flags on too', () => {
    vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', 'true')
    vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', 'true')
    expect(k3IxbrlEnabledFor('aktiebolag', null)).toBe(true)
    expect(k3IxbrlEnabledFor('bostadsrattsforening', null)).toBe(false)
    expect(k3IxbrlEnabledFor('ekonomisk_forening', OTHER)).toBe(false)
  })
})
