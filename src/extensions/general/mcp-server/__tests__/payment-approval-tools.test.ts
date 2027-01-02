/**
 * A person's approval of draft bank payments to an account nobody confirmed,
 * over MCP (lib/operations/payment-orders.ts, payment-orders.request-approval):
 * an agent stages it, only a person approves it, in Accounted or with their
 * own BankID through the proposal's link, and the agent's own approval tool
 * points it there.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements/has-capability')>()),
  hasCapability: vi.fn().mockResolvedValue(true),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
  createServiceClient: vi.fn(),
}))
vi.mock('@/lib/email/brand-sender', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/email/brand-sender')>()),
  getBaseUrlForCompany: vi.fn(async () => 'https://app.example.se'),
}))

import { tools, isStagingTool } from '../server'
import { TOOL_SCOPE_MAP } from '@/lib/auth/scope-catalog'
import { getRiskLevel, requiresWebApproval } from '@/lib/pending-operations/risk-tiers'

const COMPANY_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const ORDER_ID = '33333333-3333-4333-8333-333333333333'
const INVOICE_ID = '44444444-4444-4444-8444-444444444444'
const ACCOUNT_ID = '55555555-5555-4555-8555-555555555555'

function order(overrides: Record<string, unknown> = {}) {
  return {
    id: ORDER_ID,
    status: 'draft',
    supplier_invoice_id: INVOICE_ID,
    amount: '4200.00',
    currency: 'SEK',
    requested_execution_date: '2099-01-12',
    cash_account_id: ACCOUNT_ID,
    debtor_snapshot: { name: 'Företagskonto', bank_name: 'SEB', iban: 'SE4550000000058398257466', bic: 'ESSESESS', bban: null, currency: 'SEK' },
    payee_type: 'bankgiro',
    payee_bankgiro: '9020-0007',
    payee_plusgiro: null,
    payee_clearing: null,
    payee_account: null,
    payee_iban: null,
    payee_name: 'Leverantören AB',
    payee_source: 'invoice',
    payee_check: 'new',
    supplier_invoice: { supplier_invoice_number: 'F-1' },
    ...overrides,
  }
}

/** Answers each table with what it is given and records writes (tests/helpers.ts createTableMockSupabase). */
function recordingClient(tables: Record<string, unknown>) {
  const db = createTableMockSupabase(Object.fromEntries(Object.entries(tables).map(([table, data]) => [table, { data }])) as never)
  return {
    client: db.supabase as never,
    mutations: () => db.calls.filter((c) => ['insert', 'update', 'upsert', 'delete'].includes(c.method)).map((c) => ({ table: c.table, op: c.method })),
  }
}

/** The staged proposal, as the pending_operations insert answers it. */
const STAGED_ID = '77777777-7777-4777-8777-777777777777'
const STAGED = { id: STAGED_ID, status: 'pending', operation_type: 'approve_payment_orders_new_payee', created_at: '2026-12-08T09:00:00Z' }

beforeEach(() => {
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role-secret')
})

const tool = (name: string) => {
  const found = tools.find((t) => t.name === name)
  if (!found) throw new Error(`tool ${name} not registered`)
  return found
}

