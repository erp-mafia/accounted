/**
 * The INK2, the NE-bilaga and the kassaflödesanalys with a period_id that is
 * not the active company's: a page still holding the previous company's year
 * after a company switch. The routes and the builders are real. It is a
 * stale request, so a 404 PERIOD_NOT_FOUND; it was a 500. A period read that
 * failed is still a failure.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockRequest, createTableMockSupabase, parseJsonResponse } from '@/tests/helpers'

const { supabase, setTable, reset } = createTableMockSupabase()

vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: vi.fn(async () => ({ user: { id: 'user-1' }, supabase, error: null })),
}))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

import { GET as ink2 } from '../ink2/route'
import { GET as neBilaga } from '../ne-bilaga/route'
import { GET as kassaflodesanalys } from '../kassaflodesanalys/route'

const PERIOD_ID = '11111111-1111-4111-8111-111111111111'
const DOORS = [
  ['ink2', ink2],
  ['ne-bilaga', neBilaga],
  ['kassaflodesanalys', kassaflodesanalys],
] as const

beforeEach(() => {
  reset()
})

describe.each(DOORS)('GET /api/reports/%s', (path, get) => {
  const call = () =>
    get(createMockRequest(`/api/reports/${path}`, { searchParams: { period_id: PERIOD_ID } }), { params: Promise.resolve({}) })

  it('404 PERIOD_NOT_FOUND when the active company has no such period', async () => {
    setTable('fiscal_periods', {
      data: null,
      error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' },
    })
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(await call())
    expect(status).toBe(404)
    expect(body.error).toMatchObject({ code: 'PERIOD_NOT_FOUND', message: 'Räkenskapsperioden kunde inte hittas.' })
  })

  it('500, not 404, when the period read failed', async () => {
    setTable('fiscal_periods', {
      data: null,
      error: { code: '57014', message: 'canceling statement due to statement timeout' },
    })
    expect((await call()).status).toBe(500)
  })
})
