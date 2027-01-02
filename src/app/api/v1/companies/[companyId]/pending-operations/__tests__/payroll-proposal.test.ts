/**
 * What a payroll proposal holds takes payroll:read at every v1 door that
 * answers a proposal (lib/pending-operations/readable-proposal.ts). A key
 * without it is told that the proposal is there, and which scope reads the
 * rest. So it is with a proposal about an employment agreement or a request to
 * sign a payment to an employee, and with who is paid by an approval of one.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

beforeAll(() => {
  if (process.env.NODE_ENV !== 'test') throw new Error('NODE_ENV=test required')
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

const approve = vi.hoisted(() => vi.fn())

vi.mock('@/lib/auth/api-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
  validateApiKey: vi.fn(),
  createServiceClientNoCookies: vi.fn(),
}))
vi.mock('@supabase/supabase-js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@supabase/supabase-js')>()),
  createClient: vi.fn().mockReturnValue({}),
}))
vi.mock('@/lib/entitlements/multi-user', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements/multi-user')>()),
  getMultiUserState: vi.fn().mockResolvedValue({ state: 'active' }),
  isMembershipDormant: () => false,
}))
vi.mock('@/lib/processing-history/append', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/processing-history/append')>()),
  appendProcessingHistory: vi.fn(async () => 'event-1'),
}))
vi.mock('@/lib/pending-operations/api-approval', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/pending-operations/api-approval')>()),
  approvePendingOperationAsApiKey: approve,
}))

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { PAYROLL_PROPOSAL_WITHHELD, PAYROLL_REFUSAL_WITHHELD } from '@/lib/pending-operations/readable-proposal'
import { stagedTitle } from '@/lib/pending-operations/staged-title'
import { createTableMockSupabase, type TableMockResolver } from '@/tests/helpers'
import { GET as LIST } from '../route'
import { GET as DETAIL } from '../[id]/route'
import { POST as APPROVE } from '../[id]/approve/route'
import { POST as REJECT } from '../[id]/reject/route'
import { POST as WITHDRAW } from '../[id]/withdraw/route'

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OP_ID = '11111111-1111-4111-8111-111111111111'

const title = stagedTitle('set_run_salary')`Sätt månadens lön: ${'Anna Andersson'} ${'41 250'} kr → ${'43 900'} kr`

/** Decided already: reject and withdraw answer it with their refusal. */
const PROPOSAL = {
  id: OP_ID,
  company_id: COMPANY_ID,
  user_id: 'user-1',
  operation_number: 128,
  operation_type: 'set_run_salary',
  title: title.text,
  title_i18n: title.message,
  params: {},
  preview_data: { employee_name: 'Anna Andersson', previous_monthly_salary: 41250, monthly_salary: 43900 },
  status: 'committed',
  risk_level: 'medium',
  actor_type: 'api_key',
  actor_id: 'key-1',
  actor_label: 'Lönekopplingen',
  agent_reason: 'Anna får högre lön',
  rejection_category: null,
  rejection_reason: 'Anna ska ha mer',
  result_data: { monthly_salary: 43900 },
  batch_id: null,
  created_at: '2026-12-29T09:00:00.000Z',
  resolved_at: '2026-12-29T09:05:00.000Z',
}
const HELD = /Anna|41 250|43 900|monthly_salary/

const REFUSAL = {
  status: 'failed',
  http_status: 409,
  code: 'NOT_A_REGISTERED_CODE',
  error: 'Anna Andersson har redan 43 900 kr',
  data: { monthly_salary: 43900, message_en: 'Anna Andersson already has 43 900 kr' },
  account_numbers: ['7210'],
  unattended_limit: { attempted: 43900, limit: 100 },
}

/**
 * The stored answers, as claim_idempotency_key decides: the first request
 * under a key runs, the same request again is replayed, another is refused.
 */
function storedAnswers(): TableMockResolver {
  const hashes = new Map<unknown, unknown>()
  return ([{ args }]) => {
    const { p_key: key, p_request_hash: hash } = args[0] as Record<string, unknown>
    const first = hashes.get(key)
    hashes.set(key, first ?? hash)
    return { data: first === undefined ? { outcome: 'claimed', claim_id: 'claim-1' } : { outcome: first === hash ? 'replay' : 'reuse', response_body: {} } }
  }
}
let claims = storedAnswers()

type Door = (request: Request) => Promise<Response>
const context = { params: Promise.resolve({ companyId: COMPANY_ID, id: OP_ID }) }
let proposal: typeof PROPOSAL = PROPOSAL
const approved = (outcome: Record<string, unknown>): Door => (request) => {
  approve.mockResolvedValue({ operation: proposal, ...outcome })
  return APPROVE(request, context)
}
const DOORS: Array<[name: string, method: 'GET' | 'POST', status: number, door: Door]> = [
  ['list', 'GET', 200, (request) => LIST(request, context)],
  ['get', 'GET', 200, (request) => DETAIL(request, context)],
  ['approve', 'POST', 200, approved({ kind: 'committed' })],
  ['approve, decided already', 'POST', 409, approved({ kind: 'not_pending' })],
  ['approve, only in the app', 'POST', 403, approved({ kind: 'web_only' })],
  ['approve, not confirmed', 'POST', 400, approved({ kind: 'confirmation_required' })],
  ['approve, refused', 'POST', 409, approved({ kind: 'failed', result: REFUSAL })],
  ['reject, decided already', 'POST', 409, (request) => REJECT(request, context)],
  ['withdraw, decided already', 'POST', 409, (request) => WITHDRAW(request, context)],
]
const SCOPES = ['pending_operations:read', 'pending_operations:approve']

