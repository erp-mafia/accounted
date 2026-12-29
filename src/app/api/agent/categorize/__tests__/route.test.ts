import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createMockRouteParams, parseJsonResponse } from '@/tests/helpers'

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: () => requireAuthMock() }))
vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: vi.fn().mockResolvedValue('company-1') }))
const checkRate = vi.fn()
vi.mock('@/lib/rate-limits/agent', () => ({
  checkAgentRateLimit: () => checkRate(),
  agentRateLimitResponseBody: () => ({ error: 'rate' }),
}))
vi.mock('@/lib/sandbox/guard', () => ({ guardSandbox: vi.fn().mockResolvedValue(null) }))
const requireCapability = vi.fn()
vi.mock('@/lib/entitlements/has-capability', () => ({ requireCapability: () => requireCapability() }))
vi.mock('@/lib/entitlements/keys', () => ({ CAPABILITY: { ai: 'ai' } }))
const aiStatus = vi.fn()
vi.mock('@/lib/ai', () => ({ getAiStatus: () => aiStatus() }))
const gatherCandidates = vi.fn()
vi.mock('@/lib/agent/categorize/candidates', () => ({ gatherCandidates: (...a: unknown[]) => gatherCandidates(...a) }))
const gatherUnderlag = vi.fn()
vi.mock('@/lib/agent/categorize/underlag', () => ({ gatherUnderlag: (...a: unknown[]) => gatherUnderlag(...a) }))
const selectAccount = vi.fn()
vi.mock('@/lib/agent/categorize/select-account', () => ({ selectAccount: (...a: unknown[]) => selectAccount(...a) }))

import { POST } from '../route'

// supabase router: membership + transactions + companies + company_settings.
function makeSupabase(opts: { tx?: unknown; member?: boolean } = {}) {
  return {
    auth: { getUser: vi.fn() },
    from(table: string) {
      const rows: Record<string, unknown> = {
        company_members: opts.member === false ? null : { user_id: 'user-1' },
        transactions: opts.tx === undefined ? { id: 'tx-1' } : opts.tx,
        companies: { entity_type: 'aktiebolag' },
        company_settings: { vat_registered: true },
      }
      // Answers with the columns asked for and no others, as PostgREST does.
      let columns = '*'
      const row = () => {
        const whole = rows[table] as Record<string, unknown> | null
        if (!whole || columns === '*') return whole
        const names = new Set(columns.split(',').map((name) => name.trim()))
        return Object.fromEntries(Object.entries(whole).filter(([name]) => names.has(name)))
      }
      const chain = {
        select: (list: string) => {
          columns = list
          return chain
        },
        eq: () => chain,
        maybeSingle: async () => ({ data: row() }),
      }
      return chain
    },
  }
}
const supabase = makeSupabase()

const VALID_TX = '11111111-1111-4111-8111-111111111111'
const body = (o: Record<string, unknown> = {}) => ({ transaction_id: VALID_TX, ...o })

beforeEach(() => {
  vi.clearAllMocks()
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })
  checkRate.mockResolvedValue({ ok: true })
  requireCapability.mockResolvedValue(null)
  aiStatus.mockReturnValue({ configured: true })
  gatherCandidates.mockResolvedValue([{ account: '5410', label: 'Material', vatTreatment: 'standard_25', source: 'counterparty_template', confidence: 0.9 }])
  gatherUnderlag.mockResolvedValue('Kvitto: Biltema, totalt 499 SEK.')
  selectAccount.mockResolvedValue({
    account: '5410', category: null, vatTreatment: 'standard_25', reverseCharge: false,
    confidence: 0.86, modelConfidence: 'high', agreement: 1, reasoning: 'r',
    choice: { kind: 'candidate', account: '5410' }, model: 'qwen3.8', fromCandidate: true,
  })
})

