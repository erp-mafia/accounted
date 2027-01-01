import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRowsMockSupabase } from '@/tests/helpers'
import type { ActorContext } from '../server'
import {
  VIEW_APPROVAL_META_KEY,
  VIEW_TOKEN_TTL_SECONDS,
  approvalViewFor,
  approvalViewMeta,
  checkViewApprovalToken,
  mintViewApprovalToken,
} from '../view-approval'

const KEY = '11111111-1111-4111-8111-111111111111'
const OTHER_KEY = '22222222-2222-4222-8222-222222222222'
const USER = '33333333-3333-4333-8333-333333333333'
const OTHER_USER = '44444444-4444-4444-8444-444444444444'
const COMPANY = '5a5a5a5a-5a5a-4a5a-8a5a-5a5a5a5a5a5a'
const OTHER_COMPANY = '66666666-6666-4666-8666-666666666666'
const OP = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a'
const OTHER_OP = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b'
const NOW = new Date('2026-11-06T10:00:00.000Z')
const BINDING = { apiKeyId: KEY, userId: USER, companyId: COMPANY, operationId: OP }

const WITH_APPROVE = ['pending_operations:read', 'pending_operations:approve', 'transactions:write']
/** What the one-click sign-in gives: everything but approve. */
const WITHOUT_APPROVE = ['pending_operations:read', 'transactions:write', 'payroll:read', 'payroll:write']

beforeEach(() => {
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role-secret')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('view approval tokens', () => {
  it('passes for the proposal, its company, the key and the person it was minted for', () => {
    const token = mintViewApprovalToken(BINDING, NOW)
    expect(token).toMatch(/^va2\.\d+\.[A-Za-z0-9_-]{43}$/)
    expect(checkViewApprovalToken(token, BINDING, NOW)).toEqual({ ok: true })
    // Ids are matched without regard to case, as ids are.
    expect(checkViewApprovalToken(token, { ...BINDING, operationId: OP.toUpperCase(), companyId: COMPANY.toUpperCase() }, NOW)).toEqual({ ok: true })
  })

  it.each([
    ['another proposal', { operationId: OTHER_OP }],
    ['another key', { apiKeyId: OTHER_KEY }],
    ['another person', { userId: OTHER_USER }],
    ['another company', { companyId: OTHER_COMPANY }],
  ])('never passes for %s', (_what, other) => {
    const token = mintViewApprovalToken(BINDING, NOW)
    expect(checkViewApprovalToken(token, { ...BINDING, ...other }, NOW)).toEqual({ ok: false, reason: 'mismatch' })
  })

  it('expires, and a moved expiry breaks the signature', () => {
    const token = mintViewApprovalToken(BINDING, NOW)
    const later = new Date(NOW.getTime() + (VIEW_TOKEN_TTL_SECONDS + 1) * 1000)
    expect(checkViewApprovalToken(token, BINDING, later)).toEqual({ ok: false, reason: 'expired' })
    const [prefix, expiresAt, signature] = token.split('.')
    const stretched = `${prefix}.${Number(expiresAt) + 3600}.${signature}`
    expect(checkViewApprovalToken(stretched, BINDING, NOW)).toEqual({ ok: false, reason: 'mismatch' })
  })

  it('never passes under another secret', () => {
    const token = mintViewApprovalToken(BINDING, NOW)
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'another-secret')
    expect(checkViewApprovalToken(token, BINDING, NOW)).toEqual({ ok: false, reason: 'mismatch' })
  })

  it('refuses a missing or malformed token, and one of the kind before this', () => {
    for (const token of [undefined, null, '', 42]) {
      expect(checkViewApprovalToken(token, BINDING, NOW)).toEqual({ ok: false, reason: 'missing' })
    }
    for (const token of ['va2', 'va2.x.y', 'va3.1.abc', `va2.123.${'a'.repeat(42)}`, `va1.9999999999.${'a'.repeat(43)}`]) {
      expect(checkViewApprovalToken(token, BINDING, NOW)).toEqual({ ok: false, reason: 'malformed' })
    }
  })
})

