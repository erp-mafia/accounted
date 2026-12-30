import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createQueuedMockSupabase } from '@/tests/helpers'
import { stagedTitle } from '@/lib/pending-operations/staged-title'
import { getErrorMessage } from '@/lib/errors/get-error-message'

const { supabase: mockSupabase, reset } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
const requireWritePermissionMock = vi.fn()
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: (...args: unknown[]) => requireWritePermissionMock(...args),
}))
const serviceClient = { service: true }
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
  createServiceClient: vi.fn(() => serviceClient),
}))
const prepareMock = vi.fn()
vi.mock('@/lib/pending-operations/prior-result-omforing', () => ({
  preparePriorResultOmforing: (...args: unknown[]) => prepareMock(...args),
  movesPriorResult: (params: Record<string, unknown>) => params.moves_prior_result === true,
}))
const insertMock = vi.fn()
vi.mock('@/lib/pending-operations/stage', () => ({
  insertStagedOperation: (...args: unknown[]) => insertMock(...args),
}))
const supersedeMock = vi.fn()
vi.mock('@/lib/pending-operations/identical-proposal', () => ({
  supersedeIdenticalProposals: (...args: unknown[]) => supersedeMock(...args),
}))

import { POST } from '../route'

const PERIOD = '22222222-2222-4222-8222-222222222222'

const call = (id: string) =>
  POST(createMockRequest(`/api/bookkeeping/fiscal-periods/${id}/prior-result-omforing`, { method: 'POST' }), {
    params: Promise.resolve({ id }),
  })

const PREPARED = {
  ok: true,
  title: stagedTitle('prior_result_omforing')`Omföring av föregående års resultat: ${'2026'}`,
  params: { entry_date: '2026-01-01', fiscal_period_id: PERIOD, lines: [], moves_prior_result: true },
  preview: { entry_date: '2026-01-01', lines: [] },
}

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1', email: 'anna@example.se' }, supabase: mockSupabase, error: null })
  requireWritePermissionMock.mockResolvedValue({ ok: true })
  prepareMock.mockResolvedValue(PREPARED)
  insertMock.mockResolvedValue({ row: { id: 'op-9', operation_number: 128 } })
  supersedeMock.mockResolvedValue([])
})

describe('POST /api/bookkeeping/fiscal-periods/:id/prior-result-omforing', () => {
  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({ user: null, supabase: mockSupabase, error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) })
    expect((await call(PERIOD)).status).toBe(401)
    expect(prepareMock).not.toHaveBeenCalled()
  })

  it('blocks a member without write access before reading anything', async () => {
    requireWritePermissionMock.mockResolvedValue({ ok: false, response: NextResponse.json({ error: 'forbidden' }, { status: 403 }) })
    expect((await call(PERIOD)).status).toBe(403)
    expect(prepareMock).not.toHaveBeenCalled()
  })

  it('answers 404 for an id that names no period of the company', async () => {
    expect((await call('not-a-uuid')).status).toBe(404)
    expect(prepareMock).not.toHaveBeenCalled()

    prepareMock.mockResolvedValue({ ok: false, code: 'PERIOD_NOT_FOUND' })
    expect((await call(PERIOD)).status).toBe(404)
    expect(insertMock).not.toHaveBeenCalled()
  })

  it('stages a voucher proposal as the person and answers the operation to approve', async () => {
    const res = await call(PERIOD)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ data: { operation_id: 'op-9' } })
    expect(prepareMock).toHaveBeenCalledWith(mockSupabase, 'company-1', PERIOD)
    expect(insertMock).toHaveBeenCalledWith(
      serviceClient,
      {
        companyId: 'company-1',
        userId: 'user-1',
        operationType: 'create_voucher',
        title: PREPARED.title,
        params: PREPARED.params,
        previewData: PREPARED.preview,
        actor: { type: 'user', label: 'anna@example.se' },
      },
      expect.anything(),
    )
    // Pressed again with the books unchanged: the older identical card leaves the queue.
    expect(supersedeMock).toHaveBeenCalledWith(
      serviceClient,
      'company-1',
      { id: 'op-9', operationType: 'create_voucher', params: PREPARED.params, batchId: null, operationNumber: 128 },
      { stager: { userId: 'user-1', actorType: 'user', actorId: null }, actorLabel: 'anna@example.se', channel: 'app' },
    )
  })

  it.each([
    ['PRIOR_RESULT_PREVIOUS_YEAR_OPEN', /Stäng det året först/, /Close that year first/],
    ['PRIOR_RESULT_COMPANY_LOCK_DATE', /låsdatum täcker räkenskapsårets första dag/, /lock date covers the first day/],
    ['PRIOR_RESULT_PARTLY_MOVED', /Bokför resten för hand/, /Book the rest by hand/],
    ['PRIOR_RESULT_NOTHING_TO_MOVE', /redan bokförd/, /already booked/],
  ])('answers %s with its reason in each language, staging nothing', async (code, sv, en) => {
    prepareMock.mockResolvedValue({ ok: false, code })
    const res = await call(PERIOD)
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe(code)
    expect(getErrorMessage(body, { locale: 'sv' })).toMatch(sv)
    expect(getErrorMessage(body, { locale: 'en' })).toMatch(en)
    expect(insertMock).not.toHaveBeenCalled()
  })

  it('answers a failed read as the failure it is, without the database text', async () => {
    prepareMock.mockRejectedValue(new Error('Failed to read the fiscal period: canceling statement due to statement timeout'))
    const res = await call(PERIOD)
    expect(res.status).toBeGreaterThanOrEqual(500)
    expect(JSON.stringify(await res.json())).not.toContain('statement timeout')
    expect(insertMock).not.toHaveBeenCalled()
  })
})
