/**
 * One supplier, three doors, one row.
 *
 * The dashboard's POST /api/suppliers, the v1 POST /suppliers and the approval
 * of an agent's staged create_supplier used to insert through three copies:
 * the approval dropped clearing_number and account_number, and each door kept
 * its own defaults. They now share createSupplier
 * (lib/suppliers/create-supplier.ts); the same input must insert the same row
 * through each, and the same register decides what each answers when the org
 * number already has a card.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase, createRowsMockSupabase } from '@/tests/helpers'
import type { PendingOperation } from '@/types'

beforeAll(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

const { doors } = vi.hoisted(() => ({ doors: { dashboard: null as unknown } }))

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(doors.dashboard),
  createServiceClient: vi.fn(),
}))
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  getActiveCompanyId: vi.fn().mockResolvedValue('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
}))
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))
vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return { ...actual, validateApiKey: vi.fn(), createServiceClientNoCookies: vi.fn() }
})
vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return { ...actual, createClient: vi.fn().mockReturnValue({}) }
})

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { POST as dashboardPOST } from '../route'
import { POST as v1POST } from '@/app/api/v1/companies/[companyId]/suppliers/route'
import { commitPendingOperation } from '@/lib/pending-operations/commit'

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const USER_ID = 'user-1'

/** A payee paid by Swedish bank account: the two fields the approval dropped. */
const input = {
  name: 'Elnät AB',
  supplier_type: 'swedish_business',
  org_number: '556677-8899',
  clearing_number: '8327',
  account_number: '9123456',
  bankgiro: '5050-1055',
  email: '',
}

const row = { id: 'sup-1', name: 'Elnät AB' }

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(validateApiKey).mockResolvedValue({
    userId: USER_ID,
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    scopes: ['suppliers:read', 'suppliers:write'],
    mode: 'live',
  } as never)
})

const member = { company_id: COMPANY_ID, user_id: USER_ID, role: 'owner' }

/** POST /api/suppliers as a signed-in person, over these register cards. */
async function throughDashboard(suppliers: Record<string, unknown>[], body: Record<string, unknown>) {
  const mock = createRowsMockSupabase({ suppliers })
  mock.supabase.auth.getUser.mockResolvedValue({ data: { user: { id: USER_ID, email: 'a@b.se' } }, error: null } as never)
  doors.dashboard = mock.supabase
  const res = await dashboardPOST(
    new Request('https://x.test/api/suppliers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }) as never,
    { params: Promise.resolve({}) } as never,
  )
  return { status: res.status, json: await res.json(), inserted: mock.payloads('suppliers', 'insert') }
}

/** POST /api/v1/companies/:id/suppliers with an API key. */
async function throughV1(suppliers: Record<string, unknown>[], body: Record<string, unknown>, query = '') {
  const mock = createRowsMockSupabase({ suppliers, company_members: [member] })
  vi.mocked(createServiceClientNoCookies).mockReturnValue(mock.supabase as never)
  const res = await v1POST(
    new Request(`https://x.test/api/v1/companies/${COMPANY_ID}/suppliers${query}`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-fixture-not-a-real-key',
        'Content-Type': 'application/json',
        'Idempotency-Key': 'idem1234-aaaa-4abc-8def-1234567890ab',
      },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ companyId: COMPANY_ID }) },
  )
  return { status: res.status, json: await res.json(), inserted: mock.payloads('suppliers', 'insert') }
}

/** The approval of a staged create_supplier. `cards` is what the register answers before the insert. */
async function throughApproval(cards: Record<string, unknown>[], params: Record<string, unknown>) {
  const mock = createQueuedMockSupabase()
  mock.enqueue({ data: { id: 'op-1' } }) // CAS claim
  mock.enqueue({ data: cards })
  mock.enqueue({ data: row }) // insert
  mock.enqueue({ data: null }) // finalize
  const result = await commitPendingOperation(mock.supabase as never, USER_ID, COMPANY_ID, {
    id: 'op-1',
    user_id: USER_ID,
    company_id: COMPANY_ID,
    operation_type: 'create_supplier',
    status: 'pending',
    title: 'Ny leverantör: Elnät AB',
    params,
    preview_data: {},
    result_data: null,
    risk_level: 'medium',
    created_at: '2026-10-12T00:00:00Z',
    resolved_at: null,
    updated_at: '2026-10-12T00:00:00Z',
  } as unknown as PendingOperation)
  return { result, inserted: mock.findCalls('suppliers', 'insert').map(([inserted]) => inserted) }
}

