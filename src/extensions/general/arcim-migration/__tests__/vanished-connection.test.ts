/**
 * A connection deleted between the page loading it and the request using it
 * (a disconnect in another tab). getConsent refuses a missing row with
 * ConsentNotFoundError, but resolveConsent, which reads the tokens, throws a
 * plain `{ status: 404, message: 'Consent not found' }`: no provider error
 * class knew it, so the routes answered it with their generic 5xx, which the
 * page retries and the user reads as "try again". Every route answers it as
 * the connection being gone instead.
 */
import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest'
import type { ExtensionContext } from '@/lib/extensions/types'
import { createMockRequest, parseJsonResponse } from '@/tests/helpers'

vi.mock('../lib/migration-orchestrator', () => ({ executeMigration: vi.fn() }))

vi.mock('../lib/provider-client', () => ({
  createConsent: vi.fn(),
  getConsent: vi.fn(),
  listConsents: vi.fn(),
  generateOtc: vi.fn(),
  consumeOAuthState: vi.fn(),
  getAuthUrl: vi.fn(),
  exchangeAuthToken: vi.fn(),
  submitProviderToken: vi.fn(),
  acceptConsent: vi.fn(),
  deleteConsent: vi.fn(),
  resolveConsent: vi.fn(),
  fetchCompanyInfoDirect: vi.fn(),
  fetchAccountingAccountsDirect: vi.fn(),
  ProviderTokenInvalidError: class ProviderTokenInvalidError extends Error {},
  ProviderCompanyMismatchError: class ProviderCompanyMismatchError extends Error {},
  ConsentNotFoundError: class ConsentNotFoundError extends Error {},
}))

vi.mock('../lib/sie-fetcher', () => ({
  providerSupportsSie: vi.fn().mockReturnValue(true),
  fetchProviderSieFiles: vi.fn(),
  getAllowedFiscalYears: vi.fn(),
  FiscalYearSelectionError: class FiscalYearSelectionError extends Error {},
  MAX_SELECTED_FISCAL_YEARS: 6,
}))

vi.mock('../lib/import-assets', () => ({ fetchFortnoxAssetPreview: vi.fn().mockResolvedValue(null) }))
vi.mock('../lib/mapping-targets', () => ({ buildMappingTargets: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn() }))

import { arcimMigrationExtension } from '../index'
import { getConsent, resolveConsent } from '../lib/provider-client'
import { fetchProviderSieFiles } from '../lib/sie-fetcher'

type RouteHandler = (request: Request, ctx?: ExtensionContext) => Promise<Response>
const route = (method: string, path: string) =>
  (arcimMigrationExtension.apiRoutes ?? []).find((r) => r.method === method && r.path === path)!.handler as RouteHandler

/** What resolveConsent throws for a row that is no longer there. */
const CONSENT_GONE = { status: 404, message: 'Consent not found' }

function buildCtx(): ExtensionContext {
  return {
    supabase: { from: vi.fn() },
    companyId: 'company-1',
    requestId: 'req-1',
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as ExtensionContext
}

function get(path: string) {
  return createMockRequest(`http://localhost/api/extensions/ext/arcim-migration${path}`, {
    searchParams: { consentId: 'consent-1' },
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  ;(getConsent as Mock).mockResolvedValue({ id: 'consent-1', status: 1, provider: 'fortnox' })
  ;(resolveConsent as Mock).mockRejectedValue(CONSENT_GONE)
})

describe('a connection that no longer exists', () => {
  it('GET /sie-data answers PROVIDER_CONSENT_NOT_FOUND (404) before fetching anything', async () => {
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await route('GET', '/sie-data')(get('/sie-data'), buildCtx()),
    )

    expect(status).toBe(404)
    expect(body.error.code).toBe('PROVIDER_CONSENT_NOT_FOUND')
    expect(fetchProviderSieFiles).not.toHaveBeenCalled()
  })

  it('GET /preview answers it the same way after the consent check passed', async () => {
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await route('GET', '/preview')(get('/preview'), buildCtx()),
    )

    expect(status).toBe(404)
    expect(body.error.code).toBe('PROVIDER_CONSENT_NOT_FOUND')
  })

  it('a provider 404 that is an Error keeps its own classification', async () => {
    // Only resolveConsent's plain object means the connection is gone; a
    // provider answering 404 for one of its records is not that.
    ;(resolveConsent as Mock).mockRejectedValue(Object.assign(new Error('Consent not found'), { status: 404 }))

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await route('GET', '/sie-data')(get('/sie-data'), buildCtx()),
    )

    expect(body.error.code).not.toBe('PROVIDER_CONSENT_NOT_FOUND')
    expect(status).toBeGreaterThanOrEqual(500)
  })
})