describe('POST /api/agent/categorize', () => {
  it('401 when unauthenticated', async () => {
    requireAuthMock.mockResolvedValue({ user: null, supabase, error: NextResponse.json({ error: 'x' }, { status: 401 }) })
    expect((await POST(createMockRequest('/x', { method: 'POST', body: body() }), createMockRouteParams({}))).status).toBe(401)
    expect(selectAccount).not.toHaveBeenCalled()
  })
  it('resolves the session through requireAuth (withRouteContext), never a hand-rolled getUser()', async () => {
    await POST(createMockRequest('/x', { method: 'POST', body: body() }), createMockRouteParams({}))
    expect(requireAuthMock).toHaveBeenCalledTimes(1)
    expect(supabase.auth.getUser).not.toHaveBeenCalled()
  })
  it('403 when the body names a company the caller is not a member of', async () => {
    const other = '22222222-2222-4222-8222-222222222222'
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase: makeSupabase({ member: false }), error: null })
    const res = await POST(createMockRequest('/x', { method: 'POST', body: body({ company_id: other }) }), createMockRouteParams({}))
    expect(res.status).toBe(403)
    expect(selectAccount).not.toHaveBeenCalled()
  })
  it('uses the active company without a membership round trip when no override is given', async () => {
    const res = await POST(createMockRequest('/x', { method: 'POST', body: body() }), createMockRouteParams({}))
    expect(res.status).toBe(200)
    expect(gatherCandidates).toHaveBeenCalledWith(expect.anything(), 'company-1', expect.anything())
  })
  it('gathers the candidates from the whole bank row, as the transactions page does', async () => {
    const tx = { id: VALID_TX, amount: -500, cash_account_id: 'ca-1', mcc_code: 5541, counterparty_account: '5050-1055', amount_sek: -5600, stripe_managed_payments: true }
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase: makeSupabase({ tx }), error: null })
    await POST(createMockRequest('/x', { method: 'POST', body: body() }), createMockRouteParams({}))
    expect(gatherCandidates).toHaveBeenCalledWith(expect.anything(), 'company-1', expect.objectContaining(tx))
  })
  it('429 when rate limited', async () => {
    checkRate.mockResolvedValue({ ok: false })
    expect((await POST(createMockRequest('/x', { method: 'POST', body: body() }), createMockRouteParams({}))).status).toBe(429)
  })
  it('400 on a missing/invalid transaction_id', async () => {
    expect((await POST(createMockRequest('/x', { method: 'POST', body: {} }), createMockRouteParams({}))).status).toBe(400)
    expect((await POST(createMockRequest('/x', { method: 'POST', body: { transaction_id: 'nope' } }), createMockRouteParams({}))).status).toBe(400)
  })
  it('403 without the ai capability', async () => {
    requireCapability.mockResolvedValue(NextResponse.json({ error: 'pay' }, { status: 403 }))
    expect((await POST(createMockRequest('/x', { method: 'POST', body: body() }), createMockRouteParams({}))).status).toBe(403)
  })
  it('503 when no backend is configured', async () => {
    aiStatus.mockReturnValue({ configured: false })
    const res = await POST(createMockRequest('/x', { method: 'POST', body: body() }), createMockRouteParams({}))
    const { status, body: b } = await parseJsonResponse<{ code: string }>(res)
    expect(status).toBe(503)
    expect(b.code).toBe('ai_unconfigured')
    expect(selectAccount).not.toHaveBeenCalled()
  })
  it('404 when the transaction is not found / not this company', async () => {
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase: makeSupabase({ tx: null }), error: null })
    const res = await POST(createMockRequest('/x', { method: 'POST', body: body() }), createMockRouteParams({}))
    expect(res.status).toBe(404)
    expect(selectAccount).not.toHaveBeenCalled()
  })
  it('returns the selection + candidate slate on the happy path', async () => {
    const res = await POST(createMockRequest('/x', { method: 'POST', body: body({ samples: 3, underlag: 'Biltema AB 499 kr' }) }), createMockRouteParams({}))
    const { status, body: b } = await parseJsonResponse<{
      data: { account: string; confidence: number; candidates: { account: string }[] }
    }>(res)
    expect(status).toBe(200)
    expect(b.data.account).toBe('5410')
    expect(b.data.confidence).toBe(0.86)
    expect(b.data.candidates[0].account).toBe('5410')
    // A caller-supplied underlag is used verbatim (no server gather).
    expect(gatherUnderlag).not.toHaveBeenCalled()
    expect(selectAccount).toHaveBeenCalledWith(
      expect.objectContaining({ entityType: 'aktiebolag', vatRegistered: true, underlag: 'Biltema AB 499 kr', samples: 3 }),
    )
  })

  it('reads with a dialog-attached document ahead of the row, keyed on it and never stored', async () => {
    const doc = '33333333-3333-4333-8333-333333333333'
    const upsert = vi.fn(async () => ({ error: null }))
    const sb = makeSupabase({ tx: { id: VALID_TX, document_id: null } })
    const from = sb.from.bind(sb)
    sb.from = (table: string) => (table === 'transaction_assistant_reads' ? ({ upsert } as never) : from(table))
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase: sb, error: null })
    const res = await POST(createMockRequest('/x', { method: 'POST', body: body({ document_id: doc }) }), createMockRouteParams({}))
    const { status, body: b } = await parseJsonResponse<{ data: { underlag_key: string | null; has_underlag: boolean } }>(res)
    expect(status).toBe(200)
    expect(gatherUnderlag).toHaveBeenCalledWith(expect.anything(), 'company-1', VALID_TX, doc)
    expect(b.data.underlag_key).toBe(doc)
    expect(b.data.has_underlag).toBe(true)
    expect(upsert).not.toHaveBeenCalled()
  })

  it('400 on a malformed document_id', async () => {
    const res = await POST(createMockRequest('/x', { method: 'POST', body: body({ document_id: 'not-a-uuid' }) }), createMockRouteParams({}))
    expect(res.status).toBe(400)
    expect(selectAccount).not.toHaveBeenCalled()
  })

  it('500 with the failure logged when the read fails', async () => {
    selectAccount.mockRejectedValue(new Error('model call timed out'))
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await POST(createMockRequest('/x', { method: 'POST', body: body({ underlag: 'Biltema AB 499 kr' }) }), createMockRouteParams({}))
      expect(res.status).toBe(500)
      const logged = errors.mock.calls.map((args) => args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '))
      expect(logged.some((line) => line.includes('categorize read failed'))).toBe(true)
      expect(logged.some((line) => line.includes('model call timed out'))).toBe(true)
    } finally {
      errors.mockRestore()
    }
  })

  it('gathers underlag server-side when the caller did not supply it', async () => {
    await POST(createMockRequest('/x', { method: 'POST', body: body() }), createMockRouteParams({}))
    expect(gatherUnderlag).toHaveBeenCalled()
    expect(selectAccount).toHaveBeenCalledWith(
      expect.objectContaining({ underlag: 'Kvitto: Biltema, totalt 499 SEK.' }),
    )
  })
})