describe('which connections have the approval view', () => {
  const apps = { 'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } } }
  const noApps = { 'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/tasks': {} } } }

  const viewOf = (oauthProvider: string | null | undefined, requestMeta: unknown, keyScopes = WITH_APPROVE) =>
    approvalViewFor({ oauthProvider, requestMeta, keyScopes })

  it('only one minted by the OAuth sign-in for Claude', () => {
    expect(viewOf('claude', undefined)).toBe(true)
    for (const provider of ['chatgpt', 'grok', 'cursor', 'gemini', 'local', 'registered:abc', '', null, undefined]) {
      for (const scopes of [WITH_APPROVE, WITHOUT_APPROVE]) {
        expect(viewOf(provider, undefined, scopes)).toBe(false)
        expect(viewOf(provider, apps, scopes)).toBe(false)
      }
    }
  })

  it('never for a client that says on the request that it renders no MCP Apps, even on a Claude connection', () => {
    expect(viewOf('claude', apps)).toBe(true)
    expect(viewOf('claude', {})).toBe(true)
    expect(viewOf('claude', noApps)).toBe(false)
    expect(viewOf('claude', { 'io.modelcontextprotocol/clientCapabilities': {} })).toBe(false)
  })

  it('without approve only where the request itself says that the client renders MCP Apps', () => {
    expect(viewOf('claude', apps, WITHOUT_APPROVE)).toBe(true)
    for (const meta of [undefined, {}, noApps, { 'io.modelcontextprotocol/clientCapabilities': {} }]) {
      expect(viewOf('claude', meta, WITHOUT_APPROVE)).toBe(false)
    }
  })

  it('without approve only for a key that may stage a proposal', () => {
    expect(viewOf('claude', apps, ['pending_operations:read', 'transactions:read'])).toBe(false)
    expect(viewOf('claude', apps, [])).toBe(false)
  })
})

