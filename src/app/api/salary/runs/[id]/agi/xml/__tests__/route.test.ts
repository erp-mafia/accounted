/**
 * GET /api/salary/runs/[id]/agi/xml: the AGI step's generation. A refusal for
 * missing company data names only what is missing and carries
 * details.missing_fields, which the AGI panel turns into fields to fill in.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createMockSupabase } from '@/tests/helpers'

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

const generateAgiDeclaration = vi.fn()
vi.mock('@/lib/salary/agi/generate-declaration', () => ({
  generateAgiDeclaration: (...args: unknown[]) => generateAgiDeclaration(...args),
}))

import { GET } from '../route'

const RUN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const URL = `/api/salary/runs/${RUN_ID}/agi/xml`
const params = { params: Promise.resolve({ id: RUN_ID }) }

function signedIn() {
  const { supabase } = createMockSupabase()
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1', email: 'anna@example.se' }, supabase, error: null })
}

describe('GET /api/salary/runs/[id]/agi/xml', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns 401 when not authenticated, generating nothing', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: null,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const res = await GET(createMockRequest(URL), params)
    expect(res.status).toBe(401)
    expect(generateAgiDeclaration).not.toHaveBeenCalled()
  })

  it('returns 404 for a run the company does not have', async () => {
    signedIn()
    generateAgiDeclaration.mockResolvedValue({ ok: false, code: 'SALARY_RUN_NOT_FOUND' })
    const res = await GET(createMockRequest(URL), params)
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('SALARY_RUN_NOT_FOUND')
  })

  it('returns 400 naming only the missing phone, with details.missing_fields', async () => {
    signedIn()
    generateAgiDeclaration.mockResolvedValue({
      ok: false,
      code: 'AGI_INCOMPLETE_DATA',
      details: {
        missing_fields: ['telefon'],
        message: 'Telefonnummer till kontaktpersonen saknas.',
        reason: 'company_data_missing',
      },
    })
    const res = await GET(createMockRequest(URL), params)
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('AGI_INCOMPLETE_DATA')
    expect(body.error.details.missing_fields).toEqual(['telefon'])
    expect(body.error.message).toBe(
      'Telefonnummer till kontaktpersonen saknas. ' +
        'Kontaktpersonen fylls i under Inställningar → Moms och skatt → Kontaktperson för skatteärenden.',
    )
  })

  it('returns the XML as a file on success, for the run and the signed-in user', async () => {
    signedIn()
    generateAgiDeclaration.mockResolvedValue({
      ok: true,
      xml: '<Skatteverket/>',
      agiDeclarationId: 'agi-1',
      periodYear: 2026,
      periodMonth: 11,
      employeeCount: 1,
      isCorrection: false,
      totals: {},
      orgNumber: '556123-4567',
    })
    const res = await GET(createMockRequest(URL), params)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('<Skatteverket/>')
    expect(res.headers.get('content-disposition')).toContain('AGI_556123-4567_202611.xml')
    expect(generateAgiDeclaration).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: 'company-1', userId: 'user-1', salaryRunId: RUN_ID }),
    )
  })
})
