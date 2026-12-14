/**
 * The Inkomstdeklaration 2-4 path is hidden until its base URL is set, needs
 * the Skatteverket integration on, and is not offered through the connector.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { incomeTaxApiAvailable, incomeTaxApiBaseUrl } from '../income-tax-api'

const BASE = 'https://api.test.skatteverket.se/foretag/inkomstdeklaration/v1'

beforeEach(() => {
  vi.stubEnv('SKATTEVERKET_ENABLED', 'true')
  vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', BASE)
  vi.stubEnv('SKATTEVERKET_OAUTH2_CLIENT_ID', 'own-client')
  vi.stubEnv('SKATTEVERKET_APIGW_CLIENT_ID', 'own-gateway')
  vi.stubEnv('GNUBOK_CONNECTOR_KEY', '')
  vi.stubEnv('CONNECT_SKV_CANARY_COMPANIES', '')
})

afterEach(() => {
  vi.unstubAllEnvs()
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

describe('incomeTaxApiAvailable', () => {
  it('is on with the integration on, the base URL set and the company on its own credentials', () => {
    expect(incomeTaxApiAvailable('company-1')).toBe(true)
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