describe('approvalViewMeta', () => {
  const actor: ActorContext = { type: 'api_key', id: KEY, approvalView: true }
  const proposal = (id: string, more: Record<string, unknown> = {}) => ({
    id,
    company_id: COMPANY,
    status: 'pending',
    operation_type: 'categorize_transaction',
    risk_level: 'low',
    params: {},
    preview_data: { amount: 125 },
    ...more,
  })
  const member = (company_id: string, role: string) => ({ user_id: USER, company_id, role, companies: { name: company_id, archived_at: null } })

  const books = (operations: Record<string, unknown>[], members = [member(COMPANY, 'owner')], lockedThrough: string | null = null) =>
    createRowsMockSupabase({
      company_members: members,
      pending_operations: operations,
      company_settings: [{ company_id: COMPANY, bookkeeping_locked_through: lockedThrough }],
      fiscal_periods: [{ id: 'fp-2026', company_id: COMPANY, period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false, locked_at: null }],
    })

  async function view(
    operations: Record<string, unknown>[],
    more: { actor?: ActorContext; keyScopes?: string[]; members?: Record<string, unknown>[]; listed?: unknown; lockedThrough?: string } = {},
  ) {
    const db = books(operations, more.members as never, more.lockedThrough)
    const meta = await approvalViewMeta(db.supabase as never, {
      actor: more.actor ?? actor,
      userId: USER,
      keyScopes: more.keyScopes ?? WITHOUT_APPROVE,
      // The list's own rows: no params and no proof of anything, as the list answers them.
      operations: 'listed' in more ? more.listed : operations.map(({ id, company_id, status, operation_type }) => ({ id, company_id, status, operation_type })),
      now: NOW,
    })
    const handed = (meta?.[VIEW_APPROVAL_META_KEY] ?? {}) as { tokens?: Record<string, string>; links?: Record<string, string> }
    return { meta, tokens: handed.tokens ?? {}, links: handed.links ?? {}, calls: db.calls }
  }

  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://app.example.test')
  })

  it('hands the view one token per pending proposal where the AI may approve too, without a read or a link', async () => {
    const { tokens, links, calls } = await view(
      [proposal(OP), proposal(OTHER_OP, { status: 'committed' })],
      { keyScopes: WITH_APPROVE },
    )
    expect(Object.keys(tokens)).toEqual([OP])
    expect(checkViewApprovalToken(tokens[OP], BINDING, NOW)).toEqual({ ok: true })
    expect(links).toEqual({})
    expect(calls).toEqual([])
  })

  it('hands out a token for what a click decides, and a link for every proposal, where the AI may not approve', async () => {
    const filing = '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c'
    const { tokens, links } = await view([
      proposal(OP),
      proposal(filing, { operation_type: 'submit_vat_declaration', risk_level: 'high' }),
      proposal(OTHER_OP, { status: 'committed' }),
    ])
    expect(Object.keys(tokens)).toEqual([OP])
    expect(checkViewApprovalToken(tokens[OP], BINDING, NOW)).toEqual({ ok: true })
    expect(links).toEqual({
      [OP]: `https://app.example.test/oppna/${COMPANY}?next=${encodeURIComponent(`/pending/${OP}`)}`,
      [filing]: `https://app.example.test/oppna/${COMPANY}?next=${encodeURIComponent(`/pending/${filing}`)}`,
    })
  })

  it('goes by the stored proposal, not by what the list says of it', async () => {
    const { tokens } = await view([proposal(OP, { operation_type: 'send_invoice', risk_level: 'high' })], {
      listed: [{ id: OP, company_id: COMPANY, status: 'pending', operation_type: 'categorize_transaction', risk_level: 'low' }],
    })
    expect(tokens).toEqual({})
  })

  it.each([
    ['a viewer', { members: [member(COMPANY, 'viewer')] }],
    ['a person who only invoices', { members: [member(COMPANY, 'invoicer')] }],
    ['a person who is no longer a member', { members: [] }],
    ['a connection that only reads in the company', { actor: { ...actor, readOnlyCompanyIds: [COMPANY] } }],
    ['a connection that does not reach the company', { actor: { ...actor, allowedCompanyIds: [OTHER_COMPANY] } }],
    ['a connection the firm has paused in the company', { actor: { ...actor, pausedCompanyIds: [COMPANY] } }],
    ['a connection without the view', { actor: { ...actor, approvalView: false } }],
    ['a caller without a key', { actor: { type: 'user' } as ActorContext }],
  ])('hands %s no token, and still the link', async (_who, more) => {
    const { tokens, links } = await view([proposal(OP)], more)
    expect(tokens).toEqual({})
    expect(Object.keys(links)).toEqual([OP])
  })

  it('judges each company of a list over several by itself', async () => {
    const { tokens } = await view([proposal(OP), proposal(OTHER_OP, { company_id: OTHER_COMPANY })], {
      members: [member(COMPANY, 'viewer'), member(OTHER_COMPANY, 'owner')],
    })
    expect(Object.keys(tokens)).toEqual([OTHER_OP])
    expect(checkViewApprovalToken(tokens[OTHER_OP], { ...BINDING, companyId: OTHER_COMPANY, operationId: OTHER_OP }, NOW)).toEqual({ ok: true })
  })

  it.each([
    ['the AI may not approve', WITHOUT_APPROVE],
    ['the AI may approve too', [...WITHOUT_APPROVE, 'pending_operations:approve']],
  ])('hands out no token for a proposal the card shows nothing of, and the link instead, where %s', async (_where, keyScopes) => {
    const salary = proposal(OP, { operation_type: 'set_run_salary', preview_data: { monthly_salary: 42000 } })
    const withoutPayroll = keyScopes.filter((scope) => !scope.startsWith('payroll:'))
    expect(Object.keys((await view([salary], { keyScopes })).tokens)).toEqual([OP])
    const held = await view([salary, proposal(OTHER_OP)], { keyScopes: withoutPayroll })
    expect(Object.keys(held.tokens)).toEqual([OTHER_OP])
    expect(Object.keys(held.links)).toContain(OP)
  })

  it('hands out no token for a booking in a locked period, and the link instead', async () => {
    const day = (id: string, date: string) => proposal(id, { preview_data: { date, amount: 125 } })
    const { tokens, links } = await view([day(OP, '2026-01-31'), day(OTHER_OP, '2026-02-01')], { lockedThrough: '2026-01-31' })
    expect(Object.keys(tokens)).toEqual([OTHER_OP])
    expect(Object.keys(links)).toEqual([OP, OTHER_OP])
  })

  it('hands out no token for a proposal without a preview', async () => {
    expect((await view([proposal(OP, { preview_data: null })])).tokens).toEqual({})
  })

  it('names no address in Accounted on a deployment that does not know its own', async () => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', '')
    expect((await view([proposal(OP)])).links).toEqual({})
  })

  it('carries nothing when there is nothing pending', async () => {
    expect((await view([proposal(OP, { status: 'rejected' })])).meta).toBeNull()
    expect((await view([], { listed: undefined })).meta).toBeNull()
  })
})
