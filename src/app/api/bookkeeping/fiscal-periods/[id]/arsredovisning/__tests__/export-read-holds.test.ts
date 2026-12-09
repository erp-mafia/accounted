import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

// Route path ids are uuids: the route answers its 404 to anything else before it reads.
const PERIOD_1 = '967b285e-2dcb-5661-91f6-68a799845858'
// ?version is a uuid too: anything else answers 400, as v1 does.
const VERSION_1 = '4e7d0c43-9f5e-4a8f-8a43-2f0c1f6f3e11'

const state = vi.hoisted(() => ({ supabase: null as unknown }))
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: vi.fn(async () => ({ user: { id: 'user-1' }, supabase: state.supabase })),
}))
vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: vi.fn(async () => 'company-1') }))
vi.mock('@/lib/auth/require-write', () => ({ requireWritePermission: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: vi.fn(() => ({ service: true })) }))
vi.mock('@react-pdf/renderer', () => ({ renderToBuffer: vi.fn() }))
vi.mock('@/lib/bokslut/arsredovisning/arsredovisning-pdf', () => ({ ArsredovisningPDF: vi.fn() }))
vi.mock('@/lib/bokslut/arsredovisning/arsredovisning-k3-pdf', () => ({ ArsredovisningK3PDF: vi.fn() }))
vi.mock('@/lib/bokslut/arsredovisning/model', () => ({ buildCanonicalAnnualReport: vi.fn() }))
vi.mock('@/lib/bokslut/ixbrl/build-input', () => ({ buildIxbrlInput: vi.fn() }))
vi.mock('@/lib/bokslut/ixbrl/document/generate', () => ({ generateIxbrlDocument: vi.fn() }))
vi.mock('@/lib/bokslut/arsredovisning/version-ixbrl', () => ({ getVersionIxbrlInput: vi.fn() }))
vi.mock('@/lib/bokslut/arsredovisning/version-service', () => ({
  getAnnualReportVersion: vi.fn(),
  createAnnualReportVersion: vi.fn(),
  hasStatementIntegrityErrors: vi.fn(() => false),
  listAnnualReportVersions: vi.fn(),
}))

import { renderToBuffer } from '@react-pdf/renderer'
import { requireAuth } from '@/lib/auth/require-auth'
import { buildCanonicalAnnualReport } from '@/lib/bokslut/arsredovisning/model'
import { buildIxbrlInput } from '@/lib/bokslut/ixbrl/build-input'
import { generateIxbrlDocument } from '@/lib/bokslut/ixbrl/document/generate'
import { getVersionIxbrlInput } from '@/lib/bokslut/arsredovisning/version-ixbrl'
import { createAnnualReportVersion, getAnnualReportVersion } from '@/lib/bokslut/arsredovisning/version-service'
import { GET as pdf } from '../pdf/route'
import { GET as ixbrl } from '../ixbrl/route'
import { POST as createVersion } from '../versions/route'

const params = { params: Promise.resolve({ id: PERIOD_1 }) }
const report = { accounting_framework: 'k2', fiscal_period: { period_end: '2025-12-31' } }
const model = {
  report,
  validation: { ok: true },
  profile: { auditor_report_required: false, auditor_firm_name: null, auditor_opinion: null },
}
const input = { period: { end: '2025-12-31' } }
const version = { id: VERSION_1, summary: { status: 'signed' }, report_data: report }

function request(path: string, action?: string) {
  return new Request(`http://localhost/api/bookkeeping/fiscal-periods/${PERIOD_1}/arsredovisning/${path}`, action ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }),
  } : undefined)
}

function setup(held = false) {
  const mock = createQueuedMockSupabase()
  state.supabase = mock.supabase
  const events: string[] = []
  let active = false
  mock.supabase.rpc.mockImplementation(async (name: string) => {
    if (name === 'acquire_sie_period_read') {
      events.push('acquire')
      if (held) return { data: null, error: { code: '55000', message: 'SIE_IMPORT_HOLD' } }
      active = true
      return { data: 'lease-1', error: null }
    }
    expect(name).toBe('finish_sie_period_read')
    events.push('finish')
    active = false
    return { data: null, error: null }
  })
  return { ...mock, events, isActive: () => active }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(buildCanonicalAnnualReport).mockResolvedValue(model as never)
  vi.mocked(buildIxbrlInput).mockResolvedValue(input as never)
  vi.mocked(renderToBuffer).mockResolvedValue(Buffer.from('annual PDF'))
  vi.mocked(generateIxbrlDocument).mockReturnValue({ xhtml: '<html>annual report</html>', warnings: [] })
  vi.mocked(getAnnualReportVersion).mockResolvedValue(version as never)
  vi.mocked(getVersionIxbrlInput).mockResolvedValue(input as never)
  vi.mocked(createAnnualReportVersion).mockResolvedValue({ id: 'version-1' } as never)
})