describe('supplier create: every door inserts the same row', () => {
  it('inserts one row from the dashboard, v1 and the agent approval', async () => {
    const dashboard = await throughDashboard([], input)
    expect(dashboard.status, JSON.stringify(dashboard.json)).toBe(200)
    const v1 = await throughV1([], input)
    expect(v1.status, JSON.stringify(v1.json)).toBe(201)
    const approval = await throughApproval([], input)
    expect(approval.result.status).toBe('committed')

    expect(dashboard.inserted).toEqual([
      expect.objectContaining({
        clearing_number: '8327',
        account_number: '9123456',
        org_number: '5566778899',
        email: null,
        default_payment_terms: 30,
      }),
    ])
    expect(v1.inserted).toEqual(dashboard.inserted)
    expect(approval.inserted).toEqual(dashboard.inserted)
  })
})

describe('supplier create: an org number that already has an active card', () => {
  const card = { id: 'card-1', company_id: COMPANY_ID, name: 'Testbrand AB', org_number: '5566778899', archived_at: null }
  const existing_supplier = { id: 'card-1', name: 'Testbrand AB' }

  it('the dashboard refuses, names the card, and creates a second one on allow_duplicate', async () => {
    const refused = await throughDashboard([card], input)
    expect(refused.status).toBe(409)
    expect(refused.json.error).toMatchObject({ code: 'SUPPLIER_DUPLICATE_ORG_NUMBER', details: { existing_supplier } })
    expect(JSON.stringify(refused.json)).not.toContain('5566778899')
    expect(refused.inserted).toEqual([])

    const second = await throughDashboard([card], { ...input, allow_duplicate: true })
    expect(second.status).toBe(200)
    expect(second.inserted).toHaveLength(1)
    // The word for a second card is not a field of the register.
    expect(second.inserted[0]).not.toHaveProperty('allow_duplicate')
  })

  // A key has nobody to ask, and the integrations that post suppliers today
  // got 201 here: they are told, not stopped.
  it('v1 creates it and says so in meta.warnings, on the dry run too', async () => {
    const warning = { code: 'SUPPLIER_DUPLICATE_ORG_NUMBER', details: { existing_supplier } }
    const created = await throughV1([card], input)
    expect(created.status).toBe(201)
    expect(created.json.meta.warnings).toEqual([expect.objectContaining(warning)])
    expect(JSON.stringify(created.json.meta)).not.toContain('5566778899')
    expect(created.inserted).toHaveLength(1)

    const dry = await throughV1([card], input, '?dry_run=true')
    expect(dry.status).toBe(200)
    expect(dry.json.meta.warnings).toEqual([expect.objectContaining(warning)])
    expect(dry.inserted).toEqual([])

    expect((await throughV1([], input)).json.meta).not.toHaveProperty('warnings')
  })

  // Which card it is, is the register's to read (suppliers:read).
  it('v1 tells a key that may not read suppliers that one has the number, not which', async () => {
    vi.mocked(validateApiKey).mockResolvedValue({ userId: USER_ID, companyId: COMPANY_ID, apiKeyId: 'ak_1', scopes: ['suppliers:write'], mode: 'live' } as never)
    for (const query of ['', '?dry_run=true']) {
      const { json } = await throughV1([card], input, query)
      expect(json.meta.warnings).toEqual([expect.objectContaining({ code: 'SUPPLIER_DUPLICATE_ORG_NUMBER' })])
      expect(json.meta.warnings[0]).not.toHaveProperty('details')
      expect(JSON.stringify(json)).not.toMatch(/Testbrand|card-1/)
    }
  })

  it('the approval refuses a card made since the proposal, unless the proposal is for a second one', async () => {
    const refused = await throughApproval([card], input)
    expect(refused.result).toMatchObject({ code: 'SUPPLIER_DUPLICATE_ORG_NUMBER', http_status: 409 })
    // A key may approve without the right to read suppliers.
    expect(JSON.stringify(refused.result)).not.toMatch(/Testbrand|card-1/)
    expect(refused.inserted).toEqual([])

    const second = await throughApproval([card], { ...input, allow_duplicate: true })
    expect(second.result.status).toBe('committed')
    expect(second.inserted).toHaveLength(1)
  })
})
