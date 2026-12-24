/**
 * /api/vat/registrations and /api/vat/registrations/[id]: the HTTP contract of
 * the dashboard door. The rules are covered in
 * lib/vat/__tests__/vat-registrations.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { createMockRequest, createMockRouteParams, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

const { supabase, enqueue, reset, calls } = createQueuedMockSupabase()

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

import { GET, POST } from '../route'
import { PATCH } from '../[id]/route'

const ID = '6f1d0000-0000-4000-8000-000000000001'
const URL = '/api/vat/registrations'
const NEW = { country: 'NL', vat_number: 'NL123456789B01', rates: [21, 9] }
const ROW = {
  id: ID,
  country: 'NL',
  vat_number: 'NL123456789B01',
  currency: 'EUR',
  rates: ['21.00', '9.00'],
  valid_from: null,
  valid_to: null,
  archived_at: null,
  accounts: [],
}

const get = (query = '') => GET(createMockRequest(`${URL}${query}`), createMockRouteParams({}))
const post = (body: unknown) => POST(createMockRequest(URL, { method: 'POST', body }), createMockRouteParams({}))
const patch = (body: unknown, id = ID) =>
  PATCH(createMockRequest(`${URL}/${id}`, { method: 'PATCH', body }), createMockRouteParams({ id }))
const code = async (response: Response) =>
  (await parseJsonResponse<{ error: { code: string } }>(response)).body.error.code

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })
  requireWriteMock.mockResolvedValue({ ok: true })
})

describe('/api/vat/registrations', () => {
  it('returns 401 at every method when not signed in', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    expect((await get()).status).toBe(401)
    expect((await post(NEW)).status).toBe(401)
    expect((await patch({ archived: true })).status).toBe(401)
    expect(calls).toEqual([])
  })

  it('lists them, with the archived ones when asked', async () => {
    enqueue({ data: [ROW] })
    const { status, body } = await parseJsonResponse<{ data: { registrations: unknown[] } }>(await get())
    expect(status).toBe(200)
    expect(body.data.registrations).toEqual([
      expect.objectContaining({ vat_registration_id: ID, country: 'NL', rates: [21, 9], archived: false }),
    ])
    enqueue({ data: [{ ...ROW, archived_at: '2026-06-30T10:00:00Z' }] })
    const archived = await parseJsonResponse<{ data: { registrations: unknown[] } }>(await get('?include_archived=true'))
    expect(archived.body.data.registrations).toHaveLength(1)
  })

  it('refuses a read-only member at the writes only', async () => {
    requireWriteMock.mockResolvedValue({ ok: false, response: NextResponse.json({ error: 'viewer' }, { status: 403 }) })
    enqueue({ data: [] })
    expect((await get()).status).toBe(200)
    expect((await post(NEW)).status).toBe(403)
    expect((await patch({ archived: true })).status).toBe(403)
  })

  it('returns 400 for a body without rates, a second default and an empty change', async () => {
    expect((await post({ country: 'NL', vat_number: 'NL123456789B01' })).status).toBe(400)
    expect((await post({ ...NEW, rates: [] })).status).toBe(400)
    expect((await post({ ...NEW, accounts: [{ account_number: '3110', purpose: 'sales' }] })).status).toBe(400)
    expect((await patch({})).status).toBe(400)
    expect(calls).toEqual([])
  })

  it('returns 400 with the reason, which the app shows in the language of the reader', async () => {
    const response = await post({ ...NEW, vat_number: 'NL12' })
    expect(response.status).toBe(400)
    const { body } = await parseJsonResponse(response)
    expect(getErrorMessage(body, { locale: 'sv' })).toMatch(/^Ett momsnummer i Nederländerna är NL följt av /)
    expect(getErrorMessage(body, { locale: 'en' })).toMatch(/^A VAT number in (the )?Netherlands is NL followed by /)
  })

  it('creates one, and answers 409 for a second in the country', async () => {
    enqueue({ data: [] }) // kontoplan
    enqueue({ data: [] }) // registrations
    enqueue({ data: ID }) // save
    const created = await parseJsonResponse<{ data: { registration: { vat_registration_id: string } } }>(await post(NEW))
    expect(created.status).toBe(201)
    expect(created.body.data.registration.vat_registration_id).toBe(ID)
    expect(supabase.rpc).toHaveBeenCalledWith('save_vat_registration', expect.objectContaining({ p_company_id: 'company-1', p_user_id: 'user-1' }))

    reset()
    enqueue({ data: [] })
    enqueue({ data: [ROW] })
    const second = await post(NEW)
    expect(second.status).toBe(409)
    expect(await code(second)).toBe('VAT_REGISTRATION_EXISTS')
  })

  it('changes one, and answers 404 for an id that is not in the company or not an id', async () => {
    enqueue({ data: [] })
    enqueue({ data: [ROW] })
    enqueue({ data: ID })
    const changed = await parseJsonResponse<{ data: { registration: { archived: boolean } } }>(await patch({ archived: true }))
    expect(changed.status).toBe(200)
    expect(changed.body.data.registration.archived).toBe(true)

    reset()
    enqueue({ data: [] })
    enqueue({ data: [ROW] })
    const other = await patch({ archived: true }, '6f1d0000-0000-4000-8000-000000000009')
    expect(other.status).toBe(404)
    expect(await code(other)).toBe('VAT_REGISTRATION_NOT_FOUND')
    expect((await patch({ archived: true }, 'nl')).status).toBe(404)
  })
})
