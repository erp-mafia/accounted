import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createQueuedMockSupabase, createMockRequest, createMockRouteParams, parseJsonResponse } from '@/tests/helpers'

const { supabase, enqueue, reset } = createQueuedMockSupabase()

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

import { DELETE } from '../route'

const JE_ID = '33333333-3333-4333-8333-333333333333'

const remove = async (id = JE_ID) =>
  parseJsonResponse<{ data?: unknown; error?: unknown }>(
    await DELETE(
      createMockRequest(`/api/bookkeeping/journal-entries/${id}/opening-balance-mark`, { method: 'DELETE' }),
      createMockRouteParams({ id }),
    ),
  )

describe('DELETE /api/bookkeeping/journal-entries/[id]/opening-balance-mark (#5524)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase })
    requireWriteMock.mockResolvedValue({ ok: true })
  })

  it('answers 401 when not signed in', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    expect((await remove()).status).toBe(401)
    expect(supabase.rpc).not.toHaveBeenCalled()
  })

  it('answers 403 for a viewer', async () => {
    requireWriteMock.mockResolvedValue({ ok: false, response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) })
    expect((await remove()).status).toBe(403)
    expect(supabase.rpc).not.toHaveBeenCalled()
  })

  it('answers 404 for an id that names no verifikat', async () => {
    expect((await remove('nope')).status).toBe(404)
    expect(supabase.rpc).not.toHaveBeenCalled()

    enqueue({ error: { message: 'Journal entry not found' } })
    expect((await remove()).status).toBe(404)
  })

  it.each([
    ['Only company owners and admins can re-tag opening balances', 403, /^Endast ägare och administratörer/],
    ['Only a posted entry tagged as opening balance can be untagged (status posted, source_type manual)', 400, /inte markerad som ingående balans/],
    ['Entry is the opening balance of its fiscal period, or a SIE import is unfinished; it cannot be untagged', 400, /korrigerar du den i stället, och pågår en SIE-import/],
    ['Cannot re-tag an entry in a closed fiscal period', 400, /^Perioden är stängd/],
    ['Cannot re-tag an entry in a locked fiscal period', 400, /^Perioden är låst/],
    ['deadlock detected', 500, /^Kunde inte ta bort markeringen/],
  ])('says in Swedish why it is refused: %s', async (message, expectedStatus, expected) => {
    enqueue({ error: { message } })
    const { status, body } = await remove()
    expect(status).toBe(expectedStatus)
    expect(body.error).toMatch(expected)
  })

  it('takes the mark off', async () => {
    enqueue({ data: { untagged: true, source_type: 'manual' } })
    const { status, body } = await remove()
    expect(status).toBe(200)
    expect(body.data).toEqual({ untagged: true, source_type: 'manual' })
    expect(supabase.rpc).toHaveBeenCalledWith('unmark_entry_as_opening_balance', {
      p_company_id: 'company-1',
      p_entry_id: JE_ID,
    })
  })
})
