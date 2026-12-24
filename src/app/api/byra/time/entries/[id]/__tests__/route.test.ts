import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createTableMockSupabase, parseJsonResponse } from '@/tests/helpers'

const session = createTableMockSupabase()
const mocks = vi.hoisted(() => ({ requireAuth: vi.fn(), membership: vi.fn() }))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: (...a: unknown[]) => mocks.requireAuth(...a) }))
vi.mock('@/lib/clients/fetch-client-overview', () => ({ getByraMembership: (...a: unknown[]) => mocks.membership(...a) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn() }))

import { DELETE, PATCH } from '../route'

const ALFA = '11111111-1111-4111-8111-111111111111'
const ME = '33333333-3333-4333-8333-333333333333'
const COLLEAGUE = '44444444-4444-4444-8444-444444444444'
const ENTRY = '55555555-5555-4555-8555-555555555555'

const row = (extra: Record<string, unknown> = {}) => ({
  id: ENTRY,
  user_id: ME,
  kind: 'client',
  company_id: ALFA,
  client_name: 'Alfa AB',
  activity: 'Lön',
  worked_on: '2026-12-16',
  hours: 2,
  billable_hours: 2,
  note: null,
  source: 'app',
  external_reference: null,
  created_at: '2026-12-16T10:00:00Z',
  updated_at: '2026-12-16T10:00:00Z',
  ...extra,
})
const at = (id: string) => ({ params: Promise.resolve({ id }) })
const patch = (payload: unknown) =>
  new Request(`https://app.test/api/byra/time/entries/${ENTRY}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
const del = () => new Request(`https://app.test/api/byra/time/entries/${ENTRY}`, { method: 'DELETE' })

let stored: ReturnType<typeof row> | null
beforeEach(() => {
  vi.clearAllMocks()
  session.reset()
  stored = row()
  mocks.requireAuth.mockResolvedValue({ user: { id: ME }, supabase: session.supabase, error: null })
  mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'member' })
  session.setTable('byra_time_entries', (chain) => {
    const change = chain.find((c) => c.method === 'update')?.args[0] as Record<string, unknown> | undefined
    if (chain.some((c) => c.method === 'delete')) return { data: stored ? [{ id: ENTRY }] : [] }
    return { data: stored && change ? { ...stored, ...change } : stored }
  })
})

describe('PATCH /api/byra/time/entries/:id', () => {
  it('answers 401 without a session, 404 for no uuid and 400 for nothing to change', async () => {
    expect((await PATCH(patch({ hours: 3 }), at('nope'))).status).toBe(404)
    expect((await PATCH(patch({}), at(ENTRY))).status).toBe(400)
    expect((await PATCH(patch({ hours: 1.234 }), at(ENTRY))).status).toBe(400)
    mocks.requireAuth.mockResolvedValue({ user: null, supabase: session.supabase, error: NextResponse.json({}, { status: 401 }) })
    expect((await PATCH(patch({ hours: 3 }), at(ENTRY))).status).toBe(401)
    expect(session.findCall('byra_time_entries', 'update')).toBeUndefined()
  })

  it('lets hours to bill follow the hours, and keeps them once set apart', async () => {
    const { status, body } = await parseJsonResponse<{ data: { entry: { billable_hours: number } } }>(await PATCH(patch({ hours: 3 }), at(ENTRY)))
    expect(status).toBe(200)
    expect(body.data.entry.billable_hours).toBe(3)
    stored = row({ billable_hours: 0 })
    const apart = await parseJsonResponse<{ data: { entry: { billable_hours: number } } }>(await PATCH(patch({ hours: 3 }), at(ENTRY)))
    expect(apart.body.data.entry.billable_hours).toBe(0)
  })

  it('drops the client when client hours become internal', async () => {
    await PATCH(patch({ kind: 'internal' }), at(ENTRY))
    expect(session.findCall('byra_time_entries', 'update')?.[0]).toMatchObject({ kind: 'internal', company_id: null, client_name: null, billable_hours: 0 })
  })

  it("answers 404 for a colleague's hours to a member; an owner changes their client hours, not their absence", async () => {
    stored = row({ user_id: COLLEAGUE })
    expect((await PATCH(patch({ hours: 3 }), at(ENTRY))).status).toBe(404)
    mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'admin' })
    expect((await PATCH(patch({ hours: 3 }), at(ENTRY))).status).toBe(200)
    stored = row({ user_id: COLLEAGUE, kind: 'absence', company_id: null, client_name: null, activity: null, billable_hours: 0 })
    expect((await PATCH(patch({ hours: 3 }), at(ENTRY))).status).toBe(404)
  })
})

describe('DELETE /api/byra/time/entries/:id', () => {
  it('removes own hours, and answers 404 once they are gone', async () => {
    const { status, body } = await parseJsonResponse<{ data: { id: string } }>(await DELETE(del(), at(ENTRY)))
    expect([status, body.data.id]).toEqual([200, ENTRY])
    stored = null
    expect((await DELETE(del(), at(ENTRY))).status).toBe(404)
    expect((await DELETE(del(), at('nope'))).status).toBe(404)
  })
})
