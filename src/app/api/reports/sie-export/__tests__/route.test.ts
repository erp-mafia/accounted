import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase, createMockRequest, parseJsonResponse } from '@/tests/helpers'

const { supabase, enqueue, reset } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

vi.mock('@/lib/reports/sie-export', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/reports/sie-export')>()),
  generateSIEExport: vi.fn(),
}))

import { generateSIEExport } from '@/lib/reports/sie-export'
import { withSIEPeriodRead } from '@/lib/import/sie-period-read'
import { GET } from '../route'

const mockGenerate = vi.mocked(generateSIEExport)
const noParams = { params: Promise.resolve({}) }

function request(searchParams: Record<string, string>) {
  return createMockRequest('/api/reports/sie-export', { searchParams })
}

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })
})

describe('GET /api/reports/sie-export', () => {
  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const res = await GET(request({ period_id: 'period-1' }), noParams)
    expect(res.status).toBe(401)
    expect(mockGenerate).not.toHaveBeenCalled()
  })

  it('returns 400 when period_id is missing', async () => {
    const res = await GET(request({}), noParams)
    expect(res.status).toBe(400)
    expect(mockGenerate).not.toHaveBeenCalled()
  })

  it('returns 404 when the company has no settings', async () => {
    enqueue({ data: null })
    const res = await GET(request({ period_id: 'period-1' }), noParams)
    expect(res.status).toBe(404)
    const { body } = await parseJsonResponse<{ error: { code: string } }>(res)
    expect(body.error.code).toBe('SIE_EXPORT_COMPANY_NOT_FOUND')
    expect(mockGenerate).not.toHaveBeenCalled()
  })

  it('returns the SIE file', async () => {
    enqueue({ data: { company_name: 'Test AB', org_number: '5560000000' } })
    mockGenerate.mockResolvedValue('#FLAGGA 0\n')
    const res = await GET(request({ period_id: 'period-1' }), noParams)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('#FLAGGA 0\n')
    expect(mockGenerate).toHaveBeenCalledWith(supabase, 'company-1', expect.objectContaining({ fiscal_period_id: 'period-1' }))
  })

  // The database refuses the export's read lease while an SIE import of the
  // company is unfinished: a 409 that says so, not a failed export (500).
  it('answers 409 SIE_IMPORT_UNFINISHED while an SIE import is unfinished', async () => {
    enqueue({ data: { company_name: 'Test AB', org_number: '5560000000' } })
    mockGenerate.mockImplementation((client, companyId) => withSIEPeriodRead(client as SupabaseClient, companyId, 'sie_export', async () => ''))
    supabase.rpc.mockImplementationOnce(async () => ({
      data: null,
      error: { code: '55000', message: 'SIE_IMPORT_HOLD: importen pågår eller är oavslutad: fortsätt eller ångra den' },
    }))
    const res = await GET(request({ period_id: 'period-1' }), noParams)
    expect(res.status).toBe(409)
    const { body } = await parseJsonResponse<{ error: { code: string; message: string } }>(res)
    expect(body.error.code).toBe('SIE_IMPORT_UNFINISHED')
    expect(body.error.message).toMatch(/^En SIE-import för företaget är inte klar än\./)
  })

  it('answers any other failure 500 SIE_EXPORT_FAILED', async () => {
    enqueue({ data: { company_name: 'Test AB', org_number: '5560000000' } })
    mockGenerate.mockRejectedValue(new Error('boom'))
    const res = await GET(request({ period_id: 'period-1' }), noParams)
    expect(res.status).toBe(500)
    const { body } = await parseJsonResponse<{ error: { code: string } }>(res)
    expect(body.error.code).toBe('SIE_EXPORT_FAILED')
  })
})
