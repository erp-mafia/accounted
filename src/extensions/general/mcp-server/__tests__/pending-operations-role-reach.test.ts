/**
 * Reading, listing and approving pending operations across companies leaves
 * out the companies where the person's role does not reach pending
 * operations (the invoicing-only role has no pending_operations scope,
 * lib/auth/invoicer-role.ts). The dispatcher's role gate checks only the
 * company a call runs for, so gnubok_list_pending_operations with
 * all_companies or batch_id and the batch approval read the companies of
 * listPendingOperationCompanies: a proposal in such a company is not read,
 * so its title, preview, id, type and risk are named nowhere. A viewer reads
 * pending operations, so a viewer's company stays in reach (its members are
 * refused for approval, as before).
 *
 * The double answers from rows and applies every filter a read sends, so a
 * read that names a company out of reach gets its proposals back, as the
 * service role would.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { eventBus } from '@/lib/events/bus'
import { createRowsMockSupabase } from '@/tests/helpers'

const mocks = vi.hoisted(() => ({
  commit: vi.fn(),
  serviceClient: null as unknown,
}))

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn() }))
vi.mock('@/lib/pending-operations/commit', () => ({
  commitPendingOperation: (...args: unknown[]) => mocks.commit(...args),
}))
vi.mock('@/lib/processing-history/append', () => ({ appendProcessingHistory: vi.fn() }))
vi.mock('@/lib/clients/fetch-client-overview', () => ({ getByraMembership: vi.fn().mockResolvedValue(null) }))
vi.mock('@/lib/entitlements/multi-user', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/entitlements/multi-user')>()
  return { ...actual, getMultiUserState: vi.fn().mockResolvedValue({ state: 'entitled', graceEndsAt: null }) }
})
vi.mock('@/lib/auth/api-keys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/api-keys')>()
  return {
    ...actual,
    validateApiKey: vi.fn(async () => ({
      userId: USER_ID,
      companyId: HOME,
      scopes: ['companies:read', 'pending_operations:read', 'pending_operations:approve'],
      apiKeyId: 'key-1',
      apiKeyName: 'Test Key',
      mode: 'live',
      unattendedCommitLimit: null,
      allowedCompanyIds: null,
    })),
    createServiceClientNoCookies: vi.fn(() => mocks.serviceClient),
  }
})

import { handleMcpRequest } from '../server'

const USER_ID = 'user-1'
const ENDPOINT = 'http://localhost:3000/api/extensions/ext/mcp-server/mcp'
const BATCH_ID = '8c1f0000-0000-4000-8000-000000000001'

/** The person owns it: the key's default company. */
const HOME = '11111111-1111-4111-8111-111111111111'
/** The person is a viewer: reads pending operations, approves none. */
const VIEWED = '22222222-2222-4222-8222-222222222222'
/** The person holds the invoicing-only role: no pending_operations scope. */
const INVOICING = '33333333-3333-4333-8333-333333333333'

const OP = {
  home: 'a0000000-0000-4000-8000-000000000001',
  viewed: 'a0000000-0000-4000-8000-000000000002',
  invoicing: 'a0000000-0000-4000-8000-000000000003',
}

const NAMES: Record<string, string> = { [HOME]: 'Hem AB', [VIEWED]: 'Granskat AB', [INVOICING]: 'Fakturabolaget AB' }

function membershipRows() {
  return [
    [HOME, 'owner'],
    [VIEWED, 'viewer'],
    [INVOICING, 'invoicer'],
  ].map(([companyId, role], index) => ({
    id: `m-${index}`,
    user_id: USER_ID,
    company_id: companyId,
    role,
    companies: { id: companyId, name: NAMES[companyId], archived_at: null, company_settings: { company_name: NAMES[companyId] } },
  }))
}

function proposal(id: string, companyId: string, at: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    company_id: companyId,
    batch_id: BATCH_ID,
    status: 'pending',
    operation_type: 'ignore_transaction',
    risk_level: 'low',
    title: `Förslag i ${NAMES[companyId]}`,
    preview_data: { summary: `Förhandsvisning i ${NAMES[companyId]}` },
    params: {},
    result_data: null,
    user_id: USER_ID,
    actor_type: 'api_key',
    actor_id: 'key-1',
    created_at: `2026-12-01T10:00:0${at}.000000+00:00`,
    ...overrides,
  }
}

/** The proposals of the invoicing company carry what that role must never see. */
function proposals() {
  return [
    proposal(OP.home, HOME, '1'),
    proposal(OP.viewed, VIEWED, '2'),
    proposal(OP.invoicing, INVOICING, '3', {
      operation_type: 'create_salary_run',
      risk_level: 'medium',
      title: 'Lönekörning december: Anna Andersson',
      preview_data: { employee: 'Anna Andersson', net_salary: 31337 },
    }),
  ]
}