describe('annual report import holds', () => {
  it.each([
    ['pdf', pdf], ['pdf?version=', pdf], ['ixbrl', ixbrl], ['ixbrl?download=1', ixbrl],
  ] as const)('blocks live %s before reading or rendering incomplete balances', async (path, handler) => {
    const mock = setup(true)
    const response = await handler(request(path), params)
    expect(response.status).toBe(409)
    expect(mock.events).toEqual(['acquire'])
    expect(buildCanonicalAnnualReport).not.toHaveBeenCalled()
    expect(buildIxbrlInput).not.toHaveBeenCalled()
    expect(renderToBuffer).not.toHaveBeenCalled()
    expect(generateIxbrlDocument).not.toHaveBeenCalled()
  })

  it.each([['pdf', pdf], ['ixbrl?download=1', ixbrl]] as const)(
    'holds the lease throughout live %s construction and rendering', async (path, handler) => {
      const mock = setup()
      vi.mocked(buildCanonicalAnnualReport).mockImplementation(async () => {
        expect(mock.isActive()).toBe(true)
        mock.events.push('build')
        return model as never
      })
      vi.mocked(buildIxbrlInput).mockImplementation(async () => {
        expect(mock.isActive()).toBe(true)
        mock.events.push('build')
        return input as never
      })
      vi.mocked(renderToBuffer).mockImplementation(async () => {
        expect(mock.isActive()).toBe(true)
        mock.events.push('render')
        return Buffer.from('annual PDF')
      })
      vi.mocked(generateIxbrlDocument).mockImplementation(() => {
        expect(mock.isActive()).toBe(true)
        mock.events.push('render')
        return { xhtml: '<html>annual report</html>', warnings: [] }
      })
      const response = await handler(request(path), params)
      expect(response.status).toBe(200)
      expect(mock.events).toEqual(['acquire', 'build', 'render', 'finish'])
      expect(mock.supabase.rpc).toHaveBeenLastCalledWith('finish_sie_period_read', {
        p_company_id: 'company-1', p_token: 'lease-1', p_require_valid: true,
      })
    },
  )

  it.each([[`pdf?version=${VERSION_1}`, pdf], [`ixbrl?version=${VERSION_1}&download=1`, ixbrl]] as const)(
    'keeps frozen %s available without reading live balances', async (path, handler) => {
      const mock = setup(true)
      mock.enqueue({ data: [] }) // The PDF overlays only version-bound signatures.
      const response = await handler(request(path), params)
      expect(response.status).toBe(200)
      expect(response.headers.get('X-Annual-Report-Version')).toBe(VERSION_1)
      expect(mock.supabase.rpc).not.toHaveBeenCalled()
      expect(buildCanonicalAnnualReport).not.toHaveBeenCalled()
      expect(buildIxbrlInput).not.toHaveBeenCalled()
    },
  )

  it.each([['pdf?version=version-1', pdf], ['ixbrl?version=version-1', ixbrl]] as const)(
    'answers 400 for %s, a version that is no uuid, before it reads or leases anything', async (path, handler) => {
      // Postgres refused the id in the version filter, and the route answered 500.
      const mock = setup()
      const response = await handler(request(path), params)
      expect(response.status).toBe(400)
      expect((await response.json()).type).toBe('validation_error')
      expect(mock.supabase.rpc).not.toHaveBeenCalled()
      expect(getAnnualReportVersion).not.toHaveBeenCalled()
      expect(getVersionIxbrlInput).not.toHaveBeenCalled()
    },
  )

  it.each(['snapshot', 'finalize'])('blocks %s before building or persisting a version', async action => {
    const mock = setup(true)
    mock.enqueue({ data: { id: PERIOD_1 } })
    const response = await createVersion(request('versions', action), params)
    expect(response.status).toBe(409)
    expect(buildCanonicalAnnualReport).not.toHaveBeenCalled()
    expect(createAnnualReportVersion).not.toHaveBeenCalled()
  })

  it.each(['snapshot', 'finalize'])('verifies the complete read before persisting a frozen %s', async action => {
    const mock = setup()
    mock.enqueue({ data: { id: PERIOD_1 } })
    vi.mocked(buildCanonicalAnnualReport).mockImplementation(async () => {
      expect(mock.isActive()).toBe(true)
      mock.events.push('build')
      return model as never
    })
    vi.mocked(createAnnualReportVersion).mockImplementation(async (_client, _actor, capturedModel, finalize) => {
      expect(mock.isActive()).toBe(false)
      expect(capturedModel).toBe(model)
      expect(finalize).toBe(action === 'finalize')
      mock.events.push('persist')
      // A finalize answers the version it locked, out for signature.
      return (finalize
        ? { id: 'version-1', status: 'ready_for_signature', finalized_at: '2026-03-01T08:00:00.000Z' }
        : { id: 'version-1', status: 'draft', finalized_at: null }) as never
    })
    const response = await createVersion(request('versions', action), params)
    expect(response.status).toBe(201)
    expect(mock.events).toEqual(['acquire', 'build', 'finish', 'persist'])
  })

  it.each(['snapshot', 'finalize'])('never persists %s when the model read outlives its lease', async action => {
    const mock = setup()
    mock.enqueue({ data: { id: PERIOD_1 } })
    mock.supabase.rpc.mockResolvedValueOnce({ data: 'lease-1', error: null })
      .mockResolvedValueOnce({ data: null, error: { message: 'SIE read lease expired' } })
      .mockResolvedValueOnce({ data: null, error: null })
    const response = await createVersion(request('versions', action), params)
    expect(buildCanonicalAnnualReport).toHaveBeenCalledOnce()
    expect(createAnnualReportVersion).not.toHaveBeenCalled()
    expect(response.status).toBe(500)
    expect(mock.supabase.rpc).toHaveBeenLastCalledWith('finish_sie_period_read', {
      p_company_id: 'company-1', p_token: 'lease-1', p_require_valid: false,
    })
  })

  it('does not return a rendered PDF if the lease expires during generation', async () => {
    const mock = setup()
    mock.supabase.rpc.mockResolvedValueOnce({ data: 'lease-1', error: null })
      .mockResolvedValueOnce({ data: null, error: { message: 'SIE read lease expired' } })
      .mockResolvedValueOnce({ data: null, error: null })
    const response = await pdf(request('pdf'), params)
    expect(renderToBuffer).toHaveBeenCalledOnce()
    expect(response.status).toBe(500)
    expect(response.headers.get('Content-Type')).not.toContain('application/pdf')
    expect(mock.supabase.rpc).toHaveBeenLastCalledWith('finish_sie_period_read', {
      p_company_id: 'company-1', p_token: 'lease-1', p_require_valid: false,
    })
  })
})

describe('the PDF door', () => {
  it('answers 401 without a session', async () => {
    setup()
    vi.mocked(requireAuth).mockResolvedValueOnce({
      error: new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 }),
    } as never)
    expect((await pdf(request(`pdf?version=${VERSION_1}`), params)).status).toBe(401)
    expect(getAnnualReportVersion).not.toHaveBeenCalled()
  })

  it('answers 404 PERIOD_NOT_FOUND for a period id that is no uuid, before it reads or leases', async () => {
    const mock = setup()
    const response = await pdf(request('pdf'), { params: Promise.resolve({ id: 'new' }) })
    expect(response.status).toBe(404)
    expect((await response.json()).error.code).toBe('PERIOD_NOT_FOUND')
    expect(mock.supabase.rpc).not.toHaveBeenCalled()
  })

  it('answers 404 for a version the period does not have', async () => {
    setup()
    vi.mocked(getAnnualReportVersion).mockResolvedValueOnce(null as never)
    const response = await pdf(request(`pdf?version=${VERSION_1}`), params)
    expect(response.status).toBe(404)
    expect(renderToBuffer).not.toHaveBeenCalled()
  })
})
