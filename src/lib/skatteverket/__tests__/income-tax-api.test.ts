/**
 * The Inkomstdeklaration 2-4 path is hidden until its base URL is set and the
 * company is switched on for it, needs the Skatteverket integration on, and is
 * not offered through the connector.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { resetCompanyFeatureSnapshot, setCompanyFeatureRows } from '@/lib/company-features/rollout'
import { incomeTaxApiAvailable, incomeTaxApiBaseUrl, incomeTaxApiEnvironment } from '../income-tax-api'

const BASE = 'https://api.test.skatteverket.se/foretag/inkomstdeklaration/v1'

beforeEach(() => {
  vi.stubEnv('SKATTEVERKET_ENABLED', 'true')
  vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', BASE)
  vi.stubEnv('SKATTEVERKET_OAUTH2_CLIENT_ID', 'own-client')
  vi.stubEnv('SKATTEVERKET_APIGW_CLIENT_ID', 'own-gateway')
  vi.stubEnv('GNUBOK_CONNECTOR_KEY', '')
  vi.stubEnv('CONNECT_SKV_CANARY_COMPANIES', '')
  vi.stubEnv('INCOME_TAX_FILING_COMPANY_IDS', 'company-1,company-3')
  vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', '')
  resetCompanyFeatureSnapshot()
})

afterEach(() => {
  vi.unstubAllEnvs()
  resetCompanyFeatureSnapshot()
})

describe('incomeTaxApiBaseUrl', () => {
  it('is null while the variable is unset or blank: there is no default', () => {
    vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', '')
    expect(incomeTaxApiBaseUrl()).toBeNull()
    vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', '   ')
    expect(incomeTaxApiBaseUrl()).toBeNull()
  })

  it('answers the URL without a trailing slash', () => {
    vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', ` ${BASE}/ `)
    expect(incomeTaxApiBaseUrl()).toBe(BASE)
  })
})

describe('incomeTaxApiEnvironment', () => {
  it("tells Skatteverket's test service from the real one by the base URL's host", () => {
    expect(incomeTaxApiEnvironment()).toBe('test')
    vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', 'https://api.skatteverket.se/foretag/inkomstdeklaration/v1')
    expect(incomeTaxApiEnvironment()).toBe('production')
  })

  it('reads a base URL that is unset or no URL as production: nothing is sent to it either way', () => {
    vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', '')
    expect(incomeTaxApiEnvironment()).toBe('production')
    vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', 'not a url')
    expect(incomeTaxApiEnvironment()).toBe('production')
  })
})

describe('incomeTaxApiAvailable', () => {
  it('is on with the integration on, the base URL set and the company on its own credentials', () => {
    expect(incomeTaxApiAvailable('company-1')).toBe(true)
  })

  it('is off for every company while nobody is switched on, the base URL set or not', () => {
    vi.stubEnv('INCOME_TAX_FILING_COMPANY_IDS', '')
    expect(incomeTaxApiAvailable('company-1')).toBe(false)
  })

  it('opens for the companies named, for one switched on in company_features, or for everyone with *', () => {
    expect(incomeTaxApiAvailable('company-2')).toBe(false)

    setCompanyFeatureRows([{ company_id: 'company-2', feature_key: 'income_tax_filing' }])
    expect(incomeTaxApiAvailable('company-2')).toBe(true)
    expect(incomeTaxApiAvailable('company-4')).toBe(false)

    vi.stubEnv('INCOME_TAX_FILING_COMPANY_IDS', '*')
    expect(incomeTaxApiAvailable('company-4')).toBe(true)
  })

  it('is on for every company of a self-hosted installation once its base URL is set', () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    vi.stubEnv('INCOME_TAX_FILING_COMPANY_IDS', '')
    expect(incomeTaxApiAvailable('company-4')).toBe(true)

    vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', '')
    expect(incomeTaxApiAvailable('company-4')).toBe(false)
  })

  it('is off without the base URL', () => {
    vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', '')
    expect(incomeTaxApiAvailable('company-1')).toBe(false)
  })

  it('is off while the Skatteverket integration is off', () => {
    vi.stubEnv('SKATTEVERKET_ENABLED', 'false')
    expect(incomeTaxApiAvailable('company-1')).toBe(false)
  })

  it('is off on the connector: a self-host on the key, and a hosted canary company', () => {
    vi.stubEnv('GNUBOK_CONNECTOR_KEY', 'connector-key')
    vi.stubEnv('SKATTEVERKET_OAUTH2_CLIENT_ID', '')
    vi.stubEnv('SKATTEVERKET_APIGW_CLIENT_ID', '')
    expect(incomeTaxApiAvailable('company-1')).toBe(false)

    vi.stubEnv('SKATTEVERKET_OAUTH2_CLIENT_ID', 'own-client')
    vi.stubEnv('SKATTEVERKET_APIGW_CLIENT_ID', 'own-gateway')
    vi.stubEnv('CONNECT_SKV_CANARY_COMPANIES', 'company-2,company-1')
    expect(incomeTaxApiAvailable('company-1')).toBe(false)
    expect(incomeTaxApiAvailable('company-3')).toBe(true)
  })
})
