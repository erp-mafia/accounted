/**
 * A connection the database did not hand out just now is not a connection
 * that is gone. supabase-js does not throw: a read that failed answers
 * { data: null, error }, and the routes looked at the missing row alone. They
 * told the user that the connection did not exist, or had to be made again,
 * and the page never asks again after such an answer.
 */
import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest'
import type { ExtensionContext } from '@/lib/extensions/types'
import { createMockRequest, createTableMockSupabase, parseJsonResponse } from '@/tests/helpers'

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
  providerSupportsSie: vi.fn().mockReturnValue(false),
  fetchProviderSieFiles: vi.fn(),
  getAllowedFiscalYears: vi.fn().mockReturnValue([]),
  FiscalYearSelectionError: class FiscalYearSelectionError extends Error {},
  MAX_SELECTED_FISCAL_YEARS: 6,
}))

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn() }))

import { dbError } from '@/lib/errors/db-error'
import { arcimMigrationExtension } from '../index'
import { acceptConsent, deleteConsent, fetchCompanyInfoDirect, getConsent, resolveConsent } from '../lib/provider-client'

type RouteHandler = (request: Request, ctx?: ExtensionContext) => Promise<Response>
const route = (method: string, path: string) =>
  (arcimMigrationExtension.apiRoutes ?? []).find((r) => r.method === method && r.path === path)!.handler as RouteHandler

const UNREAD = { message: 'canceling statement due to statement timeout', code: '57014' }
const NO_ID = { message: 'invalid input syntax for type uuid: "x"', code: '22P02' }

function ctxWith(tables: Parameters<typeof createTableMockSupabase>[0]): ExtensionContext {
  return {
    supabase: createTableMockSupabase(tables).supabase,
    companyId: 'company-1',
    userId: 'user-1',
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as ExtensionContext
}

const answer = async (response: Response) => {
  const { status, body } = await parseJsonResponse<{ error?: { code: string }; success?: boolean }>(response)
  return { status, code: body.error?.code, success: body.success }
}

beforeEach(() => {
  vi.clearAllMocks()
  ;(getConsent as Mock).mockResolvedValue({ id: 'consent-1', status: 1, provider: 'visma' })
  ;(resolveConsent as Mock).mockResolvedValue({ consent: { provider: 'visma' }, accessToken: 'tok' })
  ;(fetchCompanyInfoDirect as Mock).mockResolvedValue(null)
})

describe.each([
  { method: 'POST', path: '/accept', failed: 'PROVIDER_ACCEPT_FAILED', act: acceptConsent },
  { method: 'DELETE', path: '/disconnect', failed: 'PROVIDER_DISCONNECT_FAILED', act: deleteConsent },
])('$method $path', ({ method, path, failed, act }) => {
  const call = async (consents: { data?: unknown; error?: unknown }) =>
    answer(await route(method, path)(
      createMockRequest(`http://localhost/api/extensions/ext/arcim-migration${path}`, { method, body: { consentId: 'consent-1' } }),
      ctxWith({ provider_consents: consents }),
    ))

  it('says that it failed when the connection could not be read, and changes nothing', async () => {
    expect(await call({ error: UNREAD })).toMatchObject({ status: 500, code: failed })
    expect(act).not.toHaveBeenCalled()
  })

  it('answers 404 for a connection the company does not have, and for an id that is no id', async () => {
    expect(await call({ data: null })).toMatchObject({ status: 404, code: 'PROVIDER_CONSENT_NOT_FOUND' })
    expect(await call({ error: NO_ID })).toMatchObject({ status: 404, code: 'PROVIDER_CONSENT_NOT_FOUND' })
    expect(act).not.toHaveBeenCalled()
  })

  it('goes through for one it has', async () => {
    expect(await call({ data: { id: 'consent-1' } })).toEqual({ status: 200, code: undefined, success: true })
    expect(act).toHaveBeenCalledWith('consent-1')
  })
})

describe('the reads before a migration', () => {
  const get = async (path: string, tables: Parameters<typeof createTableMockSupabase>[0] = {}) =>
    answer(await route('GET', path)(
      createMockRequest(`http://localhost/api/extensions/ext/arcim-migration${path}`, { searchParams: { consentId: 'consent-1' } }),
      ctxWith(tables),
    ))

  it.each(['/preview', '/sie-data'])('GET %s answers a 5xx, which the page asks again, when the connection could not be read', async (path) => {
    ;(resolveConsent as Mock).mockRejectedValue(dbError(UNREAD, 'The provider connection could not be read'))

    const { status, code } = await get(path)

    expect(status).toBeGreaterThanOrEqual(500)
    expect(['PROVIDER_CONSENT_NOT_FOUND', 'PROVIDER_AUTH_EXPIRED']).not.toContain(code)
  })

  it('GET /preview does not answer "no imported ledger" when the imports could not be read', async () => {
    expect(await get('/preview', { sie_imports: { error: UNREAD } })).toMatchObject({ status: 500, code: 'PROVIDER_PREVIEW_FAILED' })
    expect(await get('/preview', { sie_imports: { data: [], count: 0 } })).toMatchObject({ status: 200 })
  })
})
