/**
 * GET /api/v1/companies/:companyId/fiscal-periods/:id/accruals-proposal
 * (lib/operations/accruals-proposal.ts). The detector is mocked and tested on
 * its own (lib/bokslut/accruals). Here: who may ask, the shape, and that per
 * employee figures, payroll data, are never asked for.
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
vi.mock('@/lib/bokslut/accruals/accrual-detector', () => ({ buildAccrualsProposal: vi.fn() }))

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { buildAccrualsProposal } from '@/lib/bokslut/accruals/accrual-detector'
import { fiscalPeriodNotFound } from '@/lib/bookkeeping/fiscal-period-row'
import { createTableMockSupabase } from '@/tests/helpers'
import { GET } from '../route'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>
const build = vi.mocked(buildAccrualsProposal)

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PERIOD_ID = '7c2b0000-0000-4000-8000-000000000001'

/** A key with these scopes, held by the owner. */
function key(scopes: string[]) {
  mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, apiKeyId: 'ak_1', apiKeyName: 'CI key', scopes, mode: 'live' })
}

const get = (id = PERIOD_ID) =>
  GET(
    new Request(`https://x.test/api/v1/companies/${COMPANY_ID}/fiscal-periods/${id}/accruals-proposal`, {
      headers: { Authorization: 'Bearer test-fixture-not-a-real-key' },
    }),
    { params: Promise.resolve({ companyId: COMPANY_ID, id }) },
  )

const PERIOD = { name: '2026', period_start: '2026-01-01', period_end: '2026-12-31' }
const PROPOSAL = {
  kind: 'vacation_liability_change' as const,
  label: 'Ökning av semesterlöneskuld (10000 kr + avgifter)',
  description: 'Justering av 2920 mot 7290',
  amount: 13142,
  lines: [
    { account_number: '7290', debit_amount: 10000, credit_amount: 0 },
    { account_number: '2920', debit_amount: 0, credit_amount: 10000 },
    { account_number: '7519', debit_amount: 3142, credit_amount: 0 },
    { account_number: '2940', debit_amount: 0, credit_amount: 3142 },
  ],
  reverses_on: null,
  warnings: [],
}

beforeEach(() => {
  vi.clearAllMocks()
  const { supabase } = createTableMockSupabase({ company_members: { data: { company_id: COMPANY_ID, role: 'owner' } } })
  mockServiceClient.mockReturnValue(supabase)
  build.mockResolvedValue({ fiscalPeriod: { id: PERIOD_ID, ...PERIOD }, proposals: [PROPOSAL], notices: ['En notis'] })
  key(['reports:read'])
})

describe('GET /fiscal-periods/:id/accruals-proposal', () => {
  it('401 when the API key is rejected, 403 without reports:read', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    expect((await get()).status).toBe(401)
    key(['payroll:read'])
    expect((await get()).status).toBe(403)
    expect(build).not.toHaveBeenCalled()
  })

  it('400 on an id that is no uuid', async () => {
    const res = await get('2026')
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
  })

  it('404 for a period the company does not have', async () => {
    build.mockRejectedValue(fiscalPeriodNotFound())
    const res = await get()
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('PERIOD_NOT_FOUND')
  })

  it('answers the period with a qualified id, the proposals and the notices', async () => {
    const res = await get()
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({
      fiscal_period: { fiscal_period_id: PERIOD_ID, ...PERIOD },
      proposals: [PROPOSAL],
      notices: ['En notis'],
    })
  })

  it('never asks for the figures of each employee, whatever the key reads', async () => {
    key(['reports:read', 'payroll:read'])
    await get()
    expect(build).toHaveBeenCalledWith(expect.anything(), COMPANY_ID, PERIOD_ID, { employeeDetail: false })
  })
})
