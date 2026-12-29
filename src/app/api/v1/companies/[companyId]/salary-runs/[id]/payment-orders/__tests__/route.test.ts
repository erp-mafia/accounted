/**
 * POST /api/v1/companies/:companyId/salary-runs/:id/payment-orders
 * (lib/operations/salary-run-bank-payment.ts). The preparation is the run
 * page's service, tested there and mocked here. Here: who may ask, the dry
 * run, the drafts, and that a run whose pay may already have left another way
 * is refused with staging as the next step, and staged for a person.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

beforeAll(() => {
  if (process.env.NODE_ENV !== 'test') throw new Error('NODE_ENV=test required')
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return { ...actual, validateApiKey: vi.fn(), createServiceClientNoCookies: vi.fn() }
})
vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return { ...actual, createClient: vi.fn().mockReturnValue({}) }
})
vi.mock('@/lib/entitlements/multi-user', async () => {
  const actual = await vi.importActual<typeof import('@/lib/entitlements/multi-user')>('@/lib/entitlements/multi-user')
  return { ...actual, getMultiUserState: vi.fn().mockResolvedValue({ state: 'active' }), isMembershipDormant: () => false }
})
vi.mock('@/lib/salary/payment/pay-via-bank', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/salary/payment/pay-via-bank')>()),
  prepareSalaryBankPayment: vi.fn(),
}))

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { prepareSalaryBankPayment } from '@/lib/salary/payment/pay-via-bank'
import { createTableMockSupabase, type TableMockResolver } from '@/tests/helpers'
import { POST } from '../route'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>
const prepare = vi.mocked(prepareSalaryBankPayment)

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const RUN_ID = '11111111-1111-4111-8111-111111111111'
const ACCOUNT_ID = '22222222-2222-4222-8222-222222222222'
const ORDER_ID = '33333333-3333-4333-8333-333333333333'
const STAGED_ID = '44444444-4444-4444-8444-444444444444'
const BODY = { cash_account_id: ACCOUNT_ID }

/** A key with these scopes, held by the owner. */
function key(scopes: string[]) {
  mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, apiKeyId: 'ak_1', apiKeyName: 'CI key', scopes, mode: 'live' })
}

function client(tables: Record<string, TableMockResolver> = {}) {
  const mock = createTableMockSupabase({ company_members: { data: { company_id: COMPANY_ID, role: 'owner' } }, ...tables })
  mockServiceClient.mockReturnValue(mock.supabase)
  return mock
}

function post(body: unknown, opts: { query?: string; runId?: string; idempotencyKey?: string | null } = {}) {
  const runId = opts.runId ?? RUN_ID
  const idempotencyKey = opts.idempotencyKey === undefined ? crypto.randomUUID() : opts.idempotencyKey
  return POST(
    new Request(`https://x.test/api/v1/companies/${COMPANY_ID}/salary-runs/${runId}/payment-orders${opts.query ?? ''}`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-fixture-not-a-real-key',
        'Content-Type': 'application/json',
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ companyId: COMPANY_ID, id: runId }) },
  )
}

const PREVIEW = { salary_run_id: RUN_ID, period: '2026-11', total: 21500.5, confirmation_required: null }
const ORDER = {
  id: ORDER_ID,
  company_id: COMPANY_ID,
  supplier_invoice_id: null,
  batch_id: null,
  status: 'draft',
  amount: 21500.5,
  currency: 'SEK',
  requested_execution_date: '2026-11-24',
  cash_account_id: ACCOUNT_ID,
  payee_type: 'bank_account',
  payee_source: 'employee',
  payee_check: 'unchecked',
  payee_name: 'Anna Andersson',
  payee_clearing: '8327',
  payee_account: '9876543210',
  reference_type: 'message',
  reference: 'Lön 2026-11',
  end_to_end_id: 'e2e-1',
  created_at: '2026-11-20T10:00:00Z',
  updated_at: '2026-11-20T10:00:00Z',
}

beforeEach(() => {
  vi.clearAllMocks()
  client()
  key(['payroll:write'])
})

