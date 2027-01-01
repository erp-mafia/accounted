/**
 * A connection without pending_operations:approve, which is what the one-click
 * sign-in gives: the AI proposes and may neither approve nor reject, and the
 * person's own click on the card decides (view-approval.ts). Everything runs
 * through the dispatcher, as the client calls it: the card is drawn, its
 * tokens are read from the result's _meta, and a click sends one back.
 *
 * Held here: the click decides and is recorded as the person's; every way the
 * AI has of its own is refused; a click that fails a lock decides nothing and
 * is sent to Accounted, never to the AI's approve tool.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eventBus } from '@/lib/events/bus'
import { createTableMockSupabase, type TableMockResolver } from '@/tests/helpers'

const mocks = vi.hoisted(() => ({
  commit: vi.fn(),
  append: vi.fn(),
  serviceClient: null as unknown,
}))

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn() }))
vi.mock('@/lib/pending-operations/commit', () => ({
  commitPendingOperation: (...args: unknown[]) => mocks.commit(...args),
}))
vi.mock('@/lib/processing-history/append', () => ({ appendProcessingHistory: (...args: unknown[]) => mocks.append(...args) }))
vi.mock('@/lib/clients/fetch-client-overview', () => ({ getByraMembership: vi.fn().mockResolvedValue(null) }))
vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements/has-capability')>()),
  hasCapability: vi.fn().mockResolvedValue(true),
}))
vi.mock('@/lib/auth/api-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
  validateApiKey: vi.fn(),
  createServiceClientNoCookies: vi.fn(() => mocks.serviceClient),
}))

import { handleMcpRequest } from '../server'
import { validateApiKey } from '@/lib/auth/api-keys'
import { VIEW_APPROVAL_META_KEY, VIEW_TOKEN_TTL_SECONDS, mintViewApprovalToken } from '../view-approval'

const COMPANY = '11111111-1111-4111-8111-111111111111'
const USER = 'user-1'
const KEY = 'key-1'
const BOOKING = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a'
const VOUCHER = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b'
const FILING = '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c'

const APPROVE = 'gnubok_approve_from_view'
const REJECT = 'gnubok_reject_from_view'
const CLICKS: Array<[string, string]> = [['Godkänn', APPROVE], ['Avvisa', REJECT]]

const clickKey = {
  userId: USER,
  companyId: COMPANY,
  scopes: ['companies:read', 'pending_operations:read', 'transactions:read', 'transactions:write'],
  apiKeyId: KEY,
  apiKeyName: 'MCP-klient (OAuth)',
  client: 'claude',
  mode: 'live',
  unattendedCommitLimit: null,
}

/** What a 2026-07-28 client lists on every request: with MCP Apps, or without (Claude Code). */
const WITH_APPS = { 'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } } }
const WITHOUT_APPS = { 'io.modelcontextprotocol/clientCapabilities': { extensions: {} } }

type Row = Record<string, unknown>
let pending: Row[] = []
let role = 'owner'
/** The company's lock date ("låst t.o.m."). */
let lockedThrough: string | null = null

const proposal = (id: string, operation_type: string, risk_level: string): Row => ({
  id,
  company_id: COMPANY,
  operation_type,
  status: 'pending',
  risk_level,
  title: 'Förslag',
  params: {},
  preview_data: { amount: 125 },
  result_data: null,
  user_id: USER,
  actor_type: 'mcp_oauth',
  actor_id: KEY,
  created_at: '2026-12-30T10:00:00.000000+00:00',
})

/** pending_operations answering from rows: eq and in narrow, an update changes the rows it matches. */
const pendingTable: TableMockResolver = (chain) => {
  const matched = pending.filter((row) =>
    chain.every(({ method, args }) => {
      const [column, value] = args as [string, unknown]
      if (method === 'eq') return row[column] === value
      if (method === 'in') return (value as unknown[]).includes(row[column])
      return true
    }),
  )
  const update = chain.find(({ method }) => method === 'update')
  if (update) for (const row of matched) Object.assign(row, update.args[0] as Row)
  const one = chain.some(({ method }) => method === 'single' || method === 'maybeSingle')
  return one ? { data: matched[0] ?? null, error: null } : { data: matched, error: null, count: matched.length }
}

async function answered(method: string, params: Record<string, unknown>) {
  const response = await handleMcpRequest(
    new Request('http://localhost:3000/api/extensions/ext/mcp-server/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer gnubok_sk_test-token' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
  )
  return (await response.json()) as { result: Answer; error?: unknown }
}

interface Answer {
  isError?: boolean
  content: Array<{ text: string }>
  structuredContent?: { can_approve?: boolean; status?: string }
  tools?: Array<{ name: string; _meta?: unknown }>
  instructions?: string
  _meta?: Record<string, unknown>
}

const request = async (method: string, params: Record<string, unknown>) => (await answered(method, params)).result

const call = (name: string, args: Record<string, unknown>, meta: Record<string, unknown> | null = WITH_APPS) =>
  request('tools/call', { name, arguments: args, ...(meta ? { _meta: meta } : {}) })

/** Draws the card, as Claude does when the AI asks for it. */
async function card(meta: Record<string, unknown> | null = WITH_APPS) {
  const result = await call('gnubok_list_pending_operations', { render_ui: true }, meta)
  const handed = (result._meta?.[VIEW_APPROVAL_META_KEY] ?? {}) as { tokens?: Record<string, string>; links?: Record<string, string> }
  return { result, tokens: handed.tokens ?? {}, links: handed.links ?? {} }
}

const mint = (over: Partial<Parameters<typeof mintViewApprovalToken>[0]> = {}, now?: Date) =>
  mintViewApprovalToken({ apiKeyId: KEY, userId: USER, companyId: COMPANY, operationId: BOOKING, ...over }, now)

const errorOf = (result: Awaited<ReturnType<typeof call>>) =>
  (JSON.parse(result.content[0].text) as { error: { code: string; message_sv: string; message_en: string; remediation?: { description: string } } }).error

/** Nothing was approved, rejected or written. */
function expectUntouched() {
  expect(mocks.commit).not.toHaveBeenCalled()
  expect(mocks.append).not.toHaveBeenCalled()
  expect(pending.map((row) => row.status)).toEqual(pending.map(() => 'pending'))
}

/** Refused, and the person is sent to Accounted: nobody is told to approve with the AI's own tool. */
function expectSentToAccounted(result: Awaited<ReturnType<typeof call>>, sentence: string) {
  expect(result.isError).toBe(true)
  const error = errorOf(result)
  expect(error.code).toBe('VIEW_APPROVAL_UNAVAILABLE')
  expect(error.message_sv).toBe(`${sentence} Inget är ändrat: öppna förslaget i Accounted.`)
  expect(JSON.stringify(result)).not.toContain('gnubok_approve_pending_operation')
  expect(error.remediation?.description).toContain('/pending')
  expectUntouched()
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role-secret')
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://app.example.test')
  vi.mocked(validateApiKey).mockResolvedValue(clickKey as never)
  mocks.commit.mockResolvedValue({ status: 'committed', data: { journal_entry_id: 'je-1' } })
  mocks.append.mockResolvedValue('event-1')
  role = 'owner'
  lockedThrough = null
  pending = [
    proposal(BOOKING, 'categorize_transaction', 'low'),
    proposal(VOUCHER, 'create_voucher', 'high'),
    proposal(FILING, 'submit_vat_declaration', 'high'),
  ]
  mocks.serviceClient = createTableMockSupabase({
    company_members: () => ({ data: { company_id: COMPANY, role, companies: { name: 'Exempel AB', archived_at: null } }, error: null }),
    pending_operations: pendingTable,
    company_settings: () => ({ data: { bookkeeping_locked_through: lockedThrough }, error: null }),
    fiscal_periods: { data: [{ id: 'fp-2026', period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false, locked_at: null }], error: null },
  }).supabase
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("the person's click", () => {
  it('on Godkänn approves the proposal, recorded as their click in the client', async () => {
    const { result, tokens } = await card()
    expect(result.structuredContent?.can_approve).toBe(false)

    const answer = await call(APPROVE, { operation_id: BOOKING, view_token: tokens[BOOKING] })

    expect(answer.structuredContent).toMatchObject({ status: 'committed', operation_id: BOOKING })
    expect(mocks.commit).toHaveBeenCalledTimes(1)
    const [, userId, companyId, operation, options] = mocks.commit.mock.calls[0]
    expect([userId, companyId, (operation as Row).id]).toEqual([USER, COMPANY, BOOKING])
    // mcp_view is what the history reads as the person (lib/pending-operations/approver.ts).
    expect(options).toMatchObject({ commitMethod: 'api_key', approvalDoor: 'mcp_view' })
  })

  it('on Avvisa rejects it, recorded as their click in the client', async () => {
    const { tokens } = await card()

    const answer = await call(REJECT, { operation_id: BOOKING, view_token: tokens[BOOKING] })

    expect(answer.structuredContent).toEqual(expect.objectContaining({ status: 'rejected', operation_id: BOOKING }))
    expect(pending[0]).toMatchObject({ status: 'rejected', result_data: { rejected_by: USER, rejected_via: 'mcp_oauth', door: 'mcp_view' } })
    expect(mocks.append).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'PendingOperationRejected', payload: expect.objectContaining({ channel: 'mcp', door: 'mcp_view' }) }),
    )
    expect(mocks.commit).not.toHaveBeenCalled()
  })

  it('books a verifikat, and asks the commit to leave pending what Accounted would ask about', async () => {
    const { tokens } = await card()
    await call(APPROVE, { operation_id: VOUCHER, view_token: tokens[VOUCHER], confirmed: true })
    expect(mocks.commit.mock.calls[0][4]).toMatchObject({ approvalDoor: 'mcp_view', keepFixableRefusals: true, duplicateReview: {} })
  })

  it('has buttons on what is decided here, and a link to every proposal in Accounted', async () => {
    const { tokens, links } = await card()
    expect(Object.keys(tokens)).toEqual([BOOKING, VOUCHER])
    expect(Object.keys(links)).toEqual([BOOKING, VOUCHER, FILING])
    expect(links[FILING]).toBe(`https://app.example.test/oppna/${COMPANY}?next=${encodeURIComponent(`/pending/${FILING}`)}`)
  })
})

