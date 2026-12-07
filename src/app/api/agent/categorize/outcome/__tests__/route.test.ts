import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest } from '@/tests/helpers'

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: () => requireAuthMock() }))
vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: vi.fn().mockResolvedValue('company-1') }))
const guardSandbox = vi.fn()
vi.mock('@/lib/sandbox/guard', () => ({ guardSandbox: () => guardSandbox() }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => serviceClient }))

import { POST } from '../route'

// The samples the service role writes: the corpus takes no insert from a session.
const inserts: Record<string, unknown>[] = []
const serviceClient = {
  from: (table: string) => ({
    insert: async (payload: Record<string, unknown>) => {
      if (table === 'categorize_calibration_samples') inserts.push(payload)
      return { error: null }
    },
  }),
}
// What the person's own session tried to write there: always nothing.
const sessionInserts: Record<string, unknown>[] = []
// company_members.maybeSingle() feeds the membership check. Default: a member.
function makeSupabase(membership: unknown = { user_id: 'user-1' }) {
  return {
    from(table: string) {
      const chain = {
        select: () => chain,
        eq: () => chain,
        maybeSingle: async () => ({ data: membership, error: null }),
        insert: async (payload: Record<string, unknown>) => {
          if (table === 'categorize_calibration_samples') sessionInserts.push(payload)
          return { error: null }
        },
      }
      return chain
    },
  }
}
const supabase = makeSupabase()

const body = (o: Record<string, unknown> = {}) => ({ confidence: 0.9, booked_account: '5410', ...o })

beforeEach(() => {
  vi.clearAllMocks()
  inserts.length = 0
  sessionInserts.length = 0
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })
  guardSandbox.mockResolvedValue(null)
})

describe('POST /api/agent/categorize/outcome', () => {
  it('401 when unauthenticated', async () => {
    requireAuthMock.mockResolvedValue({ user: null, supabase, error: NextResponse.json({ error: 'x' }, { status: 401 }) })
    expect((await POST(createMockRequest('/x', { method: 'POST', body: body() }))).status).toBe(401)
  })

  it('400 on an invalid body', async () => {
    expect((await POST(createMockRequest('/x', { method: 'POST', body: { confidence: 2 } }))).status).toBe(400)
    expect((await POST(createMockRequest('/x', { method: 'POST', body: { booked_account: '5410' } }))).status).toBe(400)
  })

  it('403 without company membership', async () => {
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase: makeSupabase(null), error: null })
    expect((await POST(createMockRequest('/x', { method: 'POST', body: body() }))).status).toBe(403)
  })

  it('skips sandbox bookings (204, no sample)', async () => {
    guardSandbox.mockResolvedValue(NextResponse.json({ error: 'sandbox' }, { status: 403 }))
    const res = await POST(createMockRequest('/x', { method: 'POST', body: body() }))
    expect(res.status).toBe(204)
    expect(inserts).toHaveLength(0)
  })

  it('logs was_correct=true when the proposed account was booked', async () => {
    const res = await POST(
      createMockRequest('/x', {
        method: 'POST',
        body: body({ proposed_account: '5410', booked_account: '5410', confidence: 0.86, source: 'counterparty_template' }),
      }),
    )
    expect(res.status).toBe(204)
    expect(inserts).toHaveLength(1)
    expect(inserts[0]).toMatchObject({
      confidence: 0.86,
      proposed_account: '5410',
      booked_account: '5410',
      was_correct: true,
      source: 'counterparty_template',
    })
  })

  it('writes the sample with the service role, never through the session', async () => {
    const res = await POST(createMockRequest('/x', { method: 'POST', body: body({ proposed_account: '5410' }) }))
    expect(res.status).toBe(204)
    expect(inserts).toHaveLength(1)
    expect(sessionInserts).toHaveLength(0)
  })

  it('writes an anonymous row: no company_id and no amount', async () => {
    await POST(
      createMockRequest('/x', {
        method: 'POST',
        body: body({ proposed_account: '5410', booked_account: '5410', amount: 499 }),
      }),
    )
    expect(inserts).toHaveLength(1)
    expect(inserts[0]).not.toHaveProperty('company_id')
    expect(inserts[0]).not.toHaveProperty('amount')
  })

  it('logs was_correct=false when the user booked a different account', async () => {
    await POST(createMockRequest('/x', { method: 'POST', body: body({ proposed_account: '5410', booked_account: '6110' }) }))
    expect(inserts[0].was_correct).toBe(false)
  })

  it('logs was_correct=false when there was no proposed account', async () => {
    await POST(createMockRequest('/x', { method: 'POST', body: body({ proposed_account: null, booked_account: '5410' }) }))
    expect(inserts[0].was_correct).toBe(false)
  })

  describe('pooling choice (Datadelning och AI)', () => {
    const companyId = '11111111-1111-4111-8111-111111111111'
    // company_capability_config answers which of the asked companies opted out.
    function withPooling(optedOut: boolean) {
      const base = makeSupabase()
      return {
        from(table: string) {
          if (table !== 'company_capability_config' && table !== 'company_settings') return base.from(table)
          // company_settings answers which of them are sandboxes: none here.
          const result = { data: optedOut && table === 'company_capability_config' ? [{ company_id: companyId }] : [], error: null }
          const chain = {
            select: () => chain,
            eq: () => chain,
            in: () => chain,
            then: (resolve: (v: unknown) => void) => resolve(result),
          }
          return chain
        },
      }
    }

    it('adds no sample for a company that opted out of pooling', async () => {
      requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase: withPooling(true), error: null })
      const res = await POST(createMockRequest('/x', { method: 'POST', body: body({ company_id: companyId, proposed_account: '5410' }) }))
      expect(res.status).toBe(204)
      expect(inserts).toHaveLength(0)
    })

    it('adds the sample for a company that pools (the default)', async () => {
      requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase: withPooling(false), error: null })
      await POST(createMockRequest('/x', { method: 'POST', body: body({ company_id: companyId, proposed_account: '5410' }) }))
      expect(inserts).toHaveLength(1)
    })
  })
})
