/**
 * /api/invoice-designs, /[id] and /[id]/logo: the HTTP contract. The rules
 * are covered in lib/invoices/__tests__/invoice-designs.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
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
const isAdminMock = vi.fn()
vi.mock('@/lib/auth/require-write', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/require-write')>()
  return {
    isCompanyAdmin: (...args: unknown[]) => isAdminMock(...args),
    getCompanyRole: async () => ({ ok: true, role: (await isAdminMock()) ? 'owner' : 'member', companyId: 'company-1' }),
    companyAdminRequiredResponse: actual.companyAdminRequiredResponse,
  }
})
const bucket = {
  list: vi.fn(),
  remove: vi.fn(),
  upload: vi.fn(),
  getPublicUrl: vi.fn((path: string) => ({ data: { publicUrl: `https://cdn.example.com/${path}` } })),
}
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
  createServiceClient: () => ({ storage: { from: () => bucket } }),
}))

import { GET, POST } from '../route'
import { PATCH } from '../[id]/route'
import { DELETE as DELETE_LOGO, POST as POST_LOGO } from '../[id]/logo/route'

const ID = '6f1d0000-0000-4000-8000-000000000001'
const URL = '/api/invoice-designs'
const ROW = { id: ID, company_id: 'company-1', name: 'Webbutiken', logo_url: null, archived_at: null }
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0])

const get = (query = '') => GET(createMockRequest(`${URL}${query}`), createMockRouteParams({}))
const post = (body: unknown) => POST(createMockRequest(URL, { method: 'POST', body }), createMockRouteParams({}))
const patch = (body: unknown, id = ID) =>
  PATCH(createMockRequest(`${URL}/${id}`, { method: 'PATCH', body }), createMockRouteParams({ id }))
const postLogo = (content: BlobPart = PNG, id = ID) => {
  const form = new FormData()
  form.append('file', new File([content], 'logo.png', { type: 'image/png' }))
  return POST_LOGO(new Request(`http://localhost${URL}/${id}/logo`, { method: 'POST', body: form }), createMockRouteParams({ id }))
}
const deleteLogo = (id = ID) =>
  DELETE_LOGO(createMockRequest(`${URL}/${id}/logo`, { method: 'DELETE' }), createMockRouteParams({ id }))
const code = async (response: Response) =>
  (await parseJsonResponse<{ error: { code: string } }>(response)).body.error.code

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })
  isAdminMock.mockResolvedValue(true)
  bucket.list.mockResolvedValue({ data: [], error: null })
  bucket.remove.mockResolvedValue({ data: [], error: null })
  bucket.upload.mockResolvedValue({ data: {}, error: null })
})

describe('/api/invoice-designs', () => {
  it('returns 401 at every method when not signed in', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    for (const response of [await get(), await post({ name: 'A' }), await patch({ name: 'A' }), await postLogo(), await deleteLogo()]) {
      expect(response.status).toBe(401)
    }
    expect(calls).toEqual([])
    expect(bucket.upload).not.toHaveBeenCalled()
  })

  it('lists for a member and refuses them every change', async () => {
    isAdminMock.mockResolvedValue(false)
    enqueue({ data: [ROW] })
    const { status, body } = await parseJsonResponse<{ data: { designs: unknown[] } }>(await get())
    expect(status).toBe(200)
    expect(body.data.designs).toEqual([ROW])
    for (const response of [await post({ name: 'A' }), await patch({ name: 'A' }), await postLogo(), await deleteLogo()]) {
      expect(response.status).toBe(403)
    }
    expect(bucket.upload).not.toHaveBeenCalled()
    expect(bucket.remove).not.toHaveBeenCalled()
  })

  it('adds one, and answers 400 without a name or with a value that is not a look', async () => {
    enqueue({ data: ROW })
    const created = await parseJsonResponse<{ data: { design: unknown } }>(await post({ name: 'Webbutiken' }))
    expect(created.status).toBe(201)
    expect(created.body.data.design).toEqual(ROW)
    for (const body of [{}, { name: '  ' }, { name: 'A', primary_color: 'red' }, { name: 'A', layout: 'fancy' }]) {
      expect((await post(body)).status).toBe(400)
    }
  })

  it('answers 409 for a name that is taken and 404 for a design that is not there', async () => {
    enqueue({ data: null, error: { code: '23505', message: 'duplicate key' } })
    const taken = await post({ name: 'Webbutiken' })
    expect(taken.status).toBe(409)
    expect(await code(taken)).toBe('INVOICE_DESIGN_NAME_TAKEN')
    enqueue({ data: null })
    const missing = await patch({ name: 'B' })
    expect(missing.status).toBe(404)
    expect(await code(missing)).toBe('INVOICE_DESIGN_NOT_FOUND')
    expect((await patch({ name: 'B' }, 'nope')).status).toBe(404)
  })

  it('changes one', async () => {
    enqueue({ data: { ...ROW, name: 'Butiken' } })
    const { status, body } = await parseJsonResponse<{ data: { design: { name: string } } }>(await patch({ name: 'Butiken' }))
    expect(status).toBe(200)
    expect(body.data.design.name).toBe('Butiken')
  })
})

describe('/api/invoice-designs/[id]/logo', () => {
  it('stores the logo in the design\'s own folder and clears the one before', async () => {
    enqueue({ data: ROW })
    enqueue({ data: { ...ROW, logo_url: 'new' } })
    bucket.list.mockResolvedValue({ data: [{ name: 'logo-old.png' }], error: null })
    expect((await postLogo()).status).toBe(200)
    expect(bucket.upload.mock.calls[0]![0]).toMatch(new RegExp(`^company-1/designs/${ID}/logo-\\d+\\.png$`))
    expect(bucket.remove).toHaveBeenCalledWith([`company-1/designs/${ID}/logo-old.png`])
  })

  it('stores nothing for a design that is not the company\'s, or a file that is no image', async () => {
    enqueue({ data: null })
    expect((await postLogo()).status).toBe(404)
    expect((await postLogo(PNG, 'nope')).status).toBe(404)
    enqueue({ data: ROW })
    expect((await postLogo('<svg onload="alert(1)"/>')).status).toBe(400)
    expect(bucket.upload).not.toHaveBeenCalled()
  })

  it('takes the new file away again, and keeps the old, when the design cannot be saved', async () => {
    enqueue({ data: ROW })
    enqueue({ data: null, error: { code: 'XX000', message: 'write failed' } })
    bucket.list.mockResolvedValue({ data: [{ name: 'logo-old.png' }], error: null })
    expect((await postLogo()).status).toBe(500)
    expect(bucket.remove).toHaveBeenCalledTimes(1)
    expect(bucket.remove).toHaveBeenCalledWith([bucket.upload.mock.calls[0]![0]])
  })

  it('goes back to the company\'s logo', async () => {
    enqueue({ data: ROW })
    bucket.list.mockResolvedValue({ data: [{ name: 'logo-old.png' }], error: null })
    expect((await deleteLogo()).status).toBe(200)
    expect(bucket.remove).toHaveBeenCalledWith([`company-1/designs/${ID}/logo-old.png`])
  })
})
