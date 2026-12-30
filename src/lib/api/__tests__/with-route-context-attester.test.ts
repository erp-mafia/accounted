import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockSupabase, parseJsonResponse } from '@/tests/helpers'
import type { ActiveCompanyFacts } from '@/lib/company/active-company'
import type { CompanyRole } from '@/types'

const state = vi.hoisted(() => ({ session: null as unknown, role: 'attester' as CompanyRole }))

vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: vi.fn(async () => ({ user: { id: 'user-1' }, supabase: state.session })),
}))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn(async (_supabase: unknown, _userId: string, facts?: ActiveCompanyFacts) => {
    if (facts) facts.role = state.role
    return 'company-1'
  }),
}))
vi.mock('@/lib/auth/company-scoped-client', () => ({ createCompanyScopedClient: vi.fn(() => ({ scoped: true })) }))

import { createCompanyScopedClient } from '@/lib/auth/company-scoped-client'
import { withRouteContext } from '../with-route-context'

const PARAMS = { params: Promise.resolve({}) }
const ID = '7f3c2a10-1b2c-4d5e-8f90-123456789abc'

describe('withRouteContext: the attester role', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    state.session = createMockSupabase().supabase
    state.role = 'attester'
  })

  it('refuses every route but its own before the handler runs, in its own words', async () => {
    const handler = vi.fn(async () => NextResponse.json({ ok: true }))
    const route = withRouteContext('test.attester', handler)
    for (const [method, path] of [
      ['GET', `/api/salary/runs/${ID}/underlag/pdf`],
      ['GET', '/api/salary/runs'],
      ['GET', '/api/transactions'],
      ['GET', '/api/bookkeeping/journal-entries'],
      ['GET', '/api/reports/general-ledger'],
      ['GET', `/api/documents/${ID}/inline`],
      ['GET', '/api/supplier-invoices'],
      ['GET', `/api/supplier-invoices/${ID}`],
      ['POST', `/api/supplier-invoices/${ID}/approve`],
      ['PUT', '/api/supplier-invoices/attest-policy'],
      ['GET', '/api/invoices'],
      ['GET', '/api/events'],
    ]) {
      const res = await route(new Request(`http://localhost${path}`, { method }), PARAMS)
      expect(res.status, path).toBe(403)
      const { body } = await parseJsonResponse(res)
      expect(JSON.stringify(body), path).toContain('ATTESTER_ROUTE_NOT_ALLOWED')
    }
    expect(handler).not.toHaveBeenCalled()
  })

  it("lets its two routes through on the person's own session, never a wider client", async () => {
    const seen: unknown[] = []
    const route = withRouteContext('test.attester', async (_req, { supabase }) => {
      seen.push(supabase)
      return NextResponse.json({ ok: true })
    })
    for (const [method, path] of [
      ['POST', '/api/supplier-invoices/attest-queue/decisions'],
      ['GET', `/api/supplier-invoices/attest-queue/document/${ID}`],
    ]) {
      expect((await route(new Request(`http://localhost${path}`, { method }), PARAMS)).status, path).toBe(200)
    }
    expect(seen).toEqual([state.session, state.session])
    expect(createCompanyScopedClient).not.toHaveBeenCalled()
  })
})
