/**
 * Tests for GET (#895) and POST /api/v1/companies/:companyId/articles.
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
import { createTableMockSupabase } from '@/tests/helpers'
import { GET as listArticles, POST as createArticle } from '../route'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

const SAMPLE_ARTICLE = {
  id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  article_number: 'A-0001',
  name: 'Takarbete',
  name_en: null,
  type: 'tjanst',
  unit: 'tim',
  price_excl_vat: 850,
  currency: 'SEK',
  vat_rate: 25,
  revenue_account: null,
  cost_price: null,
  ean: null,
  housework_type: 'BYGG',
  notes: null,
  active: true,
  created_at: '2026-05-01T09:14:33Z',
  updated_at: '2026-05-01T09:14:33Z',
}

/** Chainable mock whose terminal await resolves per-table. Records eq() calls. */
function makeSupabase(byTable: Record<string, { data?: unknown; error?: unknown }>) {
  const eqCalls: Array<[string, unknown, unknown]> = []
  const buildChain = (table: string): unknown => {
    const handler: ProxyHandler<object> = {
      get(_target, prop) {
        if (prop === 'then') {
          return (resolve: (v: unknown) => void) =>
            resolve(byTable[table] ?? { data: null, error: null })
        }
        return (...args: unknown[]) => {
          if (prop === 'eq') eqCalls.push([table, args[0], args[1]])
          return buildChain(table)
        }
      },
    }
    return new Proxy({}, handler)
  }
  return {
    from: vi.fn((table: string) => buildChain(table)),
    rpc: vi.fn(() => buildChain('rpc')),
    eqCalls,
  }
}

function makeRequest(url: string): Request {
  return new Request(url, {
    headers: { Authorization: 'Bearer test-fixture-not-a-real-key' },
  })
}

const routeParams = { params: Promise.resolve({ companyId: COMPANY_ID }) }

beforeEach(() => {
  vi.clearAllMocks()
  mockValidate.mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'CI key',
    scopes: ['invoices:read'],
    mode: 'live',
  })
})

