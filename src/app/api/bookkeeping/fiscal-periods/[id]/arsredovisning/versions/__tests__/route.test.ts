import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

// Route path ids are uuids: the route answers its 404 to anything else before it reads.
const PERIOD_1 = '967b285e-2dcb-5661-91f6-68a799845858'

const requireAuthMock = vi.fn()
const requireWriteMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: (...args: unknown[]) => requireWriteMock(...args),
}))
vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: vi.fn(() => ({ rpc: vi.fn() })),
}))
vi.mock('@/lib/bokslut/arsredovisning/model', () => ({
  buildCanonicalAnnualReport: vi.fn(),
}))
vi.mock('@/lib/bokslut/arsredovisning/version-service', () => ({
  createAnnualReportVersion: vi.fn(),
  hasStatementIntegrityErrors: vi.fn(),
  listAnnualReportVersions: vi.fn(),
}))

import { buildCanonicalAnnualReport } from '@/lib/bokslut/arsredovisning/model'
import { createServiceClient } from '@/lib/supabase/server'
import {
  createAnnualReportVersion,
  hasStatementIntegrityErrors,
  listAnnualReportVersions,
} from '@/lib/bokslut/arsredovisning/version-service'
import { GET, POST } from '../route'

const params = { params: Promise.resolve({ id: PERIOD_1 }) }
const version = {
  id: 'version-1',
  version_number: 1,
  status: 'draft',
  framework: 'k2',
  content_hash: 'a'.repeat(64),
  taxonomy_version: '2024-09-12',
  entry_point: 'k2-ab-risbs-2024-09-12',
  finalized_at: null,
  created_at: '2026-07-21T10:00:00Z',
}
const locked = { ...version, status: 'ready_for_signature', finalized_at: '2026-07-21T10:05:00Z' }

function setup() {
  const mock = createQueuedMockSupabase()
  mock.supabase.rpc.mockImplementation(async (name: string) => ({
    data: name === 'acquire_sie_period_read' ? 'lease-1' : null, error: null,
  }))
  requireAuthMock.mockResolvedValue({
    user: { id: 'user-1' },
    supabase: mock.supabase,
    error: null,
  })
  vi.mocked(listAnnualReportVersions).mockResolvedValue([version] as never)
  // A snapshot answers a draft; a finalize the version it locked.
  vi.mocked(createAnnualReportVersion).mockImplementation(async (_client, _userId, _model, finalize) =>
    (finalize ? locked : version) as never,
  )
  vi.mocked(buildCanonicalAnnualReport).mockResolvedValue({
    validation: { ok: true },
  } as never)
  vi.mocked(hasStatementIntegrityErrors).mockReturnValue(false)
  return mock
}

beforeEach(() => {
  vi.clearAllMocks()
  requireWriteMock.mockResolvedValue({ ok: true })
})

