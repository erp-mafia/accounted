/**
 * Tests for GET /api/reports/ne-bilaga (cookie session, withRouteContext). The
 * declaration engine is mocked; the wrapper and the SRU generator are real.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase, createMockRequest, createMockRouteParams, parseJsonResponse } from '@/tests/helpers'

const { supabase, reset } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: () => ({ from: vi.fn() }),
}))
// The shared route-wrapper tests cover the database read lease.
vi.mock('@/lib/import/sie-period-read', () => ({
  withSIEPeriodRead: (_client: unknown, _company: string, _purpose: string, read: () => Promise<unknown>) => read(),
}))
const generateMock = vi.fn()
vi.mock('@/lib/reports/ne-bilaga/ne-engine', () => ({
  generateNEDeclaration: (...args: unknown[]) => generateMock(...args),
}))
// The confirmed sida 2 figures read the owner's inputs and the preview: none here.
vi.mock('@/lib/bokslut/enskild-firma/ne-sida2-confirmed', () => ({
  withConfirmedNeSida2: vi.fn(async (_supabase: unknown, _companyId: string, _periodId: string, declaration: unknown) => declaration),
  neSida2Step: vi.fn(async (_ctx: unknown, _periodId: string, declaration: unknown) => declaration),
}))

import { GET } from '../route'

const PERIOD_ID = '11111111-1111-4111-8111-111111111111'
const routeCtx = createMockRouteParams({})
const BLOCKER =
  'Konto 8470 Egen post (100,00 kr debet) hör inte till någon ruta i NE-bilagan. SRU-filen kan inte laddas ner förrän beloppen är bokförda på BAS-konton som hör till en ruta.'

/** A minimal declaration with one SRU blocker. */
function blockedDeclaration() {
  return {
    fiscalYear: { id: PERIOD_ID, name: 'Räkenskapsår 2025', start: '2025-01-01', end: '2025-12-31', isClosed: true },
    rutor: { R1: 480_000, R2: 0, R3: 0, R4: 0, R5: 0, R6: 0, R7: 0, R8: 0, R9: 0, R10: 0, R11: 480_000 },
    breakdown: {},
    companyInfo: { companyName: 'Testfirman', orgNumber: '198001011234', addressLine1: null, postalCode: null, city: null, email: null },
    warnings: [BLOCKER],
    bookedResult: 479_900,
    resultWithOre: 480_000,
    sruBlockers: [BLOCKER],
    balans: { B1: 0, B2: 0, B3: 0, B4: 0, B5: 0, B6: 0, B7: 0, B8: 0, B9: 0, B10: 0, B11: 0, B12: 0, B13: 0, B14: 0, B15: 0, B16: 0 },
    balansBreakdown: Object.fromEntries(['B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7', 'B8', 'B9', 'B10', 'B11', 'B12', 'B13', 'B14', 'B15', 'B16'].map((b) => [b, { accounts: [], total: 0 }])) as never,
    sida2: { R12: 0, R13: 0, R14: 0 },
    sida2Breakdown: { R13: { items: [], total: 0 }, R14: { items: [], total: 0 } },
  }
}

describe('GET /api/reports/ne-bilaga', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase })
    generateMock.mockResolvedValue(blockedDeclaration())
  })

  it('answers a blocked SRU download with 422 and the reason, not a generation failure', async () => {
    const res = await GET(
      createMockRequest(`http://localhost/api/reports/ne-bilaga?period_id=${PERIOD_ID}&format=sru`),
      routeCtx,
    )
    const { status, body } = await parseJsonResponse<{ error: { code: string; details?: { reason?: string } } }>(res)
    expect(status).toBe(422)
    expect(body.error.code).toBe('TAX_DECL_NE_SRU_BLOCKED')
    expect(body.error.details?.reason).toContain('Konto 8470')
  })

  it('422s an SRU download on a number that is not a person, with the way out', async () => {
    const declaration = blockedDeclaration()
    generateMock.mockResolvedValue({
      ...declaration,
      sruBlockers: [],
      balans: { B1: 0, B2: 0, B3: 0, B4: 0, B5: 0, B6: 0, B7: 0, B8: 0, B9: 0, B10: 0, B11: 0, B12: 0, B13: 0, B14: 0, B15: 0, B16: 0 },
      balansBreakdown: Object.fromEntries(['B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7', 'B8', 'B9', 'B10', 'B11', 'B12', 'B13', 'B14', 'B15', 'B16'].map((b) => [b, { accounts: [], total: 0 }])) as never,
      sida2: { R12: 0, R13: 0, R14: 0 },
      sida2Breakdown: { R13: { items: [], total: 0 }, R14: { items: [], total: 0 } },
      companyInfo: { ...declaration.companyInfo, orgNumber: '5566778899', entityType: 'enskild_firma' },
    })
    const res = await GET(
      createMockRequest(`http://localhost/api/reports/ne-bilaga?period_id=${PERIOD_ID}&format=sru`),
      routeCtx,
    )
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(res)
    expect(status).toBe(422)
    expect(body.error.code).toBe('FILING_IDENTITY_REFUSED')
    expect(body.error.message).toMatch(/kontakta supporten/)
  })

  it('still returns the blocked declaration as JSON, so the reason can be shown', async () => {
    const res = await GET(createMockRequest(`http://localhost/api/reports/ne-bilaga?period_id=${PERIOD_ID}`), routeCtx)
    const { status, body } = await parseJsonResponse<{ data: { sruBlockers: string[] } }>(res)
    expect(status).toBe(200)
    expect(body.data.sruBlockers).toEqual([BLOCKER])
  })
})