describe('POST /salary-runs/:id/payment-orders', () => {
  it('401 when the API key is rejected, 403 without payroll:write', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    expect((await post(BODY)).status).toBe(401)
    key(['payroll:read', 'suppliers:write'])
    expect((await post(BODY)).status).toBe(403)
    expect(prepare).not.toHaveBeenCalled()
  })

  it('400 without an Idempotency-Key, an account or a run id that is a uuid', async () => {
    for (const res of [await post(BODY, { idempotencyKey: null }), await post({}), await post(BODY, { runId: 'november' })]) {
      expect(res.status).toBe(400)
      expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
    }
    expect(prepare).not.toHaveBeenCalled()
  })

  it('404 for a run the company does not have', async () => {
    prepare.mockResolvedValue({ ok: false, code: 'SALARY_RUN_NOT_FOUND' })
    const res = await post(BODY)
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('SALARY_RUN_NOT_FOUND')
  })

  it('a dry run answers the payments and creates nothing', async () => {
    prepare.mockResolvedValue({ ok: true, dryRun: true, preview: PREVIEW })
    const res = await post(BODY, { query: '?dry_run=true' })
    expect(res.status).toBe(200)
    expect((await res.json()).data).toMatchObject({ dry_run: true, preview: PREVIEW })
    expect(prepare.mock.calls.map(([, input]) => input.dryRun)).toEqual([true])
  })

  it('answers the drafts with the account masked, and takes no confirmation from the body', async () => {
    prepare.mockResolvedValue({ ok: true, data: { orders: [ORDER as never], replaced_draft_ids: [], warnings: [], total: 21500.5 } })
    const res = await post({ ...BODY, execution_date: '2026-11-24', confirmed_unpaid: true })
    expect(res.status).toBe(201)
    const { data } = await res.json()
    expect(data).toMatchObject({
      salary_run_id: RUN_ID,
      total: 21500.5,
      payment_orders: [{ payment_order_id: ORDER_ID, status: 'draft', payee: { name: 'Anna Andersson', label: '8327-****3210', check: 'unchecked' } }],
    })
    expect(JSON.stringify(data)).not.toContain('9876543210')
    expect(prepare).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: COMPANY_ID }),
      expect.objectContaining({
        salaryRunId: RUN_ID,
        cashAccountId: ACCOUNT_ID,
        executionDate: '2026-11-24',
        confirmedUnpaid: false,
        dryRun: false,
      }),
    )
  })

  it('409 for a run that may be paid already, with staging as the next step', async () => {
    prepare.mockResolvedValue({
      ok: false,
      code: 'SALARY_RUN_BANK_PAYMENT_CONFIRMATION_REQUIRED',
      details: { status: 'booked', payment_file_generated_at: null },
    })
    const res = await post(BODY)
    expect(res.status).toBe(409)
    expect((await res.json()).error).toMatchObject({
      code: 'SALARY_RUN_BANK_PAYMENT_CONFIRMATION_REQUIRED',
      details: { status: 'booked' },
      recovery_hint: expect.stringContaining('?stage=true'),
    })
  })

  it('409 when the bank does not find a payment of the same amount to one of the employees', async () => {
    prepare.mockRejectedValue({ code: '23514', message: 'the bank does not find a payment of the same amount to the same payee', details: null, hint: 'same_payment_not_found_at_bank' })
    const res = await post(BODY)
    expect(res.status).toBe(409)
    expect((await res.json()).error).toMatchObject({ code: 'SAME_PAYMENT_NOT_FOUND_AT_BANK', recovery_hint: expect.stringContaining('no API call does') })
  })

  it('?stage=true answers 202 with the proposal and prepares nothing', async () => {
    const staged: Array<Record<string, unknown>> = []
    client({
      pending_operations: (chain) => {
        const row = chain.find(({ method }) => method === 'insert')?.args[0] as Record<string, unknown> | undefined
        if (!row) return { data: null }
        staged.push(row)
        return { data: { id: STAGED_ID, status: 'pending', created_at: '2026-11-20T10:00:00Z', updated_at: '2026-11-20T10:00:00Z', ...row } }
      },
    })
    prepare.mockResolvedValue({
      ok: true,
      dryRun: true,
      preview: { ...PREVIEW, confirmation_required: { status: 'booked', payment_file_generated_at: null } },
    })
    const res = await post(BODY, { query: '?stage=true' })
    expect(res.status).toBe(202)
    expect((await res.json()).data).toMatchObject({
      pending_operation_id: STAGED_ID,
      status: 'pending',
      operation_type: 'prepare_salary_payment_orders',
    })
    expect(staged).toEqual([
      expect.objectContaining({
        operation_type: 'prepare_salary_payment_orders',
        params: expect.objectContaining({ salary_run_id: RUN_ID, cash_account_id: ACCOUNT_ID }),
      }),
    ])
    expect(prepare.mock.calls.map(([, input]) => input.dryRun)).toEqual([true])
  })
})
