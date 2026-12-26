import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExtensionContext } from '@/lib/extensions/types'
import { createMockSupabase } from '@/tests/helpers'
const { after, serviceRpc, worker, ensureIdentity, MismatchError } = vi.hoisted(() => ({
  after: vi.fn(), serviceRpc: vi.fn(), worker: vi.fn(), ensureIdentity: vi.fn(),
  MismatchError: class extends Error {
    constructor(public expectedOrgNumber: string, public actualOrgNumber: string, public actualCompanyName: string | null) { super('mismatch') }
  },
}))
vi.mock('next/server', async importOriginal => ({ ...await importOriginal<typeof import('next/server')>(), after }))
vi.mock('@/lib/auth/api-keys', () => ({ createServiceClientNoCookies: () => ({ rpc: serviceRpc }) }))
vi.mock('../migration-job-worker', () => ({
  runProviderMigrationWorker: worker,
  failureCode: (e: Error) => e.message.match(/MIGRATION_[A-Z_]+/)?.[0] ?? 'MIGRATION_RETRY',
}))
vi.mock('../provider-client', () => ({ ensureConsentSourceIdentity: ensureIdentity, ProviderCompanyMismatchError: MismatchError }))
import { migrationJobRoutes } from '../migration-job-routes'
import { dbError } from '@/lib/errors/db-error'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { failureEndsPolling } from '@/lib/http/failed-request'
import { VismaApiError } from '@/lib/providers/visma/client'
const id = '5c4da29a-b51a-44ef-9705-fcf437d6c658'
const route = (method: string, path = '/migration-jobs') => migrationJobRoutes.find(r => r.method === method && r.path === path)!.handler
const request = (body: unknown) => new Request('http://localhost/api/extensions/ext/arcim-migration/migration-jobs', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
})
function context() {
  const mock = createMockSupabase()
  const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn() }
  return { ...mock, log, ctx: { supabase: mock.supabase, companyId: 'company', userId: 'user', log } as unknown as ExtensionContext }
}
beforeEach(() => { vi.clearAllMocks(); ensureIdentity.mockResolvedValue('present') })
describe('migration job API', () => {
  it('validates resources and rejects client-supplied company or fiscal scope', async () => {
    for (const body of [{ consentId: id, resources: [] }, { consentId: id, resources: ['journalEntries'] },
      { consentId: id, resources: ['customers'], companyId: 'foreign' }, { consentId: id, resources: ['customers'], scope: {} },
      { consentId: id, resources: ['supplierInvoices'], allSupplierInvoices: 'yes' }]) {
      expect((await route('POST')(request(body), context().ctx)).status).toBe(400)
    }
    expect(serviceRpc).not.toHaveBeenCalled()
  })
  it('does not enqueue a foreign or missing consent', async () => {
    const { ctx, mockResult } = context(); mockResult({ data: null })
    expect((await route('POST')(request({ consentId: id, resources: ['customers'] }), ctx)).status).toBe(404)
    expect(serviceRpc).not.toHaveBeenCalled()
    expect(after).not.toHaveBeenCalled()
  })
  it('returns 202 with a durable job before running provider work', async () => {
    const { ctx, mockResult } = context(); mockResult({ data: [{ fiscal_year_start: '2025-01-01', fiscal_year_end: '2025-12-31' }] })
    serviceRpc.mockResolvedValue({ data: { id }, error: null })
    const response = await route('POST')(request({ consentId: id, resources: ['salesInvoices', 'customers', 'customers'] }), ctx)
    expect(response.status).toBe(202)
    expect(await response.json()).toEqual({ data: { jobId: id } })
    expect(serviceRpc).toHaveBeenCalledWith('create_provider_migration_job', {
      p_company_id: 'company', p_user_id: 'user', p_consent_id: id,
      p_resources: ['customers', 'salesInvoices'], p_scope: { start: '2025-01-01', end: '2025-12-31' },
    })
    expect(after).toHaveBeenCalledOnce()
    expect(worker).not.toHaveBeenCalled()
  })
  it('puts a request for paid supplier invoices on the job scope, only with supplier invoices selected', async () => {
    const { ctx, mockResult } = context(); mockResult({ data: [{ fiscal_year_start: '2025-01-01', fiscal_year_end: '2025-12-31' }] })
    serviceRpc.mockResolvedValue({ data: { id }, error: null })
    expect((await route('POST')(request({ consentId: id, resources: ['supplierInvoices'], allSupplierInvoices: true }), ctx)).status).toBe(202)
    expect((await route('POST')(request({ consentId: id, resources: ['customers'], allSupplierInvoices: true }), ctx)).status).toBe(202)
    expect((await route('POST')(request({ consentId: id, resources: ['supplierInvoices'] }), ctx)).status).toBe(202)
    expect(serviceRpc.mock.calls.map(([, args]) => args.p_scope)).toEqual([
      { start: '2025-01-01', end: '2025-12-31', allSupplierInvoices: true },
      { start: '2025-01-01', end: '2025-12-31' },
      { start: '2025-01-01', end: '2025-12-31' },
    ])
  })
  // 2026-11-09: a new company started the register fetch nine times in 50
  // minutes without an imported ledger, read "Importen kunde inte fortsätta.
  // Dina sparade framsteg finns kvar." each time, and never imported anything.
  it('requires a completed SIE import even for a direct API caller, and says so', async () => {
    const { ctx, mockResult } = context(); mockResult({ data: [] })
    const response = await route('POST')(request({ consentId: id, resources: ['customers'] }), ctx)
    expect(response.status).toBe(400)
    const { error } = await response.json()
    expect(error.code).toBe('PROVIDER_SIE_IMPORT_REQUIRED')
    expect(error.message).toBe(getErrorEntry('PROVIDER_SIE_IMPORT_REQUIRED')!.message_sv)
    expect(error.message).not.toContain('kunde inte fortsätta')
    expect(serviceRpc).not.toHaveBeenCalled()
  })
  it.each(['run', 'retry'])('does not %s an inaccessible job', async action => {
    const { ctx, mockResult } = context(); mockResult({ data: null })
    expect((await route('POST', `/migration-jobs/${action}`)(request({ jobId: id }), ctx)).status).toBe(404)
    expect(serviceRpc).not.toHaveBeenCalled()
    expect(after).not.toHaveBeenCalled()
  })
  it('returns 404 instead of foreign-job metadata', async () => {
    const { ctx, mockResult } = context(); mockResult({ data: null })
    expect((await route('GET')(new Request(`http://localhost/api/jobs?jobId=${id}`), ctx)).status).toBe(404)
  })
  // The progress screens stop polling at that 404 (failureEndsPolling), so it
  // must mean the job is not there, never that it could not be read.
  it('answers a job it does not have with the 404 that ends a poll, and a failed read with none', async () => {
    const missing = context(); missing.mockResult({ data: null })
    expect(failureEndsPolling(await route('GET')(new Request(`http://localhost/api/jobs?jobId=${id}`), missing.ctx))).toBe(true)
    const unread = context(); unread.mockResult({ data: null, error: { message: 'canceling statement due to statement timeout' } })
    await expect(route('GET')(new Request(`http://localhost/api/jobs?jobId=${id}`), unread.ctx)).rejects.toThrow('statement timeout')
  })
})