async function ask(door: Door, method: string, scopes: string[], { apiKeyId = 'key-1', idempotencyKey = crypto.randomUUID() as string } = {}) {
  vi.mocked(validateApiKey).mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY_ID,
    apiKeyId,
    apiKeyName: 'Lönekopplingen',
    scopes,
    mode: 'live',
    allowedCompanyIds: null,
    readOnlyCompanyIds: null,
    unattendedCommitLimit: null,
  } as never)
  const mock = createTableMockSupabase({
    company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
    // One row for a read of one, else a list.
    pending_operations: (calls) => ({ data: calls.some((call) => call.method === 'maybeSingle' || call.method === 'single') ? proposal : [proposal] }),
    'rpc:claim_idempotency_key': claims,
  })
  vi.mocked(createServiceClientNoCookies).mockReturnValue(mock.supabase as never)
  const response = await door(
    new Request(`https://x.test/api/v1/companies/${COMPANY_ID}/pending-operations`, {
      method,
      headers: { Authorization: 'Bearer test-fixture-not-a-real-key', 'Idempotency-Key': idempotencyKey, 'Content-Type': 'application/json' },
    }),
  )
  const text = await response.text()
  const body = JSON.parse(text)
  const view = body.error ? body.error.details?.pending_operation : Array.isArray(body.data) ? body.data[0] : body.data
  return { status: response.status, text, view, details: body.error?.details, code: body.error?.code, replayed: response.headers.get('Idempotent-Replayed') }
}

