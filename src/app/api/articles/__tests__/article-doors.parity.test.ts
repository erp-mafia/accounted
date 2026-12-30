/**
 * One article, three doors, one row.
 *
 * The dashboard's POST /api/articles and PATCH /api/articles/:id and the
 * approval of an agent's staged create_article / update_article used to write
 * through their own copies: the approval stored '' where the dashboard stores
 * null, checked the posting account against active chart rows only and
 * answered a duplicate article number with a raw database error. They now
 * share lib/articles/article-commands.ts; the same input must write the same
 * row, and refuse the same way, through each. The v1 API's PATCH came later,
 * on the same command.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import type { PendingOperation } from '@/types'

const { doors } = vi.hoisted(() => ({ doors: { dashboard: null as unknown } }))

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(doors.dashboard),
  createServiceClient: vi.fn(),
}))
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('0c0c0000-0000-4000-8000-000000000001'),
  getActiveCompanyId: vi.fn().mockResolvedValue('0c0c0000-0000-4000-8000-000000000001'),
}))
vi.mock('@/lib/auth/api-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
  validateApiKey: vi.fn(),
  createServiceClientNoCookies: vi.fn(),
}))
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))
vi.mock('@/lib/events', () => ({ eventBus: { emit: vi.fn() } }))

import { POST as dashboardPOST } from '../route'
import { PATCH as dashboardPATCH } from '../[id]/route'
import { PATCH as apiPATCH } from '@/app/api/v1/companies/[companyId]/articles/[id]/route'
import { createServiceClientNoCookies, validateApiKey } from '@/lib/auth/api-keys'
import { commitPendingOperation } from '@/lib/pending-operations/commit'

const COMPANY_ID = '0c0c0000-0000-4000-8000-000000000001'
const USER_ID = 'user-1'
const ARTICLE_ID = '0d1d0000-0000-4000-8000-000000000002'

/** The fields the doors used to store differently: empty texts and a lower-case currency. */
const createInput = { name: 'Takarbete ', price_excl_vat: 850, unit: 'tim', currency: 'sek', notes: '', ean: '', housework_type: 'bygg' }
const updateInput = { price_excl_vat: 900, notes: '', housework_type: '' }

const saved = { id: ARTICLE_ID, article_number: 'A-0001', name: 'Takarbete' }

function dashboardClient(tables: Record<string, unknown>) {
  const mock = createTableMockSupabase(tables as never)
  mock.supabase.auth.getUser.mockResolvedValue({ data: { user: { id: USER_ID, email: 'a@b.se' } }, error: null })
  doors.dashboard = mock.supabase
  return mock
}

function stagedOp(type: string, params: Record<string, unknown>): PendingOperation {
  return {
    id: 'op-1',
    user_id: USER_ID,
    company_id: COMPANY_ID,
    operation_type: type,
    status: 'pending',
    title: 'Artikel',
    params,
    preview_data: {},
    result_data: null,
    risk_level: 'low',
    created_at: '2026-10-12T00:00:00Z',
    resolved_at: null,
    updated_at: '2026-10-12T00:00:00Z',
  } as unknown as PendingOperation
}

function approvalClient(tables: Record<string, unknown>) {
  return createTableMockSupabase({
    // CAS claim, then the finalize update
    pending_operations: { data: { id: 'op-1' } },
    ...tables,
  } as never)
}

