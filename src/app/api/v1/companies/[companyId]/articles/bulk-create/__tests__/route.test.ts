/**
 * Tests for POST /api/v1/companies/:companyId/articles/bulk-create, and with
 * it the batch both article batch calls run on (lib/operations/v1-bulk.ts).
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
vi.mock('@/lib/events', () => ({ eventBus: { emit: vi.fn() } }))

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { eventBus } from '@/lib/events'
import { articleRegister, articleRow, COMPANY_ID, keyWith, record, v1Request } from '../../__tests__/article-register'
import { POST as createOne } from '../../route'
import { POST as bulkCreate } from '../route'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

const routeParams = { params: Promise.resolve({ companyId: COMPANY_ID }) }

/** A register that holds one article, number A-1. */
function mount(tables: Parameters<typeof articleRegister>[1] = {}) {
  const rows = [articleRow(1)]
  const register = articleRegister(rows, tables)
  mockServiceClient.mockReturnValue(register.supabase)
  return { ...register, rows }
}

async function send(request: Request) {
  const res = await bulkCreate(request, routeParams)
  return { status: res.status, headers: res.headers, body: await res.json() }
}
const create = (articles: unknown, query = '') => send(v1Request('POST', `/bulk-create${query}`, { articles }))

const SCREW = { name: 'Skruv 5 mm', type: 'vara', article_number: 'S-5', price_excl_vat: 1.255 }
const BOARD = { name: 'Bräda', type: 'vara', article_number: 'B-1', price_excl_vat: 49 }

beforeEach(() => {
  vi.clearAllMocks()
  mockValidate.mockResolvedValue(keyWith('articles:write'))
})