describe('a payroll proposal over v1', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    proposal = PROPOSAL
    claims = storedAnswers()
  })

  it.each(DOORS)('%s: what it holds is answered only to a key with payroll:read', async (_name, method, status, door) => {
    const held = await ask(door, method, SCOPES)
    expect(held.status).toBe(status)
    expect(held.text).not.toMatch(HELD)
    expect(held.text).not.toContain('title_i18n')
    expect(held.view).toMatchObject({
      pending_operation_id: OP_ID,
      operation_number: 128,
      operation_type: 'set_run_salary',
      title: 'Sätt månadens lön: …',
      status: 'committed',
      task_state: 'completed',
      risk_level: 'medium',
      actor_label: 'Lönekopplingen',
      preview: { withheld: PAYROLL_PROPOSAL_WITHHELD },
      result: { withheld: PAYROLL_PROPOSAL_WITHHELD },
      agent_reason: null,
      rejection_reason: null,
      created_at: PROPOSAL.created_at,
      resolved_at: PROPOSAL.resolved_at,
    })

    const told = await ask(door, method, [...SCOPES, 'payroll:read'])
    expect(told.status).toBe(status)
    expect(told.view).toMatchObject({
      title: title.text,
      preview: PROPOSAL.preview_data,
      result: PROPOSAL.result_data,
      agent_reason: PROPOSAL.agent_reason,
      rejection_reason: PROPOSAL.rejection_reason,
    })
    expect(told.text).not.toContain('withheld')
    expect(told.text).not.toContain('title_i18n')
  })

  it('a refused approval says by its code, and not by its words, why it was refused', async () => {
    const door = approved({ kind: 'failed', result: REFUSAL })
    const held = await ask(door, 'POST', SCOPES)
    expect(held.details).toEqual({ commit_error_code: 'NOT_A_REGISTERED_CODE', reason: PAYROLL_REFUSAL_WITHHELD, pending_operation: held.view })

    const told = await ask(door, 'POST', [...SCOPES, 'payroll:read'])
    expect(told.details).toMatchObject({ reason: REFUSAL.error, data: REFUSAL.data, account_numbers: ['7210'], attempted: 43900, limit: 100 })
  })

  it('says that a refused one failed, also from before refusals had a category', async () => {
    proposal = { ...PROPOSAL, status: 'rejected', result_data: { error: 'Anna har redan 43 900 kr' } as never }
    for (const scopes of [SCOPES, [...SCOPES, 'payroll:read']]) {
      expect((await ask((request) => DETAIL(request, context), 'GET', scopes)).view).toMatchObject({ status: 'rejected', task_state: 'failed' })
    }
  })

  it.each(DOORS.filter(([, method]) => method === 'POST'))('%s: a stored answer is replayed to a rotated key with the same scopes, and to no other', async (_name, method, status, door) => {
    const scopes = [...SCOPES, 'payroll:read']
    const idempotencyKey = crypto.randomUUID()
    expect((await ask(door, method, scopes, { idempotencyKey })).status).toBe(status)
    expect((await ask(door, method, [...scopes].reverse(), { idempotencyKey, apiKeyId: 'key-2' })).replayed).toBe('true')
    expect(await ask(door, method, SCOPES, { idempotencyKey })).toMatchObject({ status: 409, code: 'IDEMPOTENCY_KEY_REUSE' })
  })

  it.each(DOORS)('%s: a proposal of another kind reads the same with and without payroll:read', async (_name, method, status, door) => {
    proposal = { ...PROPOSAL, operation_type: 'create_supplier' }
    const without = await ask(door, method, SCOPES)
    const withPayroll = await ask(door, method, [...SCOPES, 'payroll:read'])
    expect(without.status).toBe(status)
    expect(without.view).toEqual(withPayroll.view)
    expect(without.view).toMatchObject({ title: title.text, preview: PROPOSAL.preview_data, agent_reason: PROPOSAL.agent_reason })
  })

  const line = { payment_order_id: 'order-1', payee_name: 'Anna Andersson', payee_account: '8327-****7890', reason: 'first_salary', amount: 31250 }
  const paid = stagedTitle('k')`Godkänn betalning till obekräftat konto: ${'Anna Andersson'}`
  const PAYMENT = {
    ...PROPOSAL,
    operation_type: 'approve_payment_orders_new_payee',
    title: paid.text,
    title_i18n: paid.message,
    preview_data: { payment_orders: [line] } as never,
    result_data: { approved_payment_order_ids: ['order-1'] } as never,
  }
  const agreed = stagedTitle('k')`Registrera avtal: ${'Anställningsavtal Anna Andersson'}`
  const AGREEMENT = {
    ...PROPOSAL,
    operation_type: 'create_agreement',
    title: agreed.text,
    title_i18n: agreed.message,
    preview_data: { agreement_kind: 'employment', agreement: { amount: 43900 } } as never,
    result_data: { kind: 'employment', counterparty_name: 'Anna Andersson' } as never,
  }
  const signed = stagedTitle('k')`Skicka betallänk för signering: ${'1 betalning'}`
  const SIGNATURE = {
    ...PROPOSAL,
    operation_type: 'request_payment_signature',
    title: signed.text,
    title_i18n: signed.message,
    preview_data: { payees: ['Anna Andersson'], payment_orders: [{ payment_order_id: 'order-1', payee_source: 'employee' }] } as never,
    result_data: { signing_link_id: 'link-1', url: 'https://app.accounted.se/betala/the-token' } as never,
  }
  const WITHHELD = { withheld: PAYROLL_PROPOSAL_WITHHELD }

  it.each([
    [
      'an approval of a bank payment to an employee',
      PAYMENT,
      { title: 'Godkänn betalning till obekräftat konto: …', preview: { payment_orders: [{ ...line, payee_name: 'Anställd', payee_account: '****' }] }, result: PAYMENT.result_data },
    ],
    ['a proposal about an employment agreement', AGREEMENT, { title: 'Registrera avtal: …', preview: WITHHELD, result: WITHHELD }],
    ['a request to sign a payment to an employee', SIGNATURE, { title: 'Skicka betallänk för signering: …', preview: WITHHELD, result: WITHHELD }],
  ])('every door tells %s without who is paid, to a key without payroll:read', async (_name, row, told) => {
    proposal = row
    // A refused approval of payments keeps its words: the next test.
    for (const [door, method, status, open] of DOORS.filter(([name]) => name !== 'approve, refused' || row !== PAYMENT)) {
      const held = await ask(open, method, SCOPES)
      expect(held.status, door).toBe(status)
      expect(held.text, door).not.toMatch(/Anna|7890|43 ?900|the-token/)
      if (door === 'approve, refused') expect(held.details).toMatchObject({ reason: PAYROLL_REFUSAL_WITHHELD })
      expect(held.view, door).toMatchObject({ ...told, operation_type: row.operation_type, agent_reason: null, rejection_reason: null })
      expect((await ask(open, method, [...SCOPES, 'payroll:read'])).view, door).toMatchObject({
        title: row.title,
        preview: row.preview_data,
        result: row.result_data,
        agent_reason: row.agent_reason,
      })
    }
  })

  it('a refused approval of payments says to which accounts they go, without whose, to that key', async () => {
    proposal = PAYMENT
    const account = { payee_name: 'Anna Andersson', payee_account: '8327-****7890', payee_source: 'employee', payment_order_ids: ['order-1'] }
    const door = approved({ kind: 'failed', result: { ...REFUSAL, error: 'Betalningarna går till mer än ett konto', data: { accounts: [account] } } })
    const held = await ask(door, 'POST', SCOPES)
    expect(held.details).toMatchObject({ reason: 'Betalningarna går till mer än ett konto', data: { accounts: [{ ...account, payee_name: 'Anställd', payee_account: '****' }] } })
    expect(held.text).not.toMatch(/Anna|7890/)
    expect((await ask(door, 'POST', [...SCOPES, 'payroll:read'])).details).toMatchObject({ data: { accounts: [account] } })
  })
})
