/**
 * What a payroll proposal holds takes payroll:read over MCP
 * (lib/pending-operations/readable-proposal.ts), at every door that answers a
 * proposal. Asked through the dispatcher, which hands a tool the key's scopes
 * (KEY_SCOPE_TOOLS).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eventBus } from '@/lib/events/bus'
import { createRowsMockSupabase } from '@/tests/helpers'

const mocks = vi.hoisted(() => ({ commit: vi.fn(), scopes: [] as string[], serviceClient: null as unknown }))

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn() }))
vi.mock('@/lib/pending-operations/commit', () => ({ commitPendingOperation: mocks.commit }))
vi.mock('@/lib/processing-history/append', () => ({ appendProcessingHistory: vi.fn() }))
vi.mock('@/lib/clients/fetch-client-overview', () => ({ getByraMembership: vi.fn().mockResolvedValue(null) }))
vi.mock('@/lib/entitlements/multi-user', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements/multi-user')>()),
  getMultiUserState: vi.fn().mockResolvedValue({ state: 'entitled', graceEndsAt: null }),
}))
vi.mock('@/lib/auth/api-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
  validateApiKey: vi.fn(async () => ({
    userId: 'user-1',
    companyId: COMPANY,
    scopes: mocks.scopes,
    apiKeyId: 'key-1',
    apiKeyName: 'MCP-klient (OAuth)',
    client: 'claude',
    mode: 'live',
    unattendedCommitLimit: null,
    allowedCompanyIds: null,
  })),
  createServiceClientNoCookies: vi.fn(() => mocks.serviceClient),
}))

import { ALL_SCOPES } from '@/lib/auth/api-keys'
import { PAYROLL_PROPOSAL_WITHHELD, PAYROLL_REFUSAL_WITHHELD } from '@/lib/pending-operations/readable-proposal'
import { stagedTitle } from '@/lib/pending-operations/staged-title'
import { PAY_CHANGE_WITHHELD } from '@/lib/reports/logged-pay'
import { handleMcpRequest, tools } from '../server'
import { mintViewApprovalToken } from '../view-approval'

const COMPANY = '11111111-1111-4111-8111-111111111111'
const OP = 'a0000000-0000-4000-8000-000000000001'
const BATCH = '8c1f0000-0000-4000-8000-000000000001'

/** Every scope but the one: payroll:write, and the reads of the books, give nothing of it. */
const WITHOUT = ALL_SCOPES.filter((scope) => scope !== 'payroll:read')

const title = stagedTitle('set_run_salary')`Sätt månadens lön: ${'Anna Andersson'} ${'41 250'} kr → ${'43 900'} kr`
const HELD = /Anna|41 250|43 900|monthly_salary/

const PROPOSAL = {
  id: OP,
  company_id: COMPANY,
  user_id: 'user-1',
  operation_number: 128,
  operation_type: 'set_run_salary',
  title: title.text,
  title_i18n: title.message,
  params: { monthly_salary: 43900 },
  preview_data: { employee_name: 'Anna Andersson', monthly_salary: 43900 },
  status: 'pending',
  risk_level: 'medium',
  actor_type: 'api_key',
  actor_id: 'key-2',
  actor_label: 'Lönekopplingen',
  agent_reason: 'Anna får högre lön',
  rejection_category: null,
  rejection_reason: null,
  result_data: null as Record<string, unknown> | null,
  batch_id: BATCH,
  trace_id: null,
  created_at: '2026-12-29T09:00:00.000Z',
  resolved_at: null as string | null,
}

/** The verifikat an approved one booked, and the decision recorded for it. */
const ENTRY = 'e0000000-0000-4000-8000-000000000001'
const DECISION = {
  id: 'd0000000-0000-4000-8000-000000000001',
  company_id: COMPANY,
  kind: 'operation',
  final: { journal_entry_id: ENTRY },
  'final->>journal_entry_id': ENTRY,
  outcome: 'accepted',
  actor_type: 'user',
  resolved_by: 'user-1',
  created_at: PROPOSAL.created_at,
  pending_operation_id: OP,
  agent_reason: PROPOSAL.agent_reason,
}