describe('what the AI can do by itself', () => {
  it.each([
    ['approve', 'gnubok_approve_pending_operation', { operation_id: BOOKING }],
    ['approve several', 'gnubok_approve_pending_operation', { operation_ids: [BOOKING, VOUCHER], confirmed: true }],
    ['reject', 'gnubok_reject_pending_operation', { operation_id: BOOKING }],
  ])('%s: refused for want of the scope, as before', async (_what, tool, args) => {
    const result = await call(tool, args)
    expect(result.isError).toBe(true)
    expect(errorOf(result).code).toBe('INSUFFICIENT_SCOPE')
    expectUntouched()
  })

  it("the card's doors are listed for the app alone, and no bridge carries them", async () => {
    const { tools } = await request('tools/list', { _meta: WITH_APPS })
    for (const [, door] of CLICKS) {
      expect(tools?.find((tool) => tool.name === door)?._meta).toEqual({ ui: { visibility: ['app'] } })
      for (const bridge of ['gnubok_call_tool', 'gnubok_stage_tool']) {
        const answer = await answered('tools/call', {
          name: bridge,
          arguments: { tool: door, arguments: { operation_id: BOOKING, view_token: mint() } },
          _meta: WITH_APPS,
        })
        expect(JSON.stringify(answer)).toContain('Unknown tool')
      }
      const found = await call('gnubok_search_tools', { query: `${door} view approve reject`, detail: 'name', limit: 50 })
      expect(JSON.stringify(found)).not.toContain(door)
    }
    expectUntouched()
  })

  it('no token is anywhere it reads, nor in what the call is logged with', async () => {
    const logged: unknown[] = []
    const off = eventBus.on('mcp.tool_called', (payload) => void logged.push(payload))
    const { result, tokens } = await card()
    await call(APPROVE, { operation_id: BOOKING, view_token: tokens[BOOKING] })
    off()

    expect(logged.length).toBeGreaterThan(1)
    for (const token of Object.values(tokens)) {
      expect(JSON.stringify([result.content, result.structuredContent, logged])).not.toContain(token)
    }
    // Without the card the list carries none at all.
    const plain = await call('gnubok_list_pending_operations', {})
    expect(plain._meta?.[VIEW_APPROVAL_META_KEY]).toBeUndefined()
  })

  it('is told that the user clicks, and that it cannot approve', async () => {
    const { instructions } = await request('initialize', { protocolVersion: '2025-06-18', _meta: WITH_APPS })
    expect(instructions).toContain('you cannot approve or reject agent proposals')
    expect(instructions).toContain('The user can, by clicking in the widget')
  })
})

