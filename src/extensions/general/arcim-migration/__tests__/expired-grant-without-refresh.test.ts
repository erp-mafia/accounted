import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { createMockRequest, createMockSupabase, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'
import { eventBus } from '@/lib/events/bus'
import type { ExtensionContext } from '@/lib/extensions/types'

/**
 * A provider connection whose access token has expired and that holds no
 * refresh token cannot be renewed: only connecting the provider again can.
 * Seen in production on 2026-12-15 with a Visma connection: resolveConsent
 * threw a plain object, /preview and /import-documents answered a generic 500,
 * and the page retried the slice instead of offering the reconnect.
 *
 * These run the real resolveConsent (and the real import for the underlag
 * door) against stored rows, so the answer is the one a member gets.
 */

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
  createServiceClient: vi.fn(),
}))

vi.mock('../lib/migration-orchestrator', () => ({
  executeMigration: vi.fn(),
}))

vi.mock('../lib/sie-fetcher', () => ({
  providerSupportsSie: vi.fn().mockReturnValue(false),
  fetchProviderSieFiles: vi.fn(),
  getAllowedFiscalYears: vi.fn().mockReturnValue([]),
  FiscalYearSelectionError: class FiscalYearSelectionError extends Error {},
  MAX_SELECTED_FISCAL_YEARS: 6,
}))

vi.mock('@/lib/providers/visma/oauth', () => ({
  refreshVismaToken: vi.fn(),
}))

// Only the reads that would reach the provider are stubbed; resolveConsent
// is the real one.
vi.mock('../lib/provider-client', async () => {
  const { resolveConsent } = await vi.importActual<typeof import('@/lib/providers/resolve-consent')>(
    '@/lib/providers/resolve-consent',
  )
  return {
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
    resolveConsent,
    fetchCompanyInfoDirect: vi.fn(),
    ProviderTokenInvalidError: class ProviderTokenInvalidError extends Error {},
    ProviderCompanyMismatchError: class ProviderCompanyMismatchError extends Error {},
    ConsentNotFoundError: class ConsentNotFoundError extends Error {},
  }
})

import { arcimMigrationExtension } from '../index'
import { createServiceClient } from '@/lib/supabase/server'
import { refreshVismaToken } from '@/lib/providers/visma/oauth'
import { sealConsentToken } from '@/lib/providers/consent-tokens'
import { fetchCompanyInfoDirect, getConsent } from '../lib/provider-client'

type RouteHandler = (request: Request, ctx?: ExtensionContext) => Promise<Response>

function route(method: string, path: string): RouteHandler {
  return (arcimMigrationExtension.apiRoutes ?? []).find((r) => r.method === method && r.path === path)!
    .handler as RouteHandler
}

const previewHandler = route('GET', '/preview')
const importDocumentsHandler = route('POST', '/import-documents')

const vismaConsent = { id: 'consent-1', company_id: 'company-1', provider: 'visma', status: 1 }

/** A Visma token row as stored: sealed, and here without a refresh token. */
function vismaTokens(expiresAt: string, refreshToken: string | null) {
  return {
    consent_id: 'consent-1',
    credential_revision: 'revision-1',
    access_token: sealConsentToken('visma-access'),
    refresh_token: refreshToken === null ? null : sealConsentToken(refreshToken),
    token_expires_at: expiresAt,
    provider_company_id: null,
  }
}

const EXPIRED = '2026-12-15T10:00:00.000Z'
const VALID = '2999-01-01T00:00:00.000Z'

type Log = { info: Mock; warn: Mock; error: Mock }

function buildCtx(): { ctx: ExtensionContext; log: Log; set: Mock } {
  const { supabase, mockResult } = createMockSupabase()
  // The preview counts completed ledger imports at the end of its happy path.
  mockResult({ count: 0 })
  ;(supabase as unknown as { auth: unknown }).auth = {
    getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'user-1' } } }),
  }
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const set = vi.fn().mockResolvedValue(undefined)
  const ctx = {
    supabase,
    companyId: 'company-1',
    userId: 'user-1',
    log,
    settings: { get: vi.fn().mockResolvedValue(null), set, clear: vi.fn() },
  } as unknown as ExtensionContext
  return { ctx, log, set }
}

function previewRequest(consentId: string | null = 'consent-1') {
  return createMockRequest('http://localhost/api/extensions/ext/arcim-migration/preview', {
    searchParams: consentId ? { consentId } : {},
  })
}

