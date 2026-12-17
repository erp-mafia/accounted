import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createMockRequest, createMockRouteParams, createMockSupabase, parseJsonResponse } from '@/tests/helpers'

const { supabase } = createMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: (...args: unknown[]) => requireAuthMock(...args) }))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

const isAttGoraListEnabled = vi.fn()
vi.mock('@/lib/env/att-gora-list-switch', () => ({
  isAttGoraListEnabled: (...args: unknown[]) => isAttGoraListEnabled(...args),
}))
const isInflowSorterEnabled = vi.fn()
vi.mock('@/lib/env/inflow-sorter-switch', () => ({
  isInflowSorterEnabled: (...args: unknown[]) => isInflowSorterEnabled(...args),
}))
const readGjortPage = vi.fn()
vi.mock('@/lib/worklist/gjort', () => ({
  readGjortPage: (...args: unknown[]) => readGjortPage(...args),
}))

import { GET } from '../route'

const get = (query = '') => GET(createMockRequest(`/api/worklist/gjort${query}`), createMockRouteParams({}))

beforeEach(() => {
  vi.clearAllMocks()
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })
  isAttGoraListEnabled.mockReturnValue(true)
  isInflowSorterEnabled.mockReturnValue(false)
  readGjortPage.mockResolvedValue({ rows: [], next_cursor: null })
})

describe('GET /api/worklist/gjort', () => {
  it('returns 401 when not authenticated', async () => {
    const { NextResponse } = await import('next/server')
    requireAuthMock.mockResolvedValue({ user: null, supabase, error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) })
    expect((await get()).status).toBe(401)
    expect(readGjortPage).not.toHaveBeenCalled()
  })

  it('refuses a cursor no page could have given with 400', async () => {
    const res = await get(`?cursor=${'x'.repeat(401)}`)
    expect(res.status).toBe(400)
    expect(readGjortPage).not.toHaveBeenCalled()
  })

  it('answers an empty page outside the switch, without reading', async () => {
    isAttGoraListEnabled.mockReturnValue(false)
    const res = await get()
    expect(res.status).toBe(200)
    const { body } = await parseJsonResponse<{ data: { rows: unknown[]; next_cursor: string | null } }>(res)
    expect(body.data).toEqual({ rows: [], next_cursor: null })
    expect(isAttGoraListEnabled).toHaveBeenCalledWith('company-1')
    expect(readGjortPage).not.toHaveBeenCalled()
  })

  it('reads the page after the cursor for the active company and the person asking', async () => {
    const row = { key: 'booking:e1', kind: 'booking', at: '2026-12-16T10:00:00+00:00' }
    readGjortPage.mockResolvedValue({ rows: [row], next_cursor: 'next-1' })
    const res = await get('?cursor=abc')
    expect(res.status).toBe(200)
    const { body } = await parseJsonResponse<{ data: { rows: unknown[]; next_cursor: string | null } }>(res)
    expect(body.data).toEqual({ rows: [row], next_cursor: 'next-1' })
    expect(readGjortPage).toHaveBeenCalledWith(supabase, 'company-1', 'user-1', { cursor: 'abc', sorter: false })
  })

  it('starts from the top without a cursor', async () => {
    await get()
    expect(readGjortPage).toHaveBeenCalledWith(supabase, 'company-1', 'user-1', { cursor: null, sorter: false })
  })

  it("reads the inflow sorter's links and handled letters where the company has it on", async () => {
    isInflowSorterEnabled.mockReturnValue(true)
    await get()
    expect(isInflowSorterEnabled).toHaveBeenCalledWith('company-1')
    expect(readGjortPage).toHaveBeenCalledWith(supabase, 'company-1', 'user-1', { cursor: null, sorter: true })
  })
})