describe('GET /api/v1/companies/:companyId/articles', () => {
  it('returns active articles with the documented projection', async () => {
    const client = makeSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      articles: { data: [SAMPLE_ARTICLE], error: null },
    })
    mockServiceClient.mockReturnValue(client)

    const res = await listArticles(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/articles`),
      routeParams,
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.articles).toHaveLength(1)
    expect(body.data.articles[0].housework_type).toBe('BYGG')
    // Default: inactive articles filtered out.
    expect(client.eqCalls).toContainEqual(['articles', 'active', true])
  })

  it('exposes the article currency so a caller can tell a non-SEK price apart', async () => {
    // price_excl_vat alone is ambiguous: without currency an agent copies a EUR
    // price onto a SEK invoice line with no FX conversion.
    const client = makeSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      articles: { data: [{ ...SAMPLE_ARTICLE, price_excl_vat: 95, currency: 'EUR' }], error: null },
    })
    mockServiceClient.mockReturnValue(client)

    const res = await listArticles(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/articles`),
      routeParams,
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.articles[0].currency).toBe('EUR')
    expect(body.data.articles[0].price_excl_vat).toBe(95)
  })

  it('includes inactive articles with ?include_inactive=true', async () => {
    const client = makeSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      articles: { data: [SAMPLE_ARTICLE, { ...SAMPLE_ARTICLE, id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', active: false }], error: null },
    })
    mockServiceClient.mockReturnValue(client)

    const res = await listArticles(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/articles?include_inactive=true`),
      routeParams,
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.articles).toHaveLength(2)
    expect(client.eqCalls).not.toContainEqual(['articles', 'active', true])
  })

  it('rejects a malformed include_inactive with 400 VALIDATION_ERROR', async () => {
    mockServiceClient.mockReturnValue(
      makeSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }),
    )

    const res = await listArticles(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/articles?include_inactive=1`),
      routeParams,
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
  })

  it('rejects keys without invoices:read scope (403)', async () => {
    mockValidate.mockResolvedValue({
      userId: 'user-1',
      companyId: COMPANY_ID,
      scopes: ['reports:read'],
      mode: 'live',
    })
    mockServiceClient.mockReturnValue(makeSupabase({}))

    const res = await listArticles(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/articles`),
      routeParams,
    )

    expect(res.status).toBe(403)
  })
})

describe('POST /api/v1/companies/:companyId/articles', () => {
  const OWNER = { data: { company_id: COMPANY_ID, role: 'owner' }, error: null }
  const NEW_ARTICLE = { name: 'Hemstädning', unit: 'tim', price_excl_vat: 400, housework_type: 'STAD' }

  beforeEach(() => {
    mockValidate.mockResolvedValue({
      userId: 'user-1',
      companyId: COMPANY_ID,
      apiKeyId: 'ak_1',
      apiKeyName: 'CI key',
      scopes: ['articles:write'],
      mode: 'live',
    })
  })

  function mount(tables: Parameters<typeof createTableMockSupabase>[0] = {}) {
    const { supabase, findCalls, payloads } = createTableMockSupabase({ company_members: OWNER, ...tables })
    mockServiceClient.mockReturnValue(supabase)
    return { findCalls, payloads }
  }

  async function post(body: unknown, options: { query?: string; headers?: Record<string, string> } = {}) {
    const res = await createArticle(
      new Request(`https://x.test/api/v1/companies/${COMPANY_ID}/articles${options.query ?? ''}`, {
        method: 'POST',
        headers: options.headers ?? {
          Authorization: 'Bearer test-fixture-not-a-real-key',
          'Content-Type': 'application/json',
          'Idempotency-Key': 'abcd1234-5555-4abc-8def-1234567890ab',
        },
        body: JSON.stringify(body),
      }),
      routeParams,
    )
    return { status: res.status, body: await res.json() }
  }

  it('creates the article with the register defaults and answers 201 with the fields the list answers', async () => {
    const stored = { ...SAMPLE_ARTICLE, name: 'Hemstädning', housework_type: 'STAD', price_excl_vat: 400 }
    const { payloads } = mount({ articles: { data: { ...stored, company_id: COMPANY_ID, user_id: 'user-1' } } })

    const { status, body } = await post(NEW_ARTICLE)

    expect(status).toBe(201)
    // company_id and user_id stay internal.
    expect(body.data).toEqual({ ...stored, handle: expect.stringMatching(/^art_/) })
    expect(payloads('articles', 'insert')).toEqual([
      expect.objectContaining({
        ...NEW_ARTICLE,
        type: 'tjanst',
        vat_rate: 25,
        currency: 'SEK',
        article_number: null,
        company_id: COMPANY_ID,
        user_id: 'user-1',
      }),
    ])
    expect(eventBus.emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'article.created' }))
  })

  it('answers the number assigned when the caller sent none', async () => {
    mount({
      articles: { data: { ...SAMPLE_ARTICLE, article_number: null } },
      'rpc:generate_article_number': { data: 'A-0002' },
    })

    const { status, body } = await post(NEW_ARTICLE)

    expect(status).toBe(201)
    expect(body.data.article_number).toBe('A-0002')
  })

  it('previews without writing on ?dry_run=true', async () => {
    const { findCalls } = mount()

    const { status, body } = await post(NEW_ARTICLE, { query: '?dry_run=true' })

    expect(status).toBe(200)
    expect(body.data.dry_run).toBe(true)
    expect(body.data.preview).toMatchObject({ ...NEW_ARTICLE, active: true, id: null, article_number: null, created_at: null })
    expect(findCalls('articles', 'insert')).toEqual([])
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('refuses a number another article has with 409', async () => {
    mount({ articles: { data: null, error: { code: '23505', message: 'duplicate key' } } })

    const { status, body } = await post({ ...NEW_ARTICLE, article_number: 'A-0001' })

    expect(status).toBe(409)
    expect(body.error.code).toBe('ARTICLE_DUPLICATE_NUMBER')
  })

  it('refuses a revenue account that is in neither the chart nor BAS with 400, before any write', async () => {
    const { findCalls } = mount({ chart_of_accounts: { data: null } })

    const { status, body } = await post({ ...NEW_ARTICLE, revenue_account: '3777' })

    expect(status).toBe(400)
    expect(body.error.code).toBe('ARTICLE_REVENUE_ACCOUNT_INVALID')
    expect(findCalls('articles', 'insert')).toEqual([])
  })

  it('names the account to activate when it is not in the chart', async () => {
    mount({ chart_of_accounts: { data: { account_class: 3, is_active: false } } })

    const { status, body } = await post({ ...NEW_ARTICLE, revenue_account: '3041' })

    expect(status).toBe(400)
    expect(body.error.code).toBe('ACCOUNTS_NOT_IN_CHART')
    expect(body.error.details.account_numbers).toEqual(['3041'])
  })

  it.each([
    ['no name', { price_excl_vat: 400 }],
    ['no price', { name: 'Hemstädning' }],
    ['a negative price', { name: 'Hemstädning', price_excl_vat: -1 }],
    ['an unknown housework type', { ...NEW_ARTICLE, housework_type: 'HOVERING' }],
    ['a revenue account outside classes 1-3', { ...NEW_ARTICLE, revenue_account: '5410' }],
  ])('refuses %s with 400', async (_what, sent) => {
    const { findCalls } = mount()
    const { status, body } = await post(sent)
    expect(status).toBe(400)
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(findCalls('articles', 'insert')).toEqual([])
  })

  it('refuses a call without an Idempotency-Key with 400', async () => {
    mount()
    const { status, body } = await post(NEW_ARTICLE, {
      headers: { Authorization: 'Bearer test-fixture-not-a-real-key', 'Content-Type': 'application/json' },
    })
    expect(status).toBe(400)
    expect(body.error.code).toBe('VALIDATION_ERROR')
  })

  it('answers 401 without a key', async () => {
    mount()
    const { status } = await post(NEW_ARTICLE, {
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'abcd1234-5555-4abc-8def-1234567890ab' },
    })
    expect(status).toBe(401)
  })

  it('answers 403 to a key that may only read', async () => {
    mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, scopes: ['invoices:read'], mode: 'live' })
    const { findCalls } = mount()
    const { status, body } = await post(NEW_ARTICLE)
    expect(status).toBe(403)
    expect(body.error.code).toBe('INSUFFICIENT_SCOPE')
    expect(findCalls('articles', 'insert')).toEqual([])
  })

  it('answers 404 to a key whose user is not a member of the company', async () => {
    mount({ company_members: { data: null } })
    expect((await post(NEW_ARTICLE)).status).toBe(404)
  })
})