function importDocumentsRequest(body: Record<string, unknown> = { consentId: 'consent-1' }) {
  return createMockRequest('http://localhost/api/extensions/ext/arcim-migration/import-documents', {
    method: 'POST',
    body,
  })
}

let service: ReturnType<typeof createQueuedMockSupabase>

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  vi.stubEnv('PERSONNUMMER_ENCRYPTION_KEY', 'test-personnummer-key')
  service = createQueuedMockSupabase()
  vi.mocked(createServiceClient).mockReturnValue(service.supabase as never)
  ;(getConsent as Mock).mockResolvedValue({ id: 'consent-1', status: 1, provider: 'visma' })
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('GET /preview with a Visma connection that cannot be renewed', () => {
  it('answers 401 PROVIDER_AUTH_EXPIRED, the code the page offers its reconnect for, at warn', async () => {
    service.enqueue({ data: [vismaConsent] })
    service.enqueue({ data: [vismaTokens(EXPIRED, null)] })
    const { ctx, log } = buildCtx()

    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(
      await previewHandler(previewRequest(), ctx),
    )

    expect(status).toBe(401)
    expect(body.error.code).toBe('PROVIDER_AUTH_EXPIRED')
    expect(body.error.message).toContain('Anslut igen')
    expect(refreshVismaToken).not.toHaveBeenCalled()
    expect(log.error).not.toHaveBeenCalled()
    expect(log.warn).toHaveBeenCalledWith('arcim preview failed', expect.anything())
  })

  it('answers 400 without a connection id', async () => {
    const { ctx } = buildCtx()

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await previewHandler(previewRequest(null), ctx),
    )

    expect(status).toBe(400)
    expect(body.error.code).toBe('VALIDATION_ERROR')
  })

  it('answers 404 PROVIDER_CONSENT_NOT_FOUND when the connection is gone', async () => {
    service.enqueue({ data: [] })
    const { ctx } = buildCtx()

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await previewHandler(previewRequest(), ctx),
    )

    expect(status).toBe(404)
    expect(body.error.code).toBe('PROVIDER_CONSENT_NOT_FOUND')
  })

  it('serves the preview while the token is still valid, refresh token or not', async () => {
    service.enqueue({ data: [vismaConsent] })
    service.enqueue({ data: [vismaTokens(VALID, null)] })
    ;(fetchCompanyInfoDirect as Mock).mockResolvedValue(null)
    const { ctx } = buildCtx()

    const { status, body } = await parseJsonResponse<{ consent: { provider: string } }>(
      await previewHandler(previewRequest(), ctx),
    )

    expect(status).toBe(200)
    expect(body.consent.provider).toBe('visma')
    expect(fetchCompanyInfoDirect).toHaveBeenCalledWith('visma', 'visma-access', null)
  })
})

describe('POST /import-documents with a Visma connection that cannot be renewed', () => {
  it('answers 401 PROVIDER_AUTH_EXPIRED instead of a 500 the page retries, and marks the run for a reconnect', async () => {
    service.enqueue({ data: [vismaConsent] })
    service.enqueue({ data: [vismaTokens(EXPIRED, null)] })
    const { ctx, log, set } = buildCtx()

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await importDocumentsHandler(importDocumentsRequest(), ctx),
    )

    expect(status).toBe(401)
    expect(body.error.code).toBe('PROVIDER_AUTH_EXPIRED')
    // The connections list reads this mark and offers "Koppla Visma igen".
    expect(set).toHaveBeenCalledWith(
      'document_import_run',
      expect.objectContaining({ provider: 'visma', needsReconnect: true, complete: false }),
    )
    expect(log.error).not.toHaveBeenCalled()
    expect(log.warn).toHaveBeenCalledWith(
      'arcim import-documents stopped: the provider refused the connection',
      expect.objectContaining({ code: 'PROVIDER_AUTH_EXPIRED' }),
    )
  })

  it('answers 400 without a connection id', async () => {
    const { ctx } = buildCtx()

    const response = await importDocumentsHandler(importDocumentsRequest({}), ctx)

    expect(response.status).toBe(400)
  })

  it('answers 404 PROVIDER_CONSENT_NOT_FOUND when the connection is gone', async () => {
    service.enqueue({ data: [] })
    const { ctx, set } = buildCtx()

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await importDocumentsHandler(importDocumentsRequest(), ctx),
    )

    expect(status).toBe(404)
    expect(body.error.code).toBe('PROVIDER_CONSENT_NOT_FOUND')
    expect(set).not.toHaveBeenCalled()
  })
})
