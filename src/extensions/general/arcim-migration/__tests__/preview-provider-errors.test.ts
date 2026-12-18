import { BokioApiError } from '@/lib/providers/bokio/client'
import { providerSupportsSie, fetchProviderSieFiles } from '../lib/sie-fetcher'
import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest'
import { createMockSupabase, createMockRequest, parseJsonResponse } from '@/tests/helpers'
import type { ExtensionContext } from '@/lib/extensions/types'

/**
 * Locks what GET /preview does with a company-info failure.
 *
 * fetchCompanyInfoDirect used to swallow every provider error and return null,
 * which made the handler's classify-and-rethrow unreachable code: a Visma
 * company whose api_standard module is off got a 200 preview with
 * companyInfo: null, connected happily, and only discovered the problem when
 * the migration came back empty. The remediation text ("Appar och tillägg")
 * existed the whole time and never reached anyone.
 *
 * The other half matters just as much: a transient provider failure must stay
 * soft. The preview is still useful without the company card, and turning a
 * hiccup into a hard error would block the connect step for no reason.
 */

vi.mock('../lib/migration-orchestrator', () => ({
  executeMigration: vi.fn(),
}))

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
  ProviderTokenInvalidError: class ProviderTokenInvalidError extends Error {},
  ProviderCompanyMismatchError: class ProviderCompanyMismatchError extends Error {},
  ConsentNotFoundError: class ConsentNotFoundError extends Error {},
}))

// Visma serves no SIE over the API, but keep the fetcher stubbed so no test
// here can reach a provider over the network.
vi.mock('../lib/sie-fetcher', async (importOriginal) => ({
  providerSupportsSie: vi.fn().mockReturnValue(false),
  fetchProviderSieFiles: vi.fn(),
  getAllowedFiscalYears: vi.fn().mockReturnValue([]),
  FiscalYearSelectionError: class FiscalYearSelectionError extends Error {},
  MAX_SELECTED_FISCAL_YEARS: 32,
  // The real classification: the preview's sieError is what the wizard reads.
  classifySieFetchFailure: (await importOriginal<typeof import('../lib/sie-fetcher')>()).classifySieFetchFailure,
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
  createServiceClient: vi.fn(),
}))

import { arcimMigrationExtension } from '../index'
import { getConsent, resolveConsent, fetchCompanyInfoDirect } from '../lib/provider-client'

type RouteHandler = (request: Request, ctx?: ExtensionContext) => Promise<Response>

const previewHandler = (arcimMigrationExtension.apiRoutes ?? []).find(
  (r) => r.method === 'GET' && r.path === '/preview',
)!.handler as RouteHandler

const VISMA_MODULE_BODY =
  '{"ErrorCode":4002,"DeveloperErrorMessage":"ForbiddenRequestException - No access to module: api_standard","ErrorId":"x","Errors":[]}'

function vismaError(statusCode: number, body?: string): Error {
  const e = new Error(`Visma API error: ${statusCode}`) as Error & {
    statusCode: number
    body?: string
  }
  e.statusCode = statusCode
  e.body = body
  return e
}

function buildCtx(): ExtensionContext {
  const { supabase, mockResult } = createMockSupabase()
  // The handler counts completed SIE imports at the end of the happy path.
  mockResult({ count: 0 })
  ;(supabase as unknown as { auth: unknown }).auth = {
    getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'user-1' } } }),
  }
  return { supabase, companyId: 'company-1', userId: 'user-1', log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as unknown as ExtensionContext
}

function previewRequest() {
  return createMockRequest('http://localhost/api/extensions/ext/arcim-migration/preview', {
    searchParams: { consentId: 'consent-1' },
  })
}

