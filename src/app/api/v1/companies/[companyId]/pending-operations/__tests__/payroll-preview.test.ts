/**
 * A stored payroll proposal holds the note of an absence and the registered
 * hours, times and notes that it writes over, for the person who approves it. Every v1 door that answers
 * a proposal gives them only to a key with payroll:read
 * (lib/salary/overwritten-days.ts).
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
import { createTableMockSupabase } from '@/tests/helpers'
import { GET as LIST } from '../route'
import { GET as DETAIL } from '../[id]/route'
import { POST as APPROVE } from '../[id]/approve/route'
import { POST as REJECT } from '../[id]/reject/route'
import { POST as WITHDRAW } from '../[id]/withdraw/route'

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OP_ID = '11111111-1111-4111-8111-111111111111'

/** Decided already: reject and withdraw answer it with their refusal. */
const PROPOSAL = {
  id: OP_ID,
  company_id: COMPANY_ID,
  user_id: 'user-1',
  operation_type: 'register_absence',
  title: 'Registrera frånvaro: Anna Andersson, sick 2026-12-15',
  params: {},
  preview_data: { employee_name: 'Anna Andersson', absence_type: 'sick', notes: 'Feber', overwritten_days: [{ absence_date: '2026-12-15', hours: 2, notes: 'Tandläkare' }] },
  status: 'committed',
  risk_level: 'medium',
  actor_type: 'api_key',
  actor_id: 'key-1',
  actor_label: 'Lönekopplingen',
  rejection_category: null,
  rejection_reason: null,
  result_data: null,
  batch_id: null,
  created_at: '2026-12-29T09:00:00.000Z',
  resolved_at: '2026-12-29T09:05:00.000Z',
}

type Door = (request: Request) => Promise<Response>
const context = { params: Promise.resolve({ companyId: COMPANY_ID, id: OP_ID }) }
const approved = (outcome: Record<string, unknown>): Door => (request) => {
  approve.mockResolvedValue({ operation: PROPOSAL, ...outcome })
  return APPROVE(request, context)
}
const DOORS: Array<[name: string, method: 'GET' | 'POST', status: number, door: Door]> = [
  ['list', 'GET', 200, (request) => LIST(request, context)],
  ['get', 'GET', 200, (request) => DETAIL(request, context)],
  ['approve', 'POST', 200, approved({ kind: 'committed' })],
  ['approve, decided already', 'POST', 409, approved({ kind: 'not_pending' })],
  ['approve, only in the app', 'POST', 403, approved({ kind: 'web_only' })],
  ['approve, not confirmed', 'POST', 400, approved({ kind: 'confirmation_required' })],
  ['approve, refused', 'POST', 409, approved({ kind: 'failed', result: { status: 'failed', http_status: 409, error: 'Nej' } })],
  ['reject, decided already', 'POST', 409, (request) => REJECT(request, context)],
  ['withdraw, decided already', 'POST', 409, (request) => WITHDRAW(request, context)],
]

async function ask(door: Door, method: string, scopes: string[]) {
  vi.mocked(validateApiKey).mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY_ID,
    apiKeyId: 'key-1',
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
    pending_operations: (calls) => ({ data: calls.some((call) => call.method === 'maybeSingle' || call.method === 'single') ? PROPOSAL : [PROPOSAL] }),
  })
  vi.mocked(createServiceClientNoCookies).mockReturnValue(mock.supabase as never)
  const response = await door(
    new Request(`https://x.test/api/v1/companies/${COMPANY_ID}/pending-operations`, {
      method,
      headers: { Authorization: 'Bearer test-fixture-not-a-real-key', 'Idempotency-Key': crypto.randomUUID(), 'Content-Type': 'application/json' },
    }),
  )
  return { status: response.status, text: await response.text() }
}

describe('a payroll proposal over v1', () => {
  beforeEach(() => vi.clearAllMocks())

  it.each(DOORS)('%s: gives what it writes over only to a key with payroll:read', async (_name, method, status, door) => {
    const scopes = ['pending_operations:read', 'pending_operations:approve']
    const held = await ask(door, method, scopes)
    expect(held.status).toBe(status)
    expect(held.text).toContain('"overwritten_dates":["2026-12-15"]')
    expect(held.text).not.toMatch(/overwritten_days|Tandläkare|Feber/)

    const told = await ask(door, method, [...scopes, 'payroll:read'])
    expect(told.status).toBe(status)
    expect(told.text).toMatch(/Feber.*Tandläkare/)
    expect(told.text).not.toContain('overwritten_dates')
  })
})
