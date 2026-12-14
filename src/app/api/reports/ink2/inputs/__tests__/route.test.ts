/**
 * Tests for GET/PATCH /api/reports/ink2/inputs (cookie session,
 * withRouteContext). The service is mocked (lib/reports/ink2 tests its
 * rules); under test are the wrapper (401, 403), query and body validation
 * (400), the code-to-status mapping of the service's refusals and the answers.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

const { supabase, reset } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
const requireWriteMock = vi.fn()
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: (...args: unknown[]) => requireWriteMock(...args),
}))
vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: () => ({ from: vi.fn() }),
}))

const service = vi.hoisted(() => ({
  getInk2DeclarationInputs: vi.fn(),
  patchInk2DeclarationInputs: vi.fn(),
}))
vi.mock('@/lib/reports/ink2/inputs-service', () => service)

import { GET, PATCH } from '../route'

const PERIOD_ID = '11111111-1111-4111-8111-111111111111'
const noParams = () => ({ params: Promise.resolve({}) })
const URL_BASE = 'http://localhost/api/reports/ink2/inputs'
const INPUTS = { fieldValues: { '8040': true } }
const BODY = { field_values: { '8040': true } }

function patch(body: unknown, query = `?period_id=${PERIOD_ID}`) {
  return PATCH(createMockRequest(`${URL_BASE}${query}`, { method: 'PATCH', body }), noParams())
}

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase })
  requireWriteMock.mockResolvedValue({ ok: true })
  service.getInk2DeclarationInputs.mockResolvedValue({ ok: true, data: INPUTS })
  service.patchInk2DeclarationInputs.mockResolvedValue({ ok: true, data: INPUTS })
})

describe('GET /api/reports/ink2/inputs', () => {
  it('401 without a session', async () => {
    requireAuthMock.mockResolvedValue({ error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) })
    expect((await GET(createMockRequest(`${URL_BASE}?period_id=${PERIOD_ID}`), noParams())).status).toBe(401)
  })

  it('400s a missing period_id', async () => {
    expect((await GET(createMockRequest(URL_BASE), noParams())).status).toBe(400)
  })

  it("404s a period that is not the company's", async () => {
    service.getInk2DeclarationInputs.mockResolvedValue({ ok: false, code: 'FISCAL_PERIOD_NOT_FOUND' })
    expect((await GET(createMockRequest(`${URL_BASE}?period_id=${PERIOD_ID}`), noParams())).status).toBe(404)
  })

  it('returns the saved inputs', async () => {
    const { status, body } = await parseJsonResponse<{ data: typeof INPUTS }>(
      await GET(createMockRequest(`${URL_BASE}?period_id=${PERIOD_ID}`), noParams()),
    )
    expect(status).toBe(200)
    expect(body.data).toEqual(INPUTS)
  })
})

describe('PATCH /api/reports/ink2/inputs', () => {
  it('401 without a session', async () => {
    requireAuthMock.mockResolvedValue({ error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) })
    expect((await patch(BODY)).status).toBe(401)
    expect(service.patchInk2DeclarationInputs).not.toHaveBeenCalled()
  })

  it('403 for a viewer', async () => {
    requireWriteMock.mockResolvedValue({ ok: false, response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) })
    expect((await patch(BODY)).status).toBe(403)
    expect(service.patchInk2DeclarationInputs).not.toHaveBeenCalled()
  })

  it.each([
    ['a code that is not four digits', { field_values: { '804': true } }],
    ['an unticked box', { field_values: { '8040': false } }],
    ['öre', { field_values: { '8022': 10.5 } }],
    ['text', { field_values: { '8022': '10' } }],
    ['no field_values', {}],
    ['an extra key', { ...BODY, extra: 1 }],
  ])('400s %s', async (_label, body) => {
    expect((await patch(body)).status).toBe(400)
    expect(service.patchInk2DeclarationInputs).not.toHaveBeenCalled()
  })

  it('400s a missing period_id', async () => {
    expect((await patch(BODY, '')).status).toBe(400)
  })

  it.each([
    ['FISCAL_PERIOD_NOT_FOUND', 404],
    ['TAX_DECL_INK2_WRONG_LEGAL_FORM', 400],
    ['VALIDATION_ERROR', 400],
    ['CONFLICT', 409],
  ])('answers the refusal %s with %i', async (code, status) => {
    service.patchInk2DeclarationInputs.mockResolvedValue({ ok: false, code, messageSv: 'Fältkod 8040 och 8041 kan inte båda vara ikryssade.' })
    const res = await patch(BODY)
    expect(res.status).toBe(status)
    const { body } = await parseJsonResponse<{ error: { code: string } }>(res)
    expect(body.error.code).toBe(code)
  })

  it('passes answers per share sale on, by verifikat id (INK2S 4.7)', async () => {
    const answers = { share_sales: { 'aa000000-0000-4000-8000-000000000001': 'kapitalplacering', 'bb000000-0000-4000-8000-000000000002': null } }
    expect((await patch(answers)).status).toBe(200)
    expect(service.patchInk2DeclarationInputs).toHaveBeenCalledWith(expect.anything(), PERIOD_ID, answers)
  })

  it('400s an answer that is not one of the five before saving anything', async () => {
    const res = await patch({ share_sales: { 'aa000000-0000-4000-8000-000000000001': 'lager' } })
    expect(res.status).toBe(400)
    expect(service.patchInk2DeclarationInputs).not.toHaveBeenCalled()
  })

  it('passes a cleared code on as null', async () => {
    const clearing = { field_values: { '8040': true, '8041': null } }
    expect((await patch(clearing)).status).toBe(200)
    expect(service.patchInk2DeclarationInputs).toHaveBeenCalledWith(expect.anything(), PERIOD_ID, clearing)
  })

  it('saves and returns the inputs', async () => {
    const { status, body } = await parseJsonResponse<{ data: typeof INPUTS }>(await patch(BODY))
    expect(status).toBe(200)
    expect(body.data).toEqual(INPUTS)
    expect(service.patchInk2DeclarationInputs).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: 'company-1', userId: 'user-1' }),
      PERIOD_ID,
      BODY,
    )
  })
})