describe('GET /preview: company-info failures', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(getConsent as Mock).mockResolvedValue({ id: 'consent-1', status: 1, provider: 'visma' })
    ;(resolveConsent as Mock).mockResolvedValue({
      consent: { provider: 'visma' },
      accessToken: 'tok',
      providerCompanyId: null,
    })
  })

  it('answers 403 PROVIDER_API_MODULE_INACTIVE with the remediation instead of a silent empty preview', async () => {
    ;(fetchCompanyInfoDirect as Mock).mockRejectedValue(vismaError(403, VISMA_MODULE_BODY))

    const res = await previewHandler(previewRequest(), buildCtx())
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(res)

    expect(status).toBe(403)
    expect(body.error.code).toBe('PROVIDER_API_MODULE_INACTIVE')
    expect(body.error.message).toContain('Appar och tillägg')
  })

  it('keeps a transient provider failure soft: the preview still answers 200', async () => {
    ;(fetchCompanyInfoDirect as Mock).mockRejectedValue(vismaError(503))

    const res = await previewHandler(previewRequest(), buildCtx())
    const { status, body } = await parseJsonResponse<{ companyInfo: unknown }>(res)

    expect(status).toBe(200)
    expect(body.companyInfo).toBeNull()
  })
})

describe('GET /preview: Bokio SIE permissions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(getConsent as Mock).mockResolvedValue({ id: 'consent-1', status: 1, provider: 'bokio' })
    ;(resolveConsent as Mock).mockResolvedValue({ consent: { provider: 'bokio' }, accessToken: 'tok', providerCompanyId: 'company-1' })
    ;(fetchCompanyInfoDirect as Mock).mockResolvedValue(null)
    ;(providerSupportsSie as Mock).mockReturnValue(true)
  })

  it('keeps the preview when every export is forbidden, with the refusal in sieError', async () => {
    // A token without the SIE scopes still syncs customers, suppliers,
    // invoices and underlag ("Synka igen"): the refusal is named in the
    // answer (SieFetchErrorNotice shows the Bokio scope message) instead of
    // refusing the whole preview.
    // The company card answered on this token, so the 403 is the missing scope.
    ;(fetchCompanyInfoDirect as Mock).mockResolvedValue({ name: 'Bolaget AB', orgNumber: '556677-8899' })
    ;(fetchProviderSieFiles as Mock).mockRejectedValue(new BokioApiError('Forbidden', 403))
    const response = await previewHandler(previewRequest(), buildCtx())
    const { status, body } = await parseJsonResponse<{ sieAvailable: boolean; sieError: { code: string; reason?: string } | null }>(response)
    expect(status).toBe(200)
    expect(body.sieAvailable).toBe(false)
    expect(body.sieError).toMatchObject({ code: 'PROVIDER_RESOURCE_FORBIDDEN' })
  })

  it('names the missing scope for a Bokio 403 without a company card, as /sie-data does', async () => {
    // The company card failed (503), so it proves nothing. A Bokio 403 is the
    // token's scopes or the plan either way: on the year list itself, and
    // when every export was refused after it (BokioSieExportsDeniedError).
    ;(fetchCompanyInfoDirect as Mock).mockRejectedValue(new BokioApiError('Unavailable', 503))
    for (const refusal of [new BokioApiError('Forbidden', 403), Object.assign(new BokioApiError('Forbidden', 403), { grantProven: true })]) {
      ;(fetchProviderSieFiles as Mock).mockRejectedValue(refusal)
      const { status, body } = await parseJsonResponse<{ sieError: { code: string } | null }>(await previewHandler(previewRequest(), buildCtx()))
      expect(status).toBe(200)
      expect(body.sieError).toMatchObject({ code: 'PROVIDER_RESOURCE_FORBIDDEN' })
    }
    // A 401 is still the expired grant.
    ;(fetchProviderSieFiles as Mock).mockRejectedValue(new BokioApiError('Unauthorized', 401))
    const expired = await parseJsonResponse<{ sieError: { code: string } | null }>(await previewHandler(previewRequest(), buildCtx()))
    expect(expired.body.sieError).toMatchObject({ code: 'PROVIDER_AUTH_EXPIRED' })
  })

  it('keeps transient export failures soft', async () => {
    ;(fetchProviderSieFiles as Mock).mockRejectedValue(new BokioApiError('Unavailable', 503))
    expect((await previewHandler(previewRequest(), buildCtx())).status).toBe(200)
  })

  it('still offers the year picker when the default years pass the byte limit', async () => {
    const sourceYears = [2019, 2020, 2021].map((year) => ({ year, fromDate: `${year}-01-01`, toDate: `${year}-12-31`, inDefaultSelection: false }))
    ;(fetchProviderSieFiles as Mock).mockResolvedValue({ files: [], sourceYears, failedYears: [], omittedYears: [], byteLimited: true })
    const response = await previewHandler(previewRequest(), buildCtx())
    const { status, body } = await parseJsonResponse<{ sieAvailable: boolean; sieTooLarge: boolean; sourceYears: unknown[] }>(response)
    expect(status).toBe(200)
    expect(body).toMatchObject({ sieAvailable: true, sieTooLarge: true })
    expect(body.sourceYears).toHaveLength(3)
    expect((fetchProviderSieFiles as Mock).mock.calls[0][3]).toEqual({ stopAtByteLimit: true, skipYears: [] })
  })
})