function jsonRequest(method: string, path: string, body: unknown) {
  return new Request(`https://x.test${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }) as never
}

beforeEach(() => vi.clearAllMocks())

describe('article create and update: every door writes the same row', () => {
  it('create inserts one row from the dashboard and the agent approval', async () => {
    const dashboard = dashboardClient({ articles: { data: saved } })
    const res = await dashboardPOST(jsonRequest('POST', '/api/articles', createInput), { params: Promise.resolve({}) } as never)
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(200)

    const approval = approvalClient({ articles: { data: saved } })
    const committed = await commitPendingOperation(approval.supabase as never, USER_ID, COMPANY_ID, stagedOp('create_article', createInput))
    expect(committed.status).toBe('committed')

    const fromDashboard = dashboard.findCall('articles', 'insert')?.[0]
    expect(fromDashboard).toMatchObject({
      name: 'Takarbete',
      unit: 'tim',
      currency: 'SEK',
      notes: null,
      ean: null,
      housework_type: 'BYGG',
    })
    expect(approval.findCall('articles', 'insert')?.[0]).toEqual(fromDashboard)
  })

  it('update sets the same columns from the dashboard and the agent approval', async () => {
    const dashboard = dashboardClient({ articles: { data: saved } })
    const res = await dashboardPATCH(jsonRequest('PATCH', `/api/articles/${ARTICLE_ID}`, updateInput), {
      params: Promise.resolve({ id: ARTICLE_ID }),
    } as never)
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(200)

    const approval = approvalClient({ articles: { data: saved } })
    const committed = await commitPendingOperation(
      approval.supabase as never,
      USER_ID,
      COMPANY_ID,
      stagedOp('update_article', { article_id: ARTICLE_ID, ...updateInput }),
    )
    expect(committed.status).toBe('committed')

    const fromDashboard = dashboard.findCall('articles', 'update')?.[0]
    expect(fromDashboard).toEqual({ price_excl_vat: 900, notes: null, housework_type: null })
    expect(approval.findCall('articles', 'update')?.[0]).toEqual(fromDashboard)
  })

  it('both refuse a duplicate article number with ARTICLE_DUPLICATE_NUMBER', async () => {
    const duplicate = { articles: { data: null, error: { code: '23505', message: 'duplicate key' } } }
    dashboardClient(duplicate)
    const res = await dashboardPOST(jsonRequest('POST', '/api/articles', { ...createInput, article_number: 'A-0001' }), {
      params: Promise.resolve({}),
    } as never)
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('ARTICLE_DUPLICATE_NUMBER')

    const approval = approvalClient(duplicate)
    const committed = await commitPendingOperation(
      approval.supabase as never,
      USER_ID,
      COMPANY_ID,
      stagedOp('create_article', { ...createInput, article_number: 'A-0001' }),
    )
    expect(committed).toMatchObject({ status: 'rejected', code: 'ARTICLE_DUPLICATE_NUMBER' })
  })

  it('both refuse a posting account that is not activated with ACCOUNTS_NOT_IN_CHART', async () => {
    const inactive = { chart_of_accounts: { data: { account_class: 3, is_active: false } } }
    dashboardClient(inactive)
    const res = await dashboardPOST(jsonRequest('POST', '/api/articles', { ...createInput, revenue_account: '3011' }), {
      params: Promise.resolve({}),
    } as never)
    expect((await res.json()).error.code).toBe('ACCOUNTS_NOT_IN_CHART')

    const approval = approvalClient(inactive)
    const committed = await commitPendingOperation(
      approval.supabase as never,
      USER_ID,
      COMPANY_ID,
      stagedOp('create_article', { ...createInput, revenue_account: '3011' }),
    )
    // Recoverable: the op stays pending so the approver can activate and retry.
    expect(committed).toMatchObject({ code: 'ACCOUNTS_NOT_IN_CHART', account_numbers: ['3011'], operation_status: 'pending' })
    expect(approval.findCall('articles', 'insert')).toBeUndefined()
  })
})

describe('PATCH: the v1 API changes an article as the dashboard does', () => {
  type Issue = { field: string; message: string }

  /** The same body through both doors, over the same tables: what each wrote and answered. */
  async function throughBoth(body: unknown, tables: Record<string, unknown>, id = ARTICLE_ID) {
    const dashboard = dashboardClient(tables)
    const fromDashboard = await dashboardPATCH(jsonRequest('PATCH', `/api/articles/${id}`, body), {
      params: Promise.resolve({ id }),
    } as never)

    const api = createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' } },
      ...tables,
    } as never)
    vi.mocked(createServiceClientNoCookies).mockReturnValue(api.supabase as never)
    vi.mocked(validateApiKey).mockResolvedValue({
      userId: USER_ID, companyId: COMPANY_ID, apiKeyId: 'ak_1', apiKeyName: 'CI key', scopes: ['articles:write'], mode: 'live',
    } as never)
    const request = jsonRequest('PATCH', `/api/v1/companies/${COMPANY_ID}/articles/${id}`, body) as Request
    request.headers.set('Authorization', 'Bearer test-fixture-not-a-real-key')
    request.headers.set('Idempotency-Key', 'abcd1234-5555-4abc-8def-1234567890ab')
    const fromApi = await apiPATCH(request, { params: Promise.resolve({ companyId: COMPANY_ID, id }) })

    const seen = async (mock: typeof api, res: Response) => ({
      status: res.status,
      answer: (await res.json()) as {
        error?: { code: string; details?: { issues?: Issue[] } }
        /** The dashboard's list of what its schema refused. */
        errors?: Issue[]
      },
      wrote: mock.payloads('articles', 'update'),
      which: mock.findCalls('articles', 'eq'),
    })
    return { dashboard: await seen(dashboard, fromDashboard), api: await seen(api, fromApi) }
  }

  it.each([
    ['a price, every decimal kept', { price_excl_vat: 12.34567 }],
    ['a price that would round', { price_excl_vat: 1.005, cost_price: 0.005 }],
    ['the VAT rate and the currency', { vat_rate: 6, currency: 'eur' }],
    ['texts to trim and texts to clear', { name: ' Takarbete ', name_en: ' ', notes: '', ean: null, article_number: ' A-7 ' }],
    ['a unit and a currency left blank', { unit: '', currency: '', name: 'Takarbete' }],
    ['the housework type', { housework_type: 'bygg', type: 'tjanst' }],
    ['a revenue account of the chart, or none', { revenue_account: '3041' }],
    ['taking it out of use', { active: false }],
    ['bringing it back, with a field we do not know', { active: true, colour: 'red' }],
  ])('writes the same row for %s', async (_what, body) => {
    const { dashboard, api } = await throughBoth(body, {
      articles: { data: saved },
      chart_of_accounts: { data: { account_class: 3, is_active: true } },
    })
    expect([dashboard.status, api.status]).toEqual([200, 200])
    expect(dashboard.wrote).toHaveLength(1)
    expect(api.wrote).toEqual(dashboard.wrote)
    expect(api.which).toEqual(dashboard.which)
  })

  it.each([
    [404, 'ARTICLE_NOT_FOUND', { price_excl_vat: 1 }, { articles: { error: { code: 'PGRST116', message: 'no rows' } } }],
    [409, 'ARTICLE_DUPLICATE_NUMBER', { article_number: 'A-2' }, { articles: { error: { code: '23505', message: 'dup' } } }],
    [400, 'ACCOUNTS_NOT_IN_CHART', { revenue_account: '3041' }, { chart_of_accounts: { data: { account_class: 3, is_active: false } } }],
    [400, 'ARTICLE_REVENUE_ACCOUNT_INVALID', { revenue_account: '3777' }, { chart_of_accounts: { data: null } }],
    [400, 'VALIDATION_ERROR', { colour: 'red' }, { articles: { data: saved } }],
  ])('refuses the same way: %i %s', async (status, code, body, tables) => {
    const { dashboard, api } = await throughBoth(body, tables)
    expect(dashboard).toMatchObject({ status, answer: { error: { code } } })
    expect(api).toMatchObject({ status, answer: { error: { code } } })
    // v1 may add to the details (the Swedish sentence, as details.reason), never leave one out.
    expect(api.answer.error?.details ?? {}).toMatchObject(dashboard.answer.error?.details ?? {})
  })

  it.each([
    ['a negative price', { price_excl_vat: -1 }],
    ['a price as text', { price_excl_vat: '100' }],
    ['a VAT rate Sweden does not have', { vat_rate: 13 }],
    ['a blank name', { name: '  ' }],
    ['a currency we do not have', { currency: 'EURO' }],
    ['an unknown housework type', { housework_type: 'HOVERING' }],
    ['a revenue account outside classes 1-3', { revenue_account: '5410' }],
    ['two fields at once', { price_excl_vat: -1, ean: '9'.repeat(33) }],
  ])('refuses %s with 400, naming the same fields for the same reasons', async (_what, body) => {
    const { dashboard, api } = await throughBoth(body, { articles: { data: saved } })
    for (const door of [dashboard, api]) expect(door).toMatchObject({ status: 400, wrote: [] })
    expect(api.answer.error?.code).toBe('VALIDATION_ERROR')
    const named = (issues: Issue[] | undefined) => issues?.map(({ field, message }) => ({ field, message }))
    expect(named(dashboard.answer.errors)?.length).toBeGreaterThan(0)
    expect(named(api.answer.error?.details?.issues)).toEqual(named(dashboard.answer.errors))
  })
})