describe.each(CLICKS)('a click on %s that fails a lock decides nothing', (_button, door) => {
  const click = (view_token: unknown, operation_id = BOOKING) => call(door, { operation_id, view_token, ...(door === APPROVE ? { confirmed: true } : {}) })

  it('an expired token: the card says that it was open too long', async () => {
    const token = mint({}, new Date(Date.now() - (VIEW_TOKEN_TTL_SECONDS + 60) * 1000))
    expectSentToAccounted(await click(token), 'Kortet har varit öppet för länge.')
  })

  it.each([
    ['a token the AI made up', () => 'va2.9999999999.' + 'A'.repeat(43)],
    ['a token for another proposal', () => mint({ operationId: VOUCHER })],
    ['a token for another connection', () => mint({ apiKeyId: 'key-2' })],
    ['a token for another person', () => mint({ userId: 'user-2' })],
    ['a token for another company', () => mint({ companyId: '22222222-2222-4222-8222-222222222222' })],
  ])('%s', async (_what, token) => {
    expectSentToAccounted(await click(token()), 'Svaret kunde inte tas emot härifrån.')
  })

  it.each([
    ['sent to an authority', FILING, () => {}],
    ['a kind this version does not know', BOOKING, () => { pending[0].operation_type = 'brand_new_operation' }],
    ['without a preview', BOOKING, () => { pending[0].preview_data = null }],
    ['a payroll proposal, which this key may not read', BOOKING, () => { pending[0].operation_type = 'set_run_salary' }],
  ])('a good token for a proposal that is %s', async (_what, operationId, change) => {
    change()
    expectSentToAccounted(await click(mint({ operationId }), operationId), 'Svaret kunde inte tas emot härifrån.')
  })

  it('a good token for a booking whose period was locked while the card was open', async () => {
    pending[0].preview_data = { date: '2026-11-30', amount: 125 }
    const { tokens } = await card()
    lockedThrough = '2026-11-30'
    expectSentToAccounted(await click(tokens[BOOKING]), 'Perioden är låst.')
    expect((await card()).tokens[BOOKING]).toBeUndefined()
  })

  it('a good token when the proposal cannot be read', async () => {
    mocks.serviceClient = createTableMockSupabase({
      company_members: { data: { company_id: COMPANY, role, companies: { name: 'Exempel AB', archived_at: null } }, error: null },
      // The routing finds the proposal; the door's own read of it fails.
      pending_operations: (chain) =>
        chain.some(({ method, args }) => method === 'select' && String(args[0]).includes('preview_data'))
          ? { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }
          : pendingTable(chain),
    }).supabase
    expectSentToAccounted(await click(mint()), 'Svaret kunde inte tas emot härifrån.')
  })

  it.each([
    ['a client that says it renders no views', WITHOUT_APPS],
    ['a client that says nothing of it', null],
  ])('%s: no buttons, and the door is shut as for any key without the scope', async (_what, meta) => {
    const drawn = await card(meta)
    expect(drawn.tokens).toEqual({})
    expect(Object.keys(drawn.links)).toEqual([BOOKING, VOUCHER, FILING])
    const { tools } = await request('tools/list', meta ? { _meta: meta } : {})
    expect(tools?.some((tool) => tool.name === door)).toBe(false)

    const result = await call(door, { operation_id: BOOKING, view_token: mint() }, meta)
    expect(errorOf(result).code).toBe('INSUFFICIENT_SCOPE')
    expectUntouched()
  })

  it.each([
    ['a viewer in the company', () => { role = 'viewer' }],
    ['a person who only invoices there', () => { role = 'invoicer' }],
    ['a connection that only reads there', () => vi.mocked(validateApiKey).mockResolvedValue({ ...clickKey, readOnlyCompanyIds: [COMPANY] } as never)],
  ])('%s: no buttons, and a good token changes nothing', async (_who, become) => {
    become()
    expect((await card()).tokens).toEqual({})
    const result = await click(mint())
    expect(result.isError).toBe(true)
    expect(errorOf(result).code).toBe('FORBIDDEN')
    expectUntouched()
  })

  it.each([
    ['another assistant', { client: 'chatgpt' }],
    ['a key made by hand', { client: undefined }],
    ['a key that stages nothing', { scopes: ['companies:read', 'pending_operations:read', 'transactions:read'] }],
  ])('%s: no buttons and no door', async (_what, over) => {
    vi.mocked(validateApiKey).mockResolvedValue({ ...clickKey, ...over } as never)
    expect((await card()).tokens).toEqual({})
    const result = await click(mint())
    expect(errorOf(result).code).toBe('INSUFFICIENT_SCOPE')
    expectUntouched()
  })
})
