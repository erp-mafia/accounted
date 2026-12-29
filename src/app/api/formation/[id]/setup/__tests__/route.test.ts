import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createMockRouteParams, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'
import { codedRefusal } from '@/lib/errors/refusal'

const { supabase: service, reset } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: (...args: unknown[]) => requireAuthMock(...args) }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => service, createClient: async () => service }))

const runFormationSetupMock = vi.fn()
vi.mock('@/lib/formation/setup', () => ({ runFormationSetup: (...args: unknown[]) => runFormationSetupMock(...args) }))

import { POST as setUp } from '../route'

const USER = { id: '00000000-0000-4000-8000-000000000001', email: 'founder@example.se', is_anonymous: false }
const ID = '00000000-0000-4000-8000-0000000000aa'

const BODY = {
  org_number: '5595386219',
  company_name: 'Testbolaget Nord AB',
  registration_date: '2026-11-20',
  beneficial_owners_confirmed: true,
}

const post = (body: unknown) => setUp(createMockRequest(`/api/formation/${ID}/setup`, { method: 'POST', body: body as never }), createMockRouteParams({ id: ID }))

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  requireAuthMock.mockResolvedValue({ user: USER, supabase: service, error: null })
  runFormationSetupMock.mockResolvedValue({ companyId: 'company-new', state: {} })
})

describe('POST /api/formation/:id/setup', () => {
  it('answers 401 without a session', async () => {
    requireAuthMock.mockResolvedValue({ user: null, supabase: service, error: NextResponse.json({ error: { code: 'UNAUTHORIZED' } }, { status: 401 }) })
    expect((await post(BODY)).status).toBe(401)
    expect(runFormationSetupMock).not.toHaveBeenCalled()
  })

  it('refuses a body without a registration date', async () => {
    const { registration_date: _left, ...rest } = BODY
    expect((await post(rest)).status).toBe(400)
    expect(runFormationSetupMock).not.toHaveBeenCalled()
  })

  it('answers 404 for a formation of somebody else', async () => {
    runFormationSetupMock.mockRejectedValue(codedRefusal('FORMATION_NOT_FOUND', 'The company formation was not found.'))
    expect((await post(BODY)).status).toBe(404)
  })

  it('sets the company up from what the founder confirmed; what the register says is asked by the setup', async () => {
    // A page from before this sends its own copy of the register's answer too.
    const res = await post({ ...BODY, lookup: { companyName: 'Testbolaget Nord AB', legalEntityType: 'Aktiebolag', isCeased: false } })

    const { status, body } = await parseJsonResponse<{ data: { company_id: string } }>(res)
    expect(status).toBe(200)
    expect(body.data.company_id).toBe('company-new')
    expect(runFormationSetupMock).toHaveBeenCalledTimes(1)
    expect(runFormationSetupMock.mock.calls[0]![0]).toMatchObject({ userId: USER.id, formationId: ID })
    expect((runFormationSetupMock.mock.calls[0]![0] as { input: unknown }).input).toEqual({
      orgNumber: BODY.org_number,
      companyName: BODY.company_name,
      registrationDate: BODY.registration_date,
      beneficialOwnersConfirmed: true,
    })
  })
})
