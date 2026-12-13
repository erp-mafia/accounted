/**
 * GET /api/bookkeeping/fiscal-periods/:id/arsredovisning: the capabilities
 * read the report's own company, so a company the K3 switch names
 * (k3-release.ts) is offered its K3 paper copy and iXBRL preview and another
 * company is not. The capabilities are the real ones; the model is mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createMockRouteParams, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

// Route path ids are uuids: the route answers its 404 to anything else before it reads.
const PERIOD_1 = '967b285e-2dcb-5661-91f6-68a799845858'
const SWITCHED = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))
const session = vi.hoisted(() => ({ companyId: '' }))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn(async () => session.companyId),
}))
vi.mock('@/lib/bokslut/arsredovisning/model', () => ({ buildCanonicalAnnualReport: vi.fn() }))

import { buildCanonicalAnnualReport } from '@/lib/bokslut/arsredovisning/model'
import { GET } from '../route'

interface Capabilities {
  paper: { enabled: boolean }
  ixbrl_preview: { enabled: boolean }
  connected_filing: { enabled: boolean }
}

/** The canonical model of a K3 aktiebolag's year, built for the company asked. */
function k3Model(companyId: string) {
  return {
    company_id: companyId,
    entity_type: 'aktiebolag',
    report: {
      accounting_framework: 'k3',
      forvaltningsberattelse: { proposed_dividend: 0, resultatdisposition_amounts: { total: 0 } },
    },
    profile: {},
    disclosures: {},
    eligibility: { digital_filing_eligible: false, issues: [], digital_issues: [] },
    validation: { ok: true, issues: [] },
  }
}

function get(id = PERIOD_1) {
  return GET(createMockRequest(`/api/bookkeeping/fiscal-periods/${id}/arsredovisning`), createMockRouteParams({ id }))
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', '')
  vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', '')
  vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', SWITCHED)
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase: createQueuedMockSupabase().supabase, error: null })
  vi.mocked(buildCanonicalAnnualReport).mockImplementation(async (_supabase, companyId) => k3Model(companyId) as never)
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('GET /api/bookkeeping/fiscal-periods/:id/arsredovisning', () => {
  it('offers a company the K3 switch names its K3 paper copy and iXBRL preview, never direct filing', async () => {
    session.companyId = SWITCHED

    const { status, body } = await parseJsonResponse<{ compliance: { capabilities: Capabilities } }>(await get())

    expect(status).toBe(200)
    expect(buildCanonicalAnnualReport).toHaveBeenCalledWith(expect.anything(), SWITCHED, PERIOD_1, {
      stage: 'draft',
      includeIxbrl: false,
    })
    expect(body.compliance.capabilities.paper.enabled).toBe(true)
    expect(body.compliance.capabilities.ixbrl_preview.enabled).toBe(true)
    expect(body.compliance.capabilities.connected_filing.enabled).toBe(false)
  })

  it('offers another company neither, as with the K3 flags off', async () => {
    session.companyId = OTHER

    const { status, body } = await parseJsonResponse<{ compliance: { capabilities: Capabilities } }>(await get())

    expect(status).toBe(200)
    expect(body.compliance.capabilities.paper.enabled).toBe(false)
    expect(body.compliance.capabilities.ixbrl_preview.enabled).toBe(false)
    expect(body.compliance.capabilities.connected_filing.enabled).toBe(false)
  })

  it('answers 401 when not signed in, and builds nothing', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: {},
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })

    expect((await get()).status).toBe(401)
    expect(buildCanonicalAnnualReport).not.toHaveBeenCalled()
  })

  it('answers 404 for a period id that is no uuid, before it builds', async () => {
    session.companyId = SWITCHED

    expect((await get('not-a-period')).status).toBe(404)
    expect(buildCanonicalAnnualReport).not.toHaveBeenCalled()
  })

  it('answers 404 for a period the company does not have', async () => {
    session.companyId = SWITCHED
    vi.mocked(buildCanonicalAnnualReport).mockRejectedValue(new Error('Fiscal period not found'))

    expect((await get()).status).toBe(404)
  })
})
