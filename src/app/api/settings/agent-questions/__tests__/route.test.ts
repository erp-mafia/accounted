import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

const COMPANY = '11111111-1111-4111-8111-111111111111'
const DECIDED_AT = '2026-12-04T09:00:00.000Z'

const user = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: (...a: unknown[]) => requireAuthMock(...a) }))

const getActiveCompanyIdMock = vi.fn()
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: (...a: unknown[]) => getActiveCompanyIdMock(...a),
  requireCompanyId: vi.fn(),
}))

const isAdminMock = vi.fn()
vi.mock('@/lib/auth/require-write', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/require-write')>()
  return {
    requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
    isCompanyAdmin: (...a: unknown[]) => isAdminMock(...a),
    // The settings writer asks the role again (lib/operations/access.ts).
    getCompanyRole: vi.fn().mockResolvedValue({ ok: true, role: 'owner' }),
    companyAdminRequiredResponse: actual.companyAdminRequiredResponse,
  }
})

import { PATCH } from '../route'

const routeParams = { params: Promise.resolve({}) }
const patch = (body: unknown) => PATCH(createMockRequest('/api/settings/agent-questions', { method: 'PATCH', body }), routeParams)

/** The columns the route wrote to company_settings, in order. */
const writtenColumns = () =>
  user.calls.filter((call) => call.table === 'company_settings' && call.method === 'update').map((call) => call.args[0] as Record<string, unknown>)

beforeEach(() => {
  vi.clearAllMocks()
  user.reset()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(DECIDED_AT))
  vi.stubEnv('COMPANY_QUESTIONS_COMPANY_IDS', COMPANY)
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase: user.supabase, error: null })
  getActiveCompanyIdMock.mockResolvedValue(COMPANY)
  isAdminMock.mockResolvedValue(true)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('PATCH /api/settings/agent-questions', () => {
  it('401 when unauthenticated', async () => {
    requireAuthMock.mockResolvedValue({ user: null, supabase: null, error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) })
    expect((await patch({ allowed: true })).status).toBe(401)
  })

  it('403 for a member who is not an owner or admin, before anything is written', async () => {
    isAdminMock.mockResolvedValue(false)
    expect((await patch({ allowed: true })).status).toBe(403)
    expect(user.supabase.from).not.toHaveBeenCalledWith('company_settings')
  })

  it('400 on anything but the one boolean', async () => {
    expect((await patch({})).status).toBe(400)
    expect((await patch({ allowed: 'yes' })).status).toBe(400)
    expect((await patch({ allowed: true, other: 1 })).status).toBe(400)
    expect(writtenColumns()).toEqual([])
  })

  it('409 for a yes where the question list is not switched on for the company, with nothing written', async () => {
    vi.stubEnv('COMPANY_QUESTIONS_COMPANY_IDS', '')
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await patch({ allowed: true }))
    expect(status).toBe(409)
    expect(body.error.code).toBe('COMPANY_QUESTIONS_OFF')
    expect(writtenColumns()).toEqual([])
  })

  it('takes a no where the question list is not switched on: turning it off is always allowed', async () => {
    vi.stubEnv('COMPANY_QUESTIONS_COMPANY_IDS', '')
    user.enqueue({
      data: { company_id: COMPANY, agent_questions_allowed: false, agent_questions_decided_at: DECIDED_AT, agent_questions_decided_by: 'user-1' },
    })
    user.enqueue({ data: [{ id: 'user-1', full_name: 'Anna Ägare', deleted_at: null, anonymized_at: null }] })
    const { status, body } = await parseJsonResponse<{ data: unknown }>(await patch({ allowed: false }))
    expect(status).toBe(200)
    expect(body.data).toEqual({ allowed: false, decided_at: DECIDED_AT, decided_by_name: 'Anna Ägare' })
  })

  it('404 when the company has no settings row', async () => {
    user.enqueue({ data: null })
    expect((await patch({ allowed: true })).status).toBe(404)
  })

  it('saves the yes through the settings writer with who gave it and when, and answers it with their name', async () => {
    user.enqueue({
      data: { company_id: COMPANY, agent_questions_allowed: true, agent_questions_decided_at: DECIDED_AT, agent_questions_decided_by: 'user-1' },
    })
    user.enqueue({ data: [{ id: 'user-1', full_name: 'Anna Ägare', deleted_at: null, anonymized_at: null }] })

    const { status, body } = await parseJsonResponse<{ data: unknown }>(await patch({ allowed: true }))

    expect(status).toBe(200)
    expect(body.data).toEqual({ allowed: true, decided_at: DECIDED_AT, decided_by_name: 'Anna Ägare' })
    expect(writtenColumns()).toEqual([
      { agent_questions_allowed: true, agent_questions_decided_at: DECIDED_AT, agent_questions_decided_by: 'user-1' },
    ])
  })

  it('answers no name, never an e-mail, when the person gave none', async () => {
    user.enqueue({
      data: { company_id: COMPANY, agent_questions_allowed: true, agent_questions_decided_at: DECIDED_AT, agent_questions_decided_by: 'user-1' },
    })
    user.enqueue({ data: [{ id: 'user-1', full_name: null, deleted_at: null, anonymized_at: null }] })
    const { body } = await parseJsonResponse<{ data: { decided_by_name: string | null } }>(await patch({ allowed: true }))
    expect(body.data.decided_by_name).toBeNull()
  })
})