/** The year of both, and the change of pay its history holds. */
const YEAR = { id: 'f0000000-0000-4000-8000-000000000001', company_id: COMPANY, name: '2026', period_start: '2026-01-01', period_end: '2026-12-31' }
const PAY_RAISED = {
  id: 'l0000000-0000-4000-8000-000000000001',
  user_id: 'user-1',
  action: 'UPDATE',
  table_name: 'employees',
  actor_type: 'user',
  old_state: { first_name: 'Anna', last_name: 'Andersson', monthly_salary: 41250 },
  new_state: { first_name: 'Anna', last_name: 'Andersson', monthly_salary: 43900 },
  created_at: '2026-12-29T08:00:00.000Z',
}

const COMMITTED = { status: 'committed', operation_status: 'committed', data: { monthly_salary: 43900 } }
const REFUSED = {
  status: 'failed',
  operation_status: 'pending',
  error: 'Anna Andersson har redan 43 900 kr',
  code: 'NOT_A_REGISTERED_CODE',
  data: { monthly_salary: 43900, message_en: 'Anna Andersson already has 43 900 kr', posted_ids: { monthly_salary: 'x' } },
}

type Answer = Record<string, unknown>

async function rpc(method: string, params: Record<string, unknown>, scopes: readonly string[], proposal: typeof PROPOSAL): Promise<Answer> {
  mocks.scopes = [...scopes]
  mocks.serviceClient = createRowsMockSupabase({
    company_members: [
      { id: 'm-1', user_id: 'user-1', company_id: COMPANY, role: 'owner', companies: { id: COMPANY, name: 'Testbolaget AB', archived_at: null, company_settings: { company_name: 'Testbolaget AB' } } },
    ],
    company_settings: [{ company_id: COMPANY, company_name: 'Testbolaget AB' }],
    pending_operations: [proposal],
    journal_entries: [{ id: ENTRY, company_id: COMPANY, voucher_series: 'A', voucher_number: 7, entry_date: '2026-12-29', description: 'Lön', status: 'posted', lines: [] }],
    suggestion_log: [DECISION],
    fiscal_periods: [YEAR],
    'rpc:acquire_sie_period_read': [{ token: 'lease' }],
    'rpc:behandlingshistorik_sources': [{ audit: [PAY_RAISED] }],
    'rpc:behandlingshistorik_decisions': [{ rows: [DECISION], operations: [proposal] }],
  }).supabase
  const response = await handleMcpRequest(
    new Request('http://localhost:3000/api/extensions/ext/mcp-server/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer gnubok_sk_test-token' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
  )
  const { result, error } = await response.json()
  expect(error).toBeUndefined()
  expect(result.isError).toBeUndefined()
  return method === 'resources/read' ? JSON.parse(result.contents[0].text) : result
}

const call = (name: string, args: Answer, scopes: readonly string[], proposal = PROPOSAL) =>
  rpc('tools/call', { name, arguments: args }, scopes, proposal)

const answerOf = (result: Answer) => result.structuredContent as Answer & { operations: Answer[]; results: Answer[] }

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role-secret')
  mocks.commit.mockResolvedValue(COMMITTED)
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('a payroll proposal over MCP', () => {
  it.each([{}, { all_companies: true }, { batch_id: BATCH }])('the list %j: what it holds is answered only to a key with payroll:read', async (args) => {
    const held = await call('gnubok_list_pending_operations', args, WITHOUT)
    expect(JSON.stringify(held)).not.toMatch(HELD)
    expect(answerOf(held).operations).toEqual([
      expect.objectContaining({
        id: OP,
        operation_number: 128,
        operation_type: 'set_run_salary',
        title: 'Sätt månadens lön: …',
        status: 'pending',
        task_state: 'working',
        risk_level: 'medium',
        proposed_by: 'Lönekopplingen',
        preview_data: { withheld: PAYROLL_PROPOSAL_WITHHELD },
        result_data: null,
        agent_reason: null,
        created_at: PROPOSAL.created_at,
      }),
    ])

    const told = await call('gnubok_list_pending_operations', args, ALL_SCOPES)
    expect(answerOf(told).operations).toEqual([
      expect.objectContaining({ title: title.text, preview_data: PROPOSAL.preview_data, agent_reason: PROPOSAL.agent_reason }),
    ])
    expect(JSON.stringify(told)).not.toMatch(/withheld|title_i18n/)
  })

  it('the list says that a refused one failed, also from before refusals had a category', async () => {
    const refused = { ...PROPOSAL, status: 'rejected', resolved_at: PROPOSAL.created_at, result_data: { error: 'Anna har redan 43 900 kr' } }
    for (const scopes of [WITHOUT, ALL_SCOPES]) {
      const [row] = answerOf(await call('gnubok_list_pending_operations', { status: 'rejected' }, scopes, refused)).operations
      expect(row).toMatchObject({ status: 'rejected', task_state: 'failed' })
    }
  })

  // Only the view is handed a token, by the list it renders.
  const viewToken = () => mintViewApprovalToken({ apiKeyId: 'key-1', operationId: OP })
  const settled = { ...PROPOSAL, status: 'committed', result_data: { monthly_salary: 43900 } }
  const APPROVALS: Array<[name: string, tool: string, args: () => Answer, proposal: typeof PROPOSAL]> = [
    ['one', 'gnubok_approve_pending_operation', () => ({ operation_id: OP }), PROPOSAL],
    ['one that has settled already', 'gnubok_approve_pending_operation', () => ({ operation_id: OP }), settled],
    ['several', 'gnubok_approve_pending_operation', () => ({ operation_ids: [OP] }), PROPOSAL],
    ['a batch', 'gnubok_approve_pending_operation', () => ({ batch_id: BATCH }), PROPOSAL],
    ['one in the view', 'gnubok_approve_from_view', () => ({ operation_id: OP, view_token: viewToken() }), PROPOSAL],
  ]

  it.each(APPROVALS)('approving %s: what it wrote is answered only to a key with payroll:read', async (_name, tool, args, proposal) => {
    const held = await call(tool, args(), WITHOUT, proposal)
    expect(JSON.stringify(held)).not.toMatch(HELD)
    const [settledRow] = answerOf(held).results ?? [answerOf(held)]
    expect(settledRow).toMatchObject({ status: 'committed', operation_id: OP, operation_status: 'committed' })
  })

  it.each(APPROVALS.filter(([, , , proposal]) => proposal.status === 'pending'))(
    'approving %s: why it was refused is answered only to a key with payroll:read',
    async (_name, tool, args, proposal) => {
      mocks.commit.mockResolvedValue(REFUSED)
      const held = await call(tool, args(), WITHOUT, proposal)
      expect(JSON.stringify(held)).not.toMatch(HELD)
      const [refusedRow] = answerOf(held).results ?? [answerOf(held)]
      expect(refusedRow).toMatchObject({
        status: 'failed',
        operation_id: OP,
        operation_status: 'pending',
        error_code: 'NOT_A_REGISTERED_CODE',
        error: PAYROLL_REFUSAL_WITHHELD,
      })

      const told = await call(tool, args(), ALL_SCOPES, proposal)
      const [toldRow] = answerOf(told).results ?? [answerOf(told)]
      expect(toldRow.error).toBe(REFUSED.error)
    },
  )

  it('approving a request that somebody signs a payment to an employee hands the link only to a key with payroll:read: its page says who is paid', async () => {
    const data = { signing_link_id: 'link-1', url: 'https://app.accounted.se/betala/the-token', order_count: 1 }
    mocks.commit.mockResolvedValue({ ...COMMITTED, data })
    const request = (payee_source: string, overrides: Answer = {}) =>
      ({ ...PROPOSAL, operation_type: 'request_payment_signature', preview_data: { payees: ['Anna Andersson'], payment_orders: [{ payment_order_id: 'o1', payee_source }] }, ...overrides }) as never
    const approve = async (proposal: never, scopes: readonly string[]) => answerOf(await call('gnubok_approve_pending_operation', { operation_id: OP }, scopes, proposal))
    // Approved now, and asked again once it has settled.
    for (const settledAs of [{}, { status: 'committed', result_data: data }]) {
      expect(await approve(request('employee', settledAs), WITHOUT)).toMatchObject({ status: 'committed', operation_id: OP, data: { withheld: PAYROLL_PROPOSAL_WITHHELD } })
      expect(await approve(request('employee', settledAs), ALL_SCOPES)).toMatchObject({ status: 'committed', data })
      expect(await approve(request('supplier', settledAs), WITHOUT)).toMatchObject({ status: 'committed', data })
    }
  })

  it.each([{ operation_id: OP }, { operation_ids: [OP] }, { batch_id: BATCH }])('a refused approval about an agreement says why, of an employment agreement only to that key: %j', async (args) => {
    const told = async (agreement_kind: string, scopes: readonly string[]) => {
      const answer = answerOf(await call('gnubok_approve_pending_operation', args, scopes, { ...PROPOSAL, operation_type: 'update_agreement', preview_data: { agreement_kind } } as never))
      return (answer.results?.[0] ?? answer).error
    }
    mocks.commit.mockResolvedValue(REFUSED)
    expect(await told('employment', WITHOUT)).toBe(PAYROLL_REFUSAL_WITHHELD)
    expect(await told('employment', ALL_SCOPES)).toBe(REFUSED.error)
    expect(await told('rental', WITHOUT)).toBe(REFUSED.error)
    if ('operation_id' in args) return
    // One of several that broke instead of answering.
    mocks.commit.mockRejectedValue(new Error('unusable'))
    const broke = await told('employment', ALL_SCOPES)
    expect(broke).toEqual(expect.stringMatching(/[a-z]/))
    expect(broke).not.toBe(PAYROLL_REFUSAL_WITHHELD)
    expect(await told('rental', WITHOUT)).toBe(broke)
    expect(await told('employment', WITHOUT)).toBe(PAYROLL_REFUSAL_WITHHELD)
  })

  it("the verifikat it booked gives the agent's reason only to a key with payroll:read", async () => {
    const decision = async (scopes: readonly string[]) => {
      const record = answerOf(await call('gnubok_get_record', { record_ref: `journal_entry:${ENTRY}` }, scopes, settled))
      return (record.journal_entry as { decision: Answer }).decision
    }
    const { agent_reason: reason, ...rest } = await decision(ALL_SCOPES)
    expect(reason).toBe(PROPOSAL.agent_reason)
    expect(rest).toMatchObject({ outcome: 'accepted', proposed_by: { pending_operation_id: OP } })
    expect(await decision(WITHOUT)).toEqual(rest)
  })

  it('the processing history gives the reason, and says whose pay changed, only to a key with payroll:read', async () => {
    const history = async (scopes: readonly string[]) =>
      (answerOf(await call('gnubok_get_behandlingshistorik', { period_id: YEAR.id }, scopes, settled)).events as Answer[]).map(({ event, object, details }) => ({ event, object, details }))
    const told = await history(ALL_SCOPES)
    expect(told).toEqual([
      expect.objectContaining({ event: 'Lönegrunder ändrade', object: 'Anna Andersson', details: ['Månadslön: 41250 → 43900'] }),
      expect.objectContaining({ details: expect.arrayContaining([expect.stringContaining(PROPOSAL.agent_reason)]) }),
    ])
    const held = await history(WITHOUT)
    expect(JSON.stringify(held)).not.toMatch(/Anna|41250|43900/)
    expect(held.map(({ event }) => event)).toEqual(told.map(({ event }) => event))
    expect(held[0]).toEqual({ event: 'Lönegrunder ändrade', object: null, details: [PAY_CHANGE_WITHHELD] })
  })

  it('Accounted://attention names it by the fixed words of its title', async () => {
    const samples = async (scopes: readonly string[]) => {
      const answer = await rpc('resources/read', { uri: 'Accounted://attention' }, scopes, PROPOSAL)
      const categories = answer.categories as Array<{ key: string; samples: Answer[] }>
      return categories.find((category) => category.key === 'pending_operations')?.samples
    }
    const held = await samples(WITHOUT)
    expect(held).toEqual([expect.objectContaining({ id: OP, operation_type: 'set_run_salary', title: 'Sätt månadens lön: …' })])
    expect(JSON.stringify(held)).not.toMatch(HELD)
    expect(await samples(ALL_SCOPES)).toEqual([expect.objectContaining({ title: title.text })])
  })

  it('the app’s own chat runs as the person, and is told all of it', async () => {
    const supabase = createRowsMockSupabase({ pending_operations: [PROPOSAL] }).supabase as never
    const run = (name: string, args: Answer) =>
      tools.find((tool) => tool.name === name)!.execute(args, COMPANY, 'user-1', supabase, { type: 'user' }) as Promise<ReturnType<typeof answerOf>>
    const [listed] = (await run('gnubok_list_pending_operations', {})).operations
    expect(listed).toMatchObject({ title: title.text, preview_data: PROPOSAL.preview_data, agent_reason: PROPOSAL.agent_reason })
    expect(await run('gnubok_approve_pending_operation', { operation_id: OP })).toMatchObject({ status: 'committed', data: COMMITTED.data })
  })
})