describe('annual report versions route', () => {
  it('returns 401 without authentication', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: {},
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    expect((await GET(createMockRequest('/x'), params)).status).toBe(401)
  })

  it('returns 400 for an invalid action', async () => {
    setup()
    const response = await POST(
      createMockRequest('/x', { method: 'POST', body: { action: 'delete' } }),
      params,
    )
    expect(response.status).toBe(400)
  })

  it('rejects a client-supplied dividend override', async () => {
    setup()
    const response = await POST(
      createMockRequest('/x', {
        method: 'POST',
        body: { action: 'finalize', proposed_dividend: 100 },
      }),
      params,
    )
    expect(response.status).toBe(400)
    expect(buildCanonicalAnnualReport).not.toHaveBeenCalled()
  })

  it('returns 404 for another company period', async () => {
    const { enqueue } = setup()
    enqueue({ data: null })
    expect((await GET(createMockRequest('/x'), params)).status).toBe(404)
  })

  it('answers 404 PERIOD_NOT_FOUND for an id that is not a uuid, before it reads or locks', async () => {
    // POST answered 500: Postgres refused the id in the period filter.
    const { supabase, calls } = setup()
    const malformed = { params: Promise.resolve({ id: 'new' }) }
    for (const response of [
      await GET(createMockRequest('/x'), malformed),
      await POST(createMockRequest('/x', { method: 'POST', body: { action: 'finalize' } }), malformed),
    ]) {
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)
      expect(status).toBe(404)
      expect(body.error.code).toBe('PERIOD_NOT_FOUND')
    }
    expect(calls.some((call) => call.table === 'fiscal_periods')).toBe(false)
    expect(supabase.rpc).not.toHaveBeenCalledWith('acquire_sie_period_read', expect.anything())
    expect(buildCanonicalAnnualReport).not.toHaveBeenCalled()
    expect(createAnnualReportVersion).not.toHaveBeenCalled()
  })

  it('returns 404 when finalizing another company period', async () => {
    const { enqueue } = setup()
    enqueue({ data: null })
    const response = await POST(
      createMockRequest('/x', { method: 'POST', body: { action: 'finalize' } }),
      params,
    )
    expect(response.status).toBe(404)
    expect(createAnnualReportVersion).not.toHaveBeenCalled()
  })

  it('lists immutable versions', async () => {
    const { enqueue } = setup()
    enqueue({ data: { id: PERIOD_1 } })
    const { body } = await parseJsonResponse<{ data: Array<typeof version> }>(
      await GET(createMockRequest('/x'), params),
    )
    expect(body.data[0].content_hash).toHaveLength(64)
  })

  it('creates a finalized version through the canonical model', async () => {
    const { enqueue } = setup()
    enqueue({ data: { id: PERIOD_1 } })
    const response = await POST(
      createMockRequest('/x', { method: 'POST', body: { action: 'finalize' } }),
      params,
    )
    expect(response.status).toBe(201)
    expect(buildCanonicalAnnualReport).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      PERIOD_1,
      expect.objectContaining({ stage: 'signing' }),
    )
    expect(createAnnualReportVersion).toHaveBeenCalledWith(
      expect.anything(),
      'user-1',
      expect.anything(),
      true,
    )
  })

  it.each(['snapshot', 'finalize'] as const)(
    'rejects an inconsistent report before creating a %s version',
    async (action) => {
      const { enqueue } = setup()
      enqueue({ data: { id: PERIOD_1 } })
      vi.mocked(hasStatementIntegrityErrors).mockReturnValue(true)
      vi.mocked(buildCanonicalAnnualReport).mockResolvedValue({
        validation: {
          ok: false,
          issues: [{ code: 'AR-RESULT-MISMATCH', severity: 'error' }],
        },
      } as never)

      const { status, body } = await parseJsonResponse<{
        error: { code: string; message: string; message_en: string }
      }>(
        await POST(
          createMockRequest('/x', { method: 'POST', body: { action } }),
          params,
        ),
      )

      expect(status).toBe(409)
      expect(body.error).toEqual(
        expect.objectContaining({
          code: 'ARSREDOVISNING_INCOMPLETE',
          message: expect.any(String),
          message_en: expect.any(String),
        }),
      )
      expect(createAnnualReportVersion).not.toHaveBeenCalled()
    },
  )

  it('answers the reason the database refused the lock (409), not a plain 500', async () => {
    // version-service gives the lock RPC's refusal its code; it reached the
    // person as "Något gick fel".
    const { enqueue } = setup()
    enqueue({ data: { id: PERIOD_1 } })
    vi.mocked(createAnnualReportVersion).mockRejectedValue(
      Object.assign(new Error('Failed to create annual report version: Annual report version requires at least one signer slot'), {
        code: 'ARSREDOVISNING_INCOMPLETE',
      }),
    )
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await POST(createMockRequest('/x', { method: 'POST', body: { action: 'finalize' } }), params),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('ARSREDOVISNING_INCOMPLETE')
  })

  it('accepts a VD as the fastställelseintyg signer', async () => {
    const { enqueue } = setup()
    enqueue({ data: { id: PERIOD_1 } })
    const response = await POST(
      createMockRequest('/x', {
        method: 'POST',
        body: {
          action: 'finalize',
          certificate_signer: {
            first_name: 'Anna',
            last_name: 'Andersson',
            role: 'VD',
          },
        },
      }),
      params,
    )
    expect(response.status).toBe(201)
    expect(buildCanonicalAnnualReport).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      PERIOD_1,
      expect.objectContaining({
        undertecknare: expect.objectContaining({ role: 'VD' }),
      }),
    )
  })

  const lock = () => POST(createMockRequest('/x', { method: 'POST', body: { action: 'finalize' } }), params)
  const lockAndRead = async () =>
    parseJsonResponse<{ data?: { id: string }; error?: { code: string; message: string; details: Record<string, unknown> } }>(
      await lock(),
    )

  it('locks nothing when the content is that of a superseded version, and says what to change', async () => {
    const { enqueue } = setup()
    enqueue({ data: { id: 'period-1' } })
    vi.mocked(createAnnualReportVersion).mockResolvedValue({ ...locked, status: 'superseded' } as never)
    const { status, body } = await lockAndRead()
    expect(status).toBe(409)
    expect(body.error).toMatchObject({
      code: 'ARSREDOVISNING_CONTENT_MATCHES_EARLIER_VERSION',
      message: expect.stringContaining('Spara bedömningen under Omfattning och regelverk igen'),
      details: { annual_report_version_id: 'version-1', version_number: 1, status: 'superseded' },
    })
  })

  it.each([
    ['filed', 'Ingen ny version behövs: innehållet är redan inskickat till Bolagsverket som version 4.'],
    ['registered', 'Ingen ny version behövs: innehållet är redan registrerat hos Bolagsverket som version 4.'],
  ] as const)(
    'locks nothing when the content is that of a %s version, and says no new version is needed',
    async (status, message) => {
      const { enqueue } = setup()
      enqueue({ data: { id: 'period-1' } })
      vi.mocked(createAnnualReportVersion).mockResolvedValue({ ...locked, version_number: 4, status } as never)
      const { status: httpStatus, body } = await lockAndRead()
      expect(httpStatus).toBe(409)
      // Never the advice to lock again: a new version on a year at Bolagsverket reads as unsigned.
      expect(body.error).toEqual(
        expect.objectContaining({
          code: 'ARSREDOVISNING_CONTENT_ALREADY_FILED',
          message,
          details: { annual_report_version_id: 'version-1', version_number: 4, status },
        }),
      )
    },
  )

  it('locks nothing when the content is that of a version a later lock replaced', async () => {
    const { enqueue, findCall } = setup()
    enqueue({ data: { id: 'period-1' } })
    // A draft saved between two locks left version 1 out for signature next to version 3.
    enqueue({ data: [{ id: 'version-3', version_number: 3 }] })
    const { status, body } = await lockAndRead()
    expect(status).toBe(409)
    expect(body.error?.code).toBe('ARSREDOVISNING_CONTENT_MATCHES_EARLIER_VERSION')
    expect(findCall('annual_report_versions', 'gt')).toEqual(['finalized_at', locked.finalized_at])
  })

  it('answers the version out for signature again when its content is unchanged', async () => {
    const { enqueue } = setup()
    enqueue({ data: { id: 'period-1' } })
    enqueue({ data: [] })
    const { status, body } = await lockAndRead()
    expect(status).toBe(201)
    expect(body.data?.id).toBe('version-1')
  })

  it('answers a signed version locked again with unchanged content as it is', async () => {
    const { enqueue } = setup()
    enqueue({ data: { id: 'period-1' } })
    enqueue({ data: [] })
    vi.mocked(createAnnualReportVersion).mockResolvedValue({ ...locked, status: 'signed' } as never)
    expect((await lock()).status).toBe(201)
  })

  it('answers a lock that went through when the read for a later lock fails, and still cancels the superseded BankID signing', async () => {
    const { enqueue } = setup()
    enqueue({ data: { id: 'period-1' } })
    enqueue({ data: null, error: { message: 'connection reset' } })
    // The trusted client the lock wrote with: the superseded versions' open BankID signing is cancelled through it.
    const service = createQueuedMockSupabase()
    service.enqueue({ data: [] })
    vi.mocked(createServiceClient).mockReturnValueOnce(service.supabase as never)
    const { status, body } = await lockAndRead()
    expect(status).toBe(201)
    expect(body.data?.id).toBe('version-1')
    expect(service.findCalls('annual_report_versions', 'eq')).toContainEqual(['status', 'superseded'])
  })
})