describe('gnubok_request_payment_approval', () => {
  it('is a search-only staging tool under suppliers:write, at high risk, that only a person approves', () => {
    const request = tool('gnubok_request_payment_approval')
    expect(request.catalogVisibility).toBe('search')
    expect(isStagingTool(request)).toBe(true)
    expect(TOOL_SCOPE_MAP.gnubok_request_payment_approval).toBe('suppliers:write')
    expect(getRiskLevel('approve_payment_orders_new_payee')).toBe('high')
    expect(requiresWebApproval('approve_payment_orders_new_payee')).toBe(true)
    // Nothing the agent sends confirms an account: the person's approval does.
    const properties = (request.inputSchema as { properties: Record<string, unknown> }).properties
    expect(Object.keys(properties).filter((key) => /confirm/.test(key))).toEqual([])
  })

  it('stages the approval after a preview that writes nothing but the proposal, and answers the BankID link the person approves it through', async () => {
    const { client, mutations } = recordingClient({ payment_orders: [order()], pending_operations: STAGED })
    const result = (await tool('gnubok_request_payment_approval').execute({ payment_order_ids: [ORDER_ID] }, COMPANY_ID, USER_ID, client, {
      type: 'mcp_oauth',
      id: 'client-1',
    })) as { staged: boolean; risk_level: string; bankid_approval?: { url: string }; approve?: unknown; message: string; preview: Record<string, unknown> }
    expect(result.staged).toBe(true)
    expect(result.risk_level).toBe('high')
    expect(mutations().map((m) => m.table)).toEqual(['pending_operations'])
    expect(result.preview).toMatchObject({
      order_count: 1,
      payment_orders: [{ payment_order_id: ORDER_ID, payee_name: 'Leverantören AB', payee_account: 'BG 9020-0007', reason: 'new_account', amount: 4200 }],
    })
    expect(result.bankid_approval?.url).toMatch(/^https:\/\/app\.example\.se\/godkann\/77777777-7777-4777-8777-777777777777\.[0-9a-z]+\.[A-Za-z0-9_-]{43}$/)
    expect(result.approve).toBeUndefined()
    expect(result.message).toContain('Only a person approves this, never an agent')
    expect(result.message).toContain('bankid_approval.url')
  })

  it('answers the link to a payment to an employee only to a key with payroll:read, also when the call is repeated: its page says who is paid', async () => {
    const salary = order({
      purpose: 'salary', supplier_invoice_id: null, supplier_invoice: null, payee_type: 'bank_account', payee_bankgiro: null, payee_clearing: '8327', payee_account: '1234567890',
      payee_name: 'Anna Andersson', payee_source: 'employee', payee_check: 'unchecked',
    })
    const stageTwice = async (row: Record<string, unknown>, keyScopes: string[]) => {
      const proposals: Record<string, unknown>[] = []
      const client = createRowsMockSupabase({ payment_orders: [{ ...row, company_id: COMPANY_ID }], pending_operations: proposals, idempotency_keys: [] }, [], {
        answerWrite: (write) => (write.table === 'pending_operations' ? { data: proposals[proposals.push({ ...STAGED, ...(write.row as object) }) - 1] } : undefined),
      }).supabase as never
      const stage = async () =>
        (await tool('gnubok_request_payment_approval').execute(
          { payment_order_ids: [ORDER_ID], idempotency_key: 'a7a2c1de-3c0b-4a51-9a53-0f6f1f3c9b11', __keyScopes: keyScopes }, COMPANY_ID, USER_ID, client, { type: 'mcp_oauth', id: 'client-1' },
        )) as { staged: boolean; idempotency_replay?: boolean; message: string; bankid_approval?: { url: string } }
      return [await stage(), await stage()] as const
    }
    const held = await stageTwice(salary, ['suppliers:write', 'payroll:write'])
    expect(held.map((answer) => answer.idempotency_replay ?? false)).toEqual([false, true])
    for (const answer of held) {
      expect(answer.staged).toBe(true)
      expect(answer.bankid_approval).toBeUndefined()
      // It still says who approves it, and where.
      expect(answer.message).toContain('Only a person approves this, never an agent')
      expect(answer.message).not.toContain('bankid_approval.url')
    }
    for (const answer of await stageTwice(salary, ['suppliers:write', 'payroll:read'])) expect(answer.bankid_approval?.url).toMatch(/\/godkann\//)
    for (const answer of await stageTwice(order(), ['suppliers:write'])) expect(answer.bankid_approval?.url).toMatch(/\/godkann\//)
  })

  it('refuses at staging a payment an agent may approve itself, and stages nothing', async () => {
    const { client, mutations } = recordingClient({ payment_orders: [order({ payee_check: 'known' })], pending_operations: STAGED })
    await expect(tool('gnubok_request_payment_approval').execute({ payment_order_ids: [ORDER_ID] }, COMPANY_ID, USER_ID, client)).rejects.toMatchObject({
      code: 'PAYMENT_ORDERS_NO_PERSON_NEEDED',
    })
    expect(mutations()).toEqual([])
  })

  it('lists a pending approval with a BankID link for a key that may stage it, and without one for any other key', async () => {
    const { client, mutations } = recordingClient({
      pending_operations: [
        { id: 'op-payments', company_id: COMPANY_ID, operation_type: 'approve_payment_orders_new_payee', status: 'pending', risk_level: 'high', title: 'Godkänn betalning till obekräftat konto: Leverantören AB', preview_data: {}, actor_type: 'mcp_oauth', created_at: '2026-12-08T09:00:00Z' },
        { id: 'op-attest', company_id: COMPANY_ID, operation_type: 'approve_payment_orders', status: 'pending', risk_level: 'high', title: 'Godkänn betalningar', preview_data: {}, actor_type: 'mcp_oauth', created_at: '2026-12-08T09:00:00Z' },
      ],
    })
    const list = async (args: Record<string, unknown>) =>
      new Map(((await tool('gnubok_list_pending_operations').execute(args, COMPANY_ID, USER_ID, client)) as { operations: Array<Record<string, unknown>> }).operations.map((op) => [op.id, op]))
    const byId = await list({ __keyScopes: ['pending_operations:read', 'suppliers:write'] })
    expect((byId.get('op-payments')!.bankid_approval as { url: string }).url).toMatch(/\/godkann\//)
    // An approval an agent may make itself carries no link.
    expect(byId.get('op-attest')!.bankid_approval).toBeUndefined()
    expect(mutations()).toEqual([])
    expect((await list({ __keyScopes: ['pending_operations:read', 'suppliers:read'] })).get('op-payments')!.bankid_approval).toBeUndefined()
    expect((await list({})).get('op-payments')!.bankid_approval).toBeUndefined()
  })

  it('cannot be approved over MCP: a person approves it in Accounted or with BankID', async () => {
    const { client, mutations } = recordingClient({
      pending_operations: { id: 'pending-1', company_id: COMPANY_ID, status: 'pending', operation_type: 'approve_payment_orders_new_payee', risk_level: 'high', params: { payment_order_ids: [ORDER_ID] } },
    })
    await expect(
      tool('gnubok_approve_pending_operation').execute({ operation_id: '66666666-6666-4666-8666-666666666666', confirmed: true }, COMPANY_ID, USER_ID, client, {
        type: 'api_key',
        id: 'key-1',
      }),
    ).rejects.toMatchObject({ code: 'COLLECTION_ATTESTATION_WEB_ONLY' })
    expect(mutations()).toEqual([])
  })
})

describe('gnubok_approve_payment_orders: a payment to an account nobody confirmed', () => {
  it('is refused with the tool and the ids of the proposal only a person approves', async () => {
    const { client, mutations } = recordingClient({ payment_orders: [order()] })
    const refusal = await tool('gnubok_approve_payment_orders')
      .execute({ payment_order_ids: [ORDER_ID] }, COMPANY_ID, USER_ID, client)
      .then(() => null, (err: unknown) => err as Record<string, unknown>)
    expect(refusal).toMatchObject({ code: 'PAYMENT_ORDERS_PAYEE_CONFIRMATION_REQUIRED' })
    expect(JSON.stringify(refusal)).toContain('gnubok_request_payment_approval')
    expect(mutations()).toEqual([])
  })
})