it('does not create a new import when retrying an already completed job with a renewed consent', async () => {
  const { ctx, mockResult } = context(); mockResult({ data: { id, state: 'completed' } })
  expect((await route('POST', '/migration-jobs/retry')(request({ jobId: id, consentId: id }), ctx)).status).toBe(409)
  expect(serviceRpc).not.toHaveBeenCalled()
  expect(after).not.toHaveBeenCalled()
})

describe('source identity before the job is created', () => {
  const imports = { data: [{ fiscal_year_start: '2025-01-01', fiscal_year_end: '2025-12-31' }] }

  it('fills the consent identity before calling the RPC', async () => {
    const { ctx, mockResult } = context(); mockResult(imports)
    ensureIdentity.mockResolvedValue('filled')
    serviceRpc.mockResolvedValue({ data: { id }, error: null })
    expect((await route('POST')(request({ consentId: id, resources: ['customers'] }), ctx)).status).toBe(202)
    expect(ensureIdentity).toHaveBeenCalledWith('company', id)
    expect(ensureIdentity.mock.invocationCallOrder[0]).toBeLessThan(serviceRpc.mock.invocationCallOrder[0]!)
  })

  it('refuses with 422 and creates nothing when the credentials open another company', async () => {
    const { ctx, mockResult } = context(); mockResult(imports)
    ensureIdentity.mockRejectedValue(new MismatchError('5560160680', '5567037485', 'Annat Bolag AB'))
    const response = await route('POST')(request({ consentId: id, resources: ['customers'] }), ctx)
    expect(response.status).toBe(422)
    const { error } = await response.json()
    expect(error.code).toBe('PROVIDER_COMPANY_MISMATCH')
    expect(error.message).toContain('Annat Bolag AB (org.nr 556703-7485)')
    expect(serviceRpc).not.toHaveBeenCalled()
  })

  it('leaves an identity the provider did not hand out to the RPC instead of failing the request itself', async () => {
    const { ctx, mockResult } = context(); mockResult(imports)
    ensureIdentity.mockResolvedValue('unavailable')
    serviceRpc.mockResolvedValue({ data: { id }, error: null })
    expect((await route('POST')(request({ consentId: id, resources: ['customers'] }), ctx)).status).toBe(202)
  })

  // The RPC then refused as MIGRATION_SOURCE_IDENTITY_MISSING: the provider
  // had not handed out the org number, connect again.
  it('does not go on to the RPC when the connection could not be read', async () => {
    const { ctx, mockResult } = context(); mockResult(imports)
    ensureIdentity.mockRejectedValue(dbError({ message: 'canceling statement due to statement timeout', code: '57014' }))
    const response = await route('POST')(request({ consentId: id, resources: ['customers'] }), ctx)
    expect(response.status).toBe(500)
    expect((await response.json()).error.code).toBe('MIGRATION_LOOKUP_FAILED')
    expect(serviceRpc).not.toHaveBeenCalled()
    expect(after).not.toHaveBeenCalled()
  })

  // 2026-11-05: Visma's company information answered "No access to module:
  // api_standard". The fetch left it to the RPC, which refused as "identity
  // missing", read as "Importen kunde inte fortsätta".
  it('answers a subscription refusal during the identity lookup with its own sentence', async () => {
    const { ctx, mockResult } = context(); mockResult(imports)
    ensureIdentity.mockRejectedValue(new VismaApiError('Visma API error: 403 Forbidden', 403,
      '{"ErrorCode":4002,"DeveloperErrorMessage":"ForbiddenRequestException - No access to module: api_standard"}'))
    const response = await route('POST')(request({ consentId: id, resources: ['customers'] }), ctx)
    const { error } = await response.json()
    expect(error.code).toBe('PROVIDER_API_MODULE_INACTIVE')
    expect(error.message).toBe(getErrorEntry('PROVIDER_API_MODULE_INACTIVE')!.message_sv)
    expect(serviceRpc).not.toHaveBeenCalled()
    expect(after).not.toHaveBeenCalled()
  })

  it('logs the RPC failure code on a 409, not just the status', async () => {
    const { ctx, log, mockResult } = context(); mockResult(imports)
    ensureIdentity.mockResolvedValue('unavailable')
    serviceRpc.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'MIGRATION_SOURCE_IDENTITY_MISSING' } })
    const response = await route('POST')(request({ consentId: id, resources: ['customers'] }), ctx)
    expect(response.status).toBe(409)
    const { error } = await response.json()
    expect(error.code).toBe('MIGRATION_SOURCE_IDENTITY_MISSING')
    expect(error.message).toContain('lämnade inte ut företagets organisationsnummer')
    expect(log.warn).toHaveBeenCalledWith('create_provider_migration_job refused', {
      consentId: id, failure: 'MIGRATION_SOURCE_IDENTITY_MISSING', pgCode: 'P0001',
    })
    expect(after).not.toHaveBeenCalled()
  })

  // crm#2002: the onboarding import read "Importen kunde inte fortsätta" when
  // an earlier register fetch still waited for its review.
  it('says why a new fetch waits for the open one, and where to finish it', async () => {
    const { ctx, mockResult } = context(); mockResult(imports)
    serviceRpc.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'MIGRATION_ALREADY_ACTIVE' } })
    const response = await route('POST')(request({ consentId: id, resources: ['salesInvoices'] }), ctx)
    expect(response.status).toBe(409)
    const { error } = await response.json()
    expect(error.code).toBe('MIGRATION_ALREADY_ACTIVE')
    expect(error.message).toBe(getErrorEntry('MIGRATION_ALREADY_ACTIVE')!.message_sv)
    expect(error.message).toContain('Import och flytt')
    expect(error.message).not.toContain('kunde inte fortsätta')
    expect(after).not.toHaveBeenCalled()
  })

  it('fills the identity of a renewed consent before resuming a job with it', async () => {
    const { ctx, mockResult } = context()
    mockResult({ data: { id, state: 'needs_attention', resources: ['customers'], fiscal_year_scope: null } })
    serviceRpc.mockResolvedValue({ data: { id }, error: null })
    expect((await route('POST', '/migration-jobs/retry')(request({ jobId: id, consentId: id }), ctx)).status).toBe(202)
    expect(ensureIdentity).toHaveBeenCalledWith('company', id)
    expect(serviceRpc).toHaveBeenCalledWith('create_provider_migration_job', expect.objectContaining({ p_consent_id: id }))
  })
})