describe('GET /preview: a slow default batch', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(getConsent as Mock).mockResolvedValue({ id: 'consent-1', status: 1, provider: 'bokio' })
    ;(resolveConsent as Mock).mockResolvedValue({ consent: { provider: 'bokio' }, accessToken: 'tok', providerCompanyId: 'company-1' })
    ;(fetchCompanyInfoDirect as Mock).mockResolvedValue(null)
    ;(providerSupportsSie as Mock).mockReturnValue(true)
  })

  it('answers 200 with the year picker and sieTooLarge when the exports ran out of time', async () => {
    ;(fetchProviderSieFiles as Mock).mockResolvedValue({
      files: [], availableYears: [2025, 2026], failedYears: [], omittedYears: [], timeLimited: true,
      sourceYears: [{ year: 2025, fromDate: null, toDate: null, inDefaultSelection: false }, { year: 2026, fromDate: null, toDate: null, inDefaultSelection: false }],
    })
    const { status, body } = await parseJsonResponse<{ sieTooLarge: boolean; sourceYears: unknown[] }>(await previewHandler(previewRequest(), buildCtx()))
    expect(status).toBe(200)
    expect(body.sieTooLarge).toBe(true)
    expect(body.sourceYears).toHaveLength(2)
  })
})

describe('GET /sie-data: Bokio SIE permissions', () => {
  const handler = (arcimMigrationExtension.apiRoutes ?? []).find(
    (route) => route.method === 'GET' && route.path === '/sie-data',
  )!.handler as RouteHandler

  beforeEach(() => {
    vi.clearAllMocks()
    ;(resolveConsent as Mock).mockResolvedValue({ consent: { provider: 'bokio' }, accessToken: 'tok', providerCompanyId: 'company-1' })
    ;(providerSupportsSie as Mock).mockReturnValue(true)
  })

  it('returns the same permission error as preview, not an expired-auth error', async () => {
    ;(fetchProviderSieFiles as Mock).mockRejectedValue(new BokioApiError('Forbidden', 403))
    const request = createMockRequest('http://localhost/api/extensions/ext/arcim-migration/sie-data', {
      searchParams: { consentId: 'consent-1' },
    })
    const response = await handler(request, buildCtx())
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string; message_en: string } }>(response)
    expect(status).toBe(403)
    expect(body.error.code).toBe('PROVIDER_RESOURCE_FORBIDDEN')
    expect(body.error.message).toContain('sie:read')
    expect(body.error.message).toContain('fiscal-years:read')
    expect(body.error.message_en).toContain('sie:read')
    expect(body.error.message_en).toContain('fiscal-years:read')
  })

  it('names the default years it fetched, or that the source has none', async () => {
    const request = () => createMockRequest('http://localhost/api/extensions/ext/arcim-migration/sie-data', { searchParams: { consentId: 'consent-1' } })
    ;(fetchProviderSieFiles as Mock).mockResolvedValue({ files: [], availableYears: [2020], sourceYears: [], omittedYears: [], failedYears: [] })
    let { body } = await parseJsonResponse<{ error: { code: string; message: string; message_en: string } }>(await handler(request(), buildCtx()))
    expect(body.error.code).toBe('PROVIDER_SIE_NO_YEARS')
    expect(body.error.message_en).toBe('No fiscal years available for 2020.')
    ;(fetchProviderSieFiles as Mock).mockResolvedValue({ files: [], availableYears: [], sourceYears: [], omittedYears: [], failedYears: [] })
    ;({ body } = await parseJsonResponse<{ error: { code: string; message: string; message_en: string } }>(await handler(request(), buildCtx())))
    expect(body.error.message_en).toBe('The provider has no fiscal years.')
    // Years outside the default window: the source is not empty, they must be picked.
    ;(fetchProviderSieFiles as Mock).mockResolvedValue({ files: [], availableYears: [],
      sourceYears: [{ year: 2020, fromDate: '2020-01-01', toDate: '2020-12-31', inDefaultSelection: false }], omittedYears: [], failedYears: [] })
    ;({ body } = await parseJsonResponse<{ error: { code: string; message: string; message_en: string } }>(await handler(request(), buildCtx())))
    expect(body.error.code).toBe('PROVIDER_SIE_NO_YEARS')
    expect(body.error.message_en).toBe('No fiscal years are in the default selection. Pick the years to fetch in the list.')
    expect(body.error.message).toBe('Inga räkenskapsår ingår i standardurvalet. Välj de år du vill hämta i listan.')
  })

  it('answers expired authentication when every selected export refused the token', async () => {
    ;(fetchProviderSieFiles as Mock).mockResolvedValue({
      files: [], availableYears: [2025, 2026], sourceYears: [], omittedYears: [],
      failedYears: [2025, 2026].map((year) => ({ year, error: 'Unauthorized', code: 'PROVIDER_AUTH_EXPIRED' })),
    })
    const request = createMockRequest('http://localhost/api/extensions/ext/arcim-migration/sie-data', {
      searchParams: { consentId: 'consent-1' },
    })
    const { body } = await parseJsonResponse<{ error: { code: string } }>(await handler(request, buildCtx()))
    expect(body.error.code).toBe('PROVIDER_AUTH_EXPIRED')
  })

  it('answers the first failed year\'s reason, never no-years, when the exports failed for different reasons', async () => {
    ;(fetchProviderSieFiles as Mock).mockResolvedValue({
      files: [], availableYears: [2025, 2026], sourceYears: [], omittedYears: [],
      failedYears: [
        { year: 2025, error: 'Unauthorized', code: 'PROVIDER_AUTH_EXPIRED' },
        { year: 2026, error: 'Unavailable', code: 'PROVIDER_SIE_FETCH_FAILED' },
      ],
    })
    const request = createMockRequest('http://localhost/api/extensions/ext/arcim-migration/sie-data', {
      searchParams: { consentId: 'consent-1' },
    })
    const { body } = await parseJsonResponse<{ error: { code: string } }>(await handler(request, buildCtx()))
    expect(body.error.code).toBe('PROVIDER_AUTH_EXPIRED')
  })

  it('still treats an invalid token as expired authentication', async () => {
    ;(fetchProviderSieFiles as Mock).mockRejectedValue(new BokioApiError('Unauthorized', 401))
    const request = createMockRequest('http://localhost/api/extensions/ext/arcim-migration/sie-data', {
      searchParams: { consentId: 'consent-1' },
    })
    const response = await handler(request, buildCtx())
    const { body } = await parseJsonResponse<{ error: { code: string } }>(response)
    expect(body.error.code).toBe('PROVIDER_AUTH_EXPIRED')
  })
})