/** Everything about the invoicing company's proposal that an answer must not carry. */
const INVOICING_TRACES = [INVOICING, OP.invoicing, 'Fakturabolaget AB', 'Anna Andersson', '31337', 'create_salary_run', 'Invoicing role']

function books() {
  const db = createRowsMockSupabase({
    company_members: membershipRows(),
    company_settings: Object.entries(NAMES).map(([company_id, company_name]) => ({ company_id, company_name })),
    pending_operations: proposals(),
  })
  mocks.serviceClient = db.supabase
  return db
}

async function callTool(name: string, args: Record<string, unknown>) {
  const response = await handleMcpRequest(
    new Request(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer gnubok_sk_test-token' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }),
  )
  const json = (await response.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } }
  const text = json.result.content[0].text
  return { isError: json.result.isError === true, text, answer: JSON.parse(text) as Record<string, unknown> }
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  mocks.commit.mockResolvedValue({ status: 'committed', data: {}, operation_status: 'committed' })
})

describe('gnubok_list_pending_operations across companies leaves out a company the role does not reach', () => {
  it('all_companies lists the owned and the viewed company, and nothing of the invoicing one', async () => {
    const { findCalls } = books()

    const { isError, text, answer } = await callTool('gnubok_list_pending_operations', { all_companies: true })

    expect(isError).toBe(false)
    const listed = (answer.operations as Array<{ id: string; company_name: string }>).map((row) => [row.id, row.company_name])
    expect(listed.sort()).toEqual([
      [OP.home, 'Hem AB'],
      [OP.viewed, 'Granskat AB'],
    ])
    for (const trace of INVOICING_TRACES) expect(text).not.toContain(trace)
    // The read itself named only the companies in reach.
    expect(findCalls('pending_operations', 'in')).toEqual([['company_id', [HOME, VIEWED]]])
  })

  it('a batch filter lists the batch the same way', async () => {
    const { findCalls } = books()

    const { text, answer } = await callTool('gnubok_list_pending_operations', { batch_id: BATCH_ID })

    expect((answer.operations as Array<{ id: string }>).map((row) => row.id).sort()).toEqual([OP.home, OP.viewed])
    for (const trace of INVOICING_TRACES) expect(text).not.toContain(trace)
    expect(findCalls('pending_operations', 'in')).toEqual([['company_id', [HOME, VIEWED]]])
  })
})

describe('gnubok_approve_pending_operation with batch_id leaves out a company the role does not reach', () => {
  it('commits in reach, refuses the viewed member by name, and neither reads nor names the invoicing member', async () => {
    const { findCalls } = books()

    const { isError, text, answer } = await callTool('gnubok_approve_pending_operation', { batch_id: BATCH_ID })

    expect(isError).toBe(false)
    expect(mocks.commit.mock.calls.map((call) => call[2])).toEqual([HOME])
    expect(answer).toMatchObject({ status: 'batch', committed: 1, skipped: 0, failed: 1 })
    expect(answer.results).toEqual([
      expect.objectContaining({ operation_id: OP.home, company_id: HOME, status: 'committed' }),
      expect.objectContaining({
        operation_id: OP.viewed,
        company_id: VIEWED,
        status: 'failed',
        error: getErrorEntry('FORBIDDEN')!.message_sv,
        error_code: 'FORBIDDEN',
        message_en: expect.stringMatching(/read-only \(viewer\)/),
      }),
    ])
    for (const trace of INVOICING_TRACES) expect(text).not.toContain(trace)
    expect(findCalls('pending_operations', 'in')).toEqual([['company_id', [HOME, VIEWED]]])
  })

  it('a batch whose only members are in the invoicing company answers as a batch that does not exist', async () => {
    const onlyInvoicing = () => {
      const db = createRowsMockSupabase({
        company_members: membershipRows(),
        company_settings: [],
        pending_operations: proposals().filter((row) => row.company_id === INVOICING),
      })
      mocks.serviceClient = db.supabase
    }
    onlyInvoicing()
    const outOfReach = await callTool('gnubok_approve_pending_operation', { batch_id: BATCH_ID })
    mocks.serviceClient = createRowsMockSupabase({
      company_members: membershipRows(),
      company_settings: [],
      pending_operations: [],
    }).supabase
    const unknown = await callTool('gnubok_approve_pending_operation', { batch_id: BATCH_ID })

    expect(outOfReach.isError).toBe(true)
    expect(outOfReach.answer).toEqual(unknown.answer)
    for (const trace of INVOICING_TRACES) expect(outOfReach.text).not.toContain(trace)
    expect(mocks.commit).not.toHaveBeenCalled()
  })
})
