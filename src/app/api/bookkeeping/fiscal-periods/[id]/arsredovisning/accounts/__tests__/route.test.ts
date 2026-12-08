import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'
import type { AnnualReportRowAccounts } from '@/lib/bokslut/arsredovisning/flow/row-accounts'

// Route path ids are uuids: the route answers its 404 to anything else before it reads.
const PERIOD_1 = '967b285e-2dcb-5661-91f6-68a799845858'

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
const loadMock = vi.fn()
vi.mock('@/lib/bokslut/arsredovisning/flow/load-row-accounts', () => ({
  loadAnnualReportRowAccounts: (...args: unknown[]) => loadMock(...args),
}))

import { GET } from '../route'

const params = { params: Promise.resolve({ id: PERIOD_1 }) }
const url = `/api/bookkeeping/fiscal-periods/${PERIOD_1}/arsredovisning/accounts`

const accounts: AnnualReportRowAccounts = {
  income_statement: [
    null,
    {
      label: 'Nettoomsättning',
      current: 1534310,
      previous: null,
      accounts: [
        { account_number: '3041', account_name: 'Försäljning tjänster 25 %', current: 1482000.4, previous: null, reclassified: false },
        { account_number: '3051', account_name: 'Försäljning varor 25 %', current: 52310.15, previous: null, reclassified: false },
      ],
      income_statement_result: null,
      rounding: { current: -0.55, previous: null },
      ties: true,
    },
  ],
  assets: [],
  equity_liabilities: [],
  previous_available: false,
}

function signedIn() {
  const mock = createQueuedMockSupabase()
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase: mock.supabase, error: null })
  return mock
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('annual report row accounts route', () => {
  it('returns 401 without authentication', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: {},
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    expect((await GET(createMockRequest(url), params)).status).toBe(401)
    expect(loadMock).not.toHaveBeenCalled()
  })

  it('returns 404 for a period of another company', async () => {
    const { enqueue } = signedIn()
    enqueue({ data: null, error: null })
    const response = await GET(createMockRequest(url), params)
    expect(response.status).toBe(404)
    const { body } = await parseJsonResponse<{ error: { code: string } }>(response)
    expect(body.error.code).toBe('PERIOD_NOT_FOUND')
    expect(loadMock).not.toHaveBeenCalled()
  })

  // The route takes no body or query: the only input it validates is the
  // path id, and one that is not a uuid is the period's not-found.
  it('answers a malformed period id as not found, before reading anything', async () => {
    signedIn()
    const response = await GET(createMockRequest('/api/bookkeeping/fiscal-periods/not-a-uuid/arsredovisning/accounts'), {
      params: Promise.resolve({ id: 'not-a-uuid' }),
    })
    expect(response.status).toBe(404)
    expect(loadMock).not.toHaveBeenCalled()
  })

  it('returns the accounts behind each printed row of the period', async () => {
    const { enqueue } = signedIn()
    enqueue({ data: { id: PERIOD_1 }, error: null })
    loadMock.mockResolvedValue(accounts)
    const response = await GET(createMockRequest(url), params)
    expect(response.status).toBe(200)
    const { body } = await parseJsonResponse<{ data: AnnualReportRowAccounts }>(response)
    expect(body.data).toEqual(accounts)
    expect(loadMock).toHaveBeenCalledWith(expect.anything(), 'company-1', PERIOD_1)
  })

  it('answers 500 when the report cannot be built', async () => {
    const { enqueue } = signedIn()
    enqueue({ data: { id: PERIOD_1 }, error: null })
    loadMock.mockRejectedValue(new Error('Failed to read the years’ SIE imports: boom'))
    const response = await GET(createMockRequest(url), params)
    expect(response.status).toBe(500)
  })
})
