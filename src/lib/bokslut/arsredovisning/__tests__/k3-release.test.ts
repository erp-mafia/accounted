import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetCompanyFeatureSnapshot, setCompanyFeatureRows } from '@/lib/company-features/rollout'
import { k3ArsredovisningEnabled, k3ArsredovisningReleasedFor, k3SwitchedOnFor } from '../k3-release'

const SWITCHED = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', '')
  vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', '')
})

afterEach(() => {
  vi.unstubAllEnvs()
  resetCompanyFeatureSnapshot()
})

describe('k3ArsredovisningEnabled', () => {
  it('follows the release flag for every company while no company is switched on', () => {
    expect(k3ArsredovisningEnabled(null)).toBe(false)
    expect(k3ArsredovisningEnabled(OTHER)).toBe(false)
    vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', 'true')
    expect(k3ArsredovisningEnabled(null)).toBe(true)
    expect(k3ArsredovisningEnabled(OTHER)).toBe(true)
  })

  it('releases K3 for a company the variable names, and for no other, with the flag off', () => {
    vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', ` ${SWITCHED} `)
    expect(k3SwitchedOnFor(SWITCHED)).toBe(true)
    expect(k3ArsredovisningEnabled(SWITCHED)).toBe(true)
    expect(k3ArsredovisningEnabled(OTHER)).toBe(false)
    expect(k3ArsredovisningEnabled(null)).toBe(false)
  })

  it('releases K3 for a company switched on in company_features', () => {
    setCompanyFeatureRows([{ company_id: SWITCHED, feature_key: 'k3_arsredovisning' }])
    expect(k3ArsredovisningEnabled(SWITCHED)).toBe(true)
    expect(k3ArsredovisningEnabled(OTHER)).toBe(false)
  })

  it('is not opened for everyone by `*`', () => {
    vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', '*')
    expect(k3SwitchedOnFor(SWITCHED)).toBe(false)
    expect(k3ArsredovisningEnabled(SWITCHED)).toBe(false)
  })
})

describe('k3ArsredovisningReleasedFor', () => {
  it('releases a switched-on aktiebolag, and never a form the K3 document does not cover', () => {
    vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', SWITCHED)
    expect(k3ArsredovisningReleasedFor('aktiebolag', SWITCHED)).toBe(true)
    expect(k3ArsredovisningReleasedFor('aktiebolag', OTHER)).toBe(false)
    for (const form of ['ekonomisk_forening', 'bostadsrattsforening', 'ideell_forening', 'not_a_form']) {
      expect(k3ArsredovisningReleasedFor(form, SWITCHED)).toBe(false)
    }
  })
})
