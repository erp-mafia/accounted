import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createTableMockSupabase, parseJsonResponse } from '@/tests/helpers'

const session = createTableMockSupabase()
const mocks = vi.hoisted(() => ({ requireAuth: vi.fn(), membership: vi.fn() }))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: (...a: unknown[]) => mocks.requireAuth(...a) }))
vi.mock('@/lib/clients/fetch-client-overview', () => ({ getByraMembership: (...a: unknown[]) => mocks.membership(...a) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn() }))

import { PUT } from '../route'

const ME = '33333333-3333-4333-8333-333333333333'
const COLLEAGUE = '44444444-4444-4444-8444-444444444444'
const at = (day: string) => ({ params: Promise.resolve({ day }) })
const put = (payload: unknown) =>
  new Request('https://app.test/api/byra/time/weeks/2026-12-16', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })

beforeEach(() => {
  vi.clearAllMocks()
  session.reset()
  mocks.requireAuth.mockResolvedValue({ user: { id: ME }, supabase: session.supabase, error: null })
  mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'member' })
  session.setTable('byra_time_weeks', { data: { locked_at: '2026-12-18T15:00:00Z' } })
})

describe('PUT /api/byra/time/weeks/:day', () => {
  it('answers 401 without a session, 404 for no day and 400 without locked', async () => {
    expect((await PUT(put({ locked: true }), at('2026-13-40'))).status).toBe(404)
    expect((await PUT(put({}), at('2026-12-16'))).status).toBe(400)
    mocks.requireAuth.mockResolvedValue({ user: null, supabase: session.supabase, error: NextResponse.json({}, { status: 401 }) })
    expect((await PUT(put({ locked: true }), at('2026-12-16'))).status).toBe(401)
  })

  it("locks the caller's week from any day of it, and opens it again", async () => {
    const { status, body } = await parseJsonResponse<{ data: unknown }>(await PUT(put({ locked: true }), at('2026-12-16')))
    expect(status).toBe(200)
    expect(body.data).toEqual({ user_id: ME, week_start: '2026-12-14', locked_at: '2026-12-18T15:00:00Z' })
    expect(session.findCall('byra_time_weeks', 'insert')?.[0]).toEqual({ team_id: 'team-1', user_id: ME, week_start: '2026-12-14', locked_by: ME })
    const opened = await parseJsonResponse<{ data: { locked_at: string | null } }>(await PUT(put({ locked: false }), at('2026-12-16')))
    expect(opened.body.data.locked_at).toBeNull()
  })

  it("leaves a colleague's week to an owner or admin", async () => {
    expect((await PUT(put({ locked: true, user_id: COLLEAGUE }), at('2026-12-16'))).status).toBe(403)
    mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'owner' })
    expect((await PUT(put({ locked: true, user_id: COLLEAGUE }), at('2026-12-16'))).status).toBe(200)
  })
})