describe('POST /api/v1/companies/:companyId/articles/bulk-create', () => {
  it('creates each article in the order sent and answers each whole', async () => {
    const { rows } = mount()

    const { status, body } = await create([SCREW, BOARD])

    expect(status).toBe(200)
    expect(rows.slice(1)).toMatchObject([
      { ...SCREW, company_id: COMPANY_ID, user_id: 'user-1', unit: 'st', vat_rate: 25, currency: 'SEK' },
      BOARD,
    ])
    expect(body.data).toEqual({
      results: [
        { ok: true, request_index: 0, data: record(rows[1]) },
        { ok: true, request_index: 1, data: record(rows[2]) },
      ],
      summary: { total: 2, succeeded: 2, failed: 0 },
    })
    expect(eventBus.emit).toHaveBeenCalledTimes(2)
  })

  it('refuses a taken number on its own row, also one taken earlier in the call, and creates the rest', async () => {
    const { rows } = mount()

    const { status, body } = await create([{ ...SCREW, article_number: 'A-1' }, SCREW, SCREW, BOARD])

    expect(status).toBe(200)
    expect(rows.slice(1).map((row) => row.name)).toEqual(['Skruv 5 mm', 'Bräda'])
    expect(body.data.results.map((row: { ok: boolean }) => row.ok)).toEqual([false, true, false, true])
    expect(body.data.results[0]).toEqual({
      ok: false,
      request_index: 0,
      error: {
        code: 'ARTICLE_DUPLICATE_NUMBER',
        message: 'An article with that article number already exists.',
        details: { articleNumber: 'A-1' },
      },
    })
    expect(body.data.summary).toEqual({ total: 4, succeeded: 2, failed: 2 })
  })

  it('answers a refused article with the code, message and details the single create answers', async () => {
    const refusals: Array<[Record<string, unknown>, Parameters<typeof articleRegister>[1]]> = [
      [{ ...SCREW, article_number: 'A-1' }, {}],
      [{ ...SCREW, revenue_account: '3777' }, {}],
      [{ ...SCREW, revenue_account: '3041' }, { chart_of_accounts: { data: { account_class: 3, is_active: false } } }],
      [SCREW, { articles: { data: null, error: { code: '42501', message: 'permission denied' } } }],
    ]
    for (const [article, tables] of refusals) {
      mount(tables)
      const single = await (await createOne(v1Request('POST', '', article), routeParams)).json()
      mount(tables)
      const { body } = await create([article])
      const { code, message_en: message, details } = single.error
      expect(body.data.results[0].error, code).toEqual({ code, message, ...(details ? { details } : {}) })
    }
  })

  // A 500 for the call releases its Idempotency-Key, and the retry would create the first article again.
  it('answers an article whose write breaks down on its own row, and keeps the others', async () => {
    const { rows } = mount({
      chart_of_accounts: () => {
        throw new Error('connection reset')
      },
    })
    const { status, body } = await create([SCREW, { ...BOARD, revenue_account: '3041' }, { ...BOARD, article_number: 'B-2' }])
    expect(status).toBe(200)
    expect(rows.slice(1).map((row) => row.article_number)).toEqual(['S-5', 'B-2'])
    expect(body.data.summary).toEqual({ total: 3, succeeded: 2, failed: 1 })
    expect(body.data.results[1]).toMatchObject({ ok: false, request_index: 1, error: { code: expect.any(String) } })
    expect(JSON.stringify(body)).not.toContain('connection reset')
  })

  it('answers the would-be articles on ?dry_run=true, and writes nothing', async () => {
    const { rows, findCalls } = mount()
    const { status, headers, body } = await create([SCREW, { ...BOARD, revenue_account: '3777' }], '?dry_run=true')
    expect(status).toBe(200)
    expect(headers.get('X-Dry-Run')).toBe('true')
    expect(body.data).toMatchObject({
      dry_run: true,
      preview: {
        results: [
          { ok: true, request_index: 0, data: { preview: { ...SCREW, id: null, active: true, created_at: null } } },
          { ok: false, request_index: 1, error: { code: 'ARTICLE_REVENUE_ACCOUNT_INVALID' } },
        ],
        summary: { total: 2, succeeded: 1, failed: 1 },
      },
    })
    expect(rows).toHaveLength(1)
    expect(findCalls('articles', 'insert')).toEqual([])
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('refuses all_or_nothing: true with 501 instead of ignoring it, and creates nothing', async () => {
    const { findCalls } = mount()
    const { status, body } = await send(v1Request('POST', '/bulk-create', { articles: [SCREW], all_or_nothing: true }))
    expect(status).toBe(501)
    expect(body.error).toMatchObject({ code: 'NOT_IMPLEMENTED', details: { field: 'all_or_nothing' } })
    expect(findCalls('articles', 'insert')).toEqual([])
  })

  it('refuses the whole call with 400 when an article breaks the schema, naming it', async () => {
    const { findCalls } = mount()
    const { status, body } = await create([SCREW, { name: 'Utan pris' }])
    expect(status).toBe(400)
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(JSON.stringify(body.error.details)).toContain('articles.1.price_excl_vat')
    expect(findCalls('articles', 'insert')).toEqual([])
  })

  it('takes 50 articles and refuses 51 and none', async () => {
    mount()
    const articles = (n: number) => Array.from({ length: n }, (_, i) => ({ ...SCREW, article_number: `S-${i}` }))
    expect((await create(articles(50))).body.data.summary.succeeded).toBe(50)
    expect((await create(articles(51))).status).toBe(400)
    expect((await create([])).status).toBe(400)
  })

  it('answers 401 without a key, 403 without articles:write and 400 without an Idempotency-Key', async () => {
    const { findCalls } = mount()
    const body = { articles: [SCREW] }
    expect((await send(v1Request('POST', '/bulk-create', body, 'Authorization'))).status).toBe(401)
    expect((await send(v1Request('POST', '/bulk-create', body, 'Idempotency-Key'))).status).toBe(400)
    mockValidate.mockResolvedValue(keyWith('articles:read', 'invoices:write'))
    expect((await send(v1Request('POST', '/bulk-create', body))).status).toBe(403)
    expect(findCalls('articles', 'insert')).toEqual([])
  })
})
