import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createMockRouteParams, createMockSupabase } from '@/tests/helpers'

const { supabase: mockSupabase } = createMockSupabase()

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => mockSupabase),
  createServiceClient: vi.fn(() => mockSupabase),
}))

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

const rattelseLogMock = vi.fn()
vi.mock('@/lib/core/bookkeeping/journal-entry-corrections', () => ({
  getJournalEntryRattelseLog: (...args: unknown[]) => rattelseLogMock(...args),
}))

const labelsMock = vi.fn()
vi.mock('@/lib/reports/behandlingshistorik', () => ({
  resolveUserLabelsFromProfiles: (...args: unknown[]) => labelsMock(...args),
}))

const buildMock = vi.fn()
vi.mock('@/lib/bookkeeping/verifikat-pdf', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/verifikat-pdf')>()),
  buildVerifikatPdf: (...args: unknown[]) => buildMock(...args),
}))

// Layout is covered by the template test; here only the wiring matters.
vi.mock('@/lib/bookkeeping/verifikat-pdf-template', () => ({ VerifikatPDF: vi.fn(() => null) }))
const renderToBufferMock = vi.fn()
vi.mock('@react-pdf/renderer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@react-pdf/renderer')>()),
  renderToBuffer: (...args: unknown[]) => renderToBufferMock(...args),
}))

import { GET } from '../route'

const ID = '11111111-1111-4111-8111-111111111111'
const URL = `/api/bookkeeping/journal-entries/${ID}/pdf`

describe('GET /api/bookkeeping/journal-entries/[id]/pdf', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase: mockSupabase, error: null })
    rattelseLogMock.mockResolvedValue({ ok: true, data: [] })
    renderToBufferMock.mockResolvedValue(Buffer.from('%PDF-1.3 test'))
  })

  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: mockSupabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const response = await GET(createMockRequest(URL), createMockRouteParams({ id: ID }))
    expect(response.status).toBe(401)
    expect(buildMock).not.toHaveBeenCalled()
  })

  it('returns 404 for an id that is not a uuid, before any read', async () => {
    const response = await GET(createMockRequest('/api/bookkeeping/journal-entries/abc/pdf'), createMockRouteParams({ id: 'abc' }))
    expect(response.status).toBe(404)
    const body = await response.json()
    expect(body.error.code).toBe('JOURNAL_ENTRY_NOT_FOUND')
    expect(rattelseLogMock).not.toHaveBeenCalled()
  })

  it('returns 404 for a verifikat outside the company', async () => {
    rattelseLogMock.mockResolvedValue({ ok: false, code: 'JOURNAL_ENTRY_NOT_FOUND' })
    const response = await GET(createMockRequest(URL), createMockRouteParams({ id: ID }))
    expect(response.status).toBe(404)
    const body = await response.json()
    expect(body.error.code).toBe('JOURNAL_ENTRY_NOT_FOUND')
    expect(renderToBufferMock).not.toHaveBeenCalled()
  })

  it('returns 409 for a draft', async () => {
    buildMock.mockResolvedValue({ ok: false, code: 'JOURNAL_ENTRY_PDF_DRAFT' })
    const response = await GET(createMockRequest(URL), createMockRouteParams({ id: ID }))
    expect(response.status).toBe(409)
    const body = await response.json()
    expect(body.error.code).toBe('JOURNAL_ENTRY_PDF_DRAFT')
    expect(renderToBufferMock).not.toHaveBeenCalled()
  })

  it('renders the PDF of a posted verifikat for the active company, with its rättelse log', async () => {
    const log = [{ rattelse_type: 'lines', struck_lines: [], actor_label: null, created_at: '2026-03-05T09:00:00Z' }]
    rattelseLogMock.mockResolvedValue({ ok: true, data: log })
    buildMock.mockResolvedValue({ ok: true, data: { voucher: 'A12', entryDate: '2026-03-04' } })

    const response = await GET(createMockRequest(URL), createMockRouteParams({ id: ID }))
    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toBe('application/pdf')
    expect(response.headers.get('Content-Disposition')).toContain('verifikation_A12_2026-03-04.pdf')
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    expect(buildMock).toHaveBeenCalledWith(mockSupabase, 'company-1', ID, log, expect.any(Date), expect.any(Function))
    expect(rattelseLogMock.mock.calls[0][0]).toMatchObject({ companyId: 'company-1', userId: 'user-1' })

    // Who struck a link to a file is read for the active company only.
    labelsMock.mockResolvedValue(new Map([['user-2', 'Anna Ek']]))
    const userLabels = buildMock.mock.calls[0][5] as (ids: string[]) => Promise<Map<string, string>>
    await expect(userLabels(['user-2'])).resolves.toEqual(new Map([['user-2', 'Anna Ek']]))
    expect(labelsMock).toHaveBeenCalledWith(mockSupabase, ['user-2'], 'company-1')
    expect(renderToBufferMock).toHaveBeenCalledTimes(1)
  })
})
