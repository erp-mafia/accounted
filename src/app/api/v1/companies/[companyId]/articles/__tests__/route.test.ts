/**
 * Tests for GET (#895) and POST /api/v1/companies/:companyId/articles.
 *
 * The walk over the pages and the change feed that every v1 list shares is in
 * ../../__tests__/cursor-pagination.test.ts.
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
import { PAGE_SIZE } from '@/lib/supabase/fetch-all'
import { createTableMockSupabase } from '@/tests/helpers'
import { GET as listArticles, POST as createArticle } from '../route'
import {
  answered,
  articleId,
  articleRegister,
  articleRow,
  COMPANY_ID,
  keyWith,
  OTHER_COMPANY_ID,
  v1Request,
  type ArticleRow,
} from './article-register'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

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

const routeParams = { params: Promise.resolve({ companyId: COMPANY_ID }) }

beforeEach(() => {
  vi.clearAllMocks()
  mockValidate.mockResolvedValue(keyWith('articles:read'))
})

describe('GET /api/v1/companies/:companyId/articles', () => {
  function mount(rows: ArticleRow[]) {
    const register = articleRegister(rows)
    mockServiceClient.mockReturnValue(register.supabase)
    return register
  }

  async function list(query = '') {
    const res = await listArticles(v1Request('GET', query), routeParams)
    const body = await res.json()
    const articles = (body.data?.articles ?? []) as Array<Record<string, unknown>>
    return { status: res.status, body, articles, ids: articles.map((article) => article.id) }
  }

  it('answers every active article by name in one answer, with the documented fields', async () => {
    const rows = [
      articleRow(1, { name: 'Skruv' }),
      articleRow(2, { name: 'Bräda', housework_type: 'BYGG' }),
      articleRow(3, { name: 'Lampa', active: false }),
    ]
    mount(rows)

    const { status, body, articles } = await list()

    expect(status).toBe(200)
    expect(articles).toEqual([answered(rows[1]), answered(rows[0])])
    // Not a page: no cursor to follow.
    expect(body.meta.next_cursor).toBeUndefined()
  })

  it('exposes the article currency so a caller can tell a non-SEK price apart', async () => {
    // price_excl_vat alone is ambiguous: without currency an agent copies a EUR
    // price onto a SEK invoice line with no FX conversion.
    mount([articleRow(1, { price_excl_vat: 95, currency: 'EUR' })])
    expect((await list()).articles[0]).toMatchObject({ currency: 'EUR', price_excl_vat: 95 })
  })

  it('includes inactive articles with ?include_inactive=true', async () => {
    mount([articleRow(1), articleRow(2, { active: false })])
    expect((await list()).ids).toEqual([articleId(1)])
    expect((await list('?include_inactive=true')).ids).toEqual([articleId(1), articleId(2)])
  })

  it('never answers another company\'s article, whatever is asked for', async () => {
    const theirs = { company_id: OTHER_COMPANY_ID, article_number: 'A-1', ean: '7310865004703' }
    const { findCalls } = mount([articleRow(1, { ean: '7310865004703' }), articleRow(2, theirs)])
    const queries = [
      '',
      '?article_number=A-1',
      '?ean=7310865004703',
      '?search=artikel',
      '?updated_since=2026-01-01T00:00:00Z',
      '?limit=10',
      '?limit=10&updated_since=2026-01-01T00:00:00Z',
    ]
    for (const query of queries) expect((await list(query)).ids, query).toEqual([articleId(1)])
    // Named in every statement: the service role reads past RLS.
    expect(findCalls('articles', 'eq').filter(([column]) => column === 'company_id')).toEqual(
      queries.map(() => ['company_id', COMPANY_ID]),
    )
  })

  describe('finding articles', () => {
    const rows = () => [
      articleRow(1, { article_number: 'A-1', ean: '7310865004703' }),
      articleRow(2, { article_number: 'A-10', ean: '7310865004703' }),
      articleRow(3, { article_number: 'a-1' }),
      articleRow(4, { article_number: 'A-4', ean: '7310865004703', active: false }),
    ]

    it('by exactly its number', async () => {
      mount(rows())
      expect((await list('?article_number=A-1')).ids).toEqual([articleId(1)])
      expect((await list('?article_number=%20A-10%20')).ids).toEqual([articleId(2)])
      expect((await list('?article_number=A-9')).ids).toEqual([])
    })

    it('by exactly its EAN, inactive articles only when asked for', async () => {
      mount(rows())
      expect((await list('?ean=7310865004703')).ids).toEqual([articleId(1), articleId(2)])
      expect((await list('?ean=7310865004703&include_inactive=true')).ids).toEqual([1, 2, 4].map(articleId))
      expect((await list('?ean=731086500470')).ids).toEqual([])
    })

    it('by everything sent at once', async () => {
      mount(rows())
      expect((await list('?ean=7310865004703&article_number=A-10')).ids).toEqual([articleId(2)])
      expect((await list('?ean=7310865004703&article_number=a-1')).ids).toEqual([])
    })

    // What PostgREST makes of the filter: tests/tool-pg/article-search.tool.test.ts.
    it('by text in the name, the number or the EAN, sent as text and never as filter syntax', async () => {
      const { findCalls } = mount(rows())
      await list(`?search=${encodeURIComponent(' Skruv 5,5 (50%) "blank" ')}`)
      const text = '"***=Skruv 5,5 (50%) \\"blank\\""'
      expect(findCalls('articles', 'or')).toEqual([
        [`name.imatch.${text},article_number.imatch.${text},ean.imatch.${text}`],
      ])
    })

    it.each([
      ['article_number=', 'an empty number would answer the whole register'],
      ['article_number=%20', 'a blank number too'],
      ['ean=', 'an empty EAN'],
      ['search=', 'an empty search'],
      [`article_number=${'9'.repeat(65)}`, 'a number no article can have'],
      [`ean=${'9'.repeat(33)}`, 'an EAN no article can have'],
      [`search=${'a'.repeat(201)}`, 'a search past 200 characters'],
      ['updated_since=', 'a lost watermark'],
      ['updated_since=2026-02-30T00:00:00Z', 'a day that does not exist'],
      ['include_inactive=1', 'a malformed include_inactive'],
    ])('refuses ?%s with 400: %s', async (query) => {
      const { findCalls } = mount(rows())
      const { status, body } = await list(`?${query}`)
      expect(status).toBe(400)
      expect(body.error.code).toBe('VALIDATION_ERROR')
      expect(findCalls('articles', 'select')).toEqual([])
    })
  })

  describe('pages', () => {
    it('come only when limit or cursor is sent', async () => {
      mount([articleRow(1), articleRow(2), articleRow(3)])
      const first = await list('?limit=2')
      expect(first.ids).toEqual([articleId(1), articleId(2)])
      const second = await list(`?cursor=${first.body.meta.next_cursor}`)
      expect(second.ids).toEqual([articleId(3)])
      expect(second.body.meta.next_cursor).toBeUndefined()
    })

    it('keep the filters', async () => {
      mount([1, 2, 3, 4].map((n) => articleRow(n, { ean: n === 2 ? null : '7310865004703' })))
      const first = await list('?limit=2&ean=7310865004703')
      expect(first.ids).toEqual([articleId(1), articleId(3)])
      const second = await list(`?limit=2&ean=7310865004703&cursor=${first.body.meta.next_cursor}`)
      expect(second.ids).toEqual([articleId(4)])
    })
  })

  describe('?updated_since without a page', () => {
    const SINCE = '?updated_since=2026-05-02T00:00:00Z'
    const changed = (n: number) => articleRow(n, { updated_at: new Date(Date.UTC(2026, 4, 2) + n * 1000).toISOString() })

    it('answers every change in one answer, the oldest first', async () => {
      mount([articleRow(1), changed(3), changed(2), { ...changed(4), active: false }])
      const { ids, body } = await list(SINCE)
      expect(ids).toEqual([articleId(2), articleId(3)])
      expect(body.meta.next_cursor).toBeUndefined()
      // Deactivating is a change: a copy of the register learns it by asking for inactive articles too.
      expect((await list(`${SINCE}&include_inactive=true`)).ids).toEqual([2, 3, 4].map(articleId))
    })

    it('misses no article when one changes between two reads of a long answer, and answers it once', async () => {
      const rows = Array.from({ length: PAGE_SIZE + 5 }, (_, i) => changed(i + 1))
      const { supabase } = mount(rows)
      const from = supabase.from.getMockImplementation()!
      let reads = 0
      supabase.from.mockImplementation((table: string) => {
        // Just before the second read, an article of the first is changed again.
        // It leaves its place, and by offset the next article would have moved into the part already read.
        if (table === 'articles' && ++reads === 2) {
          Object.assign(rows[0], { price_excl_vat: 7, updated_at: '2026-05-03T00:00:00.000Z' })
        }
        return from(table)
      })

      const { articles, ids } = await list(SINCE)

      expect(reads).toBe(2)
      expect(ids).toEqual([...rows.slice(1), rows[0]].map((row) => row.id))
      expect(articles.at(-1)).toMatchObject({ id: rows[0].id, price_excl_vat: 7 })
    })
  })

  describe('the key', () => {
    it.each([['articles:read'], ['invoices:read']])('one with only %s reads the register', async (scope) => {
      mockValidate.mockResolvedValue(keyWith(scope))
      mount([articleRow(1)])
      expect((await list()).ids).toEqual([articleId(1)])
    })

    it('one with neither scope is refused with 403', async () => {
      mockValidate.mockResolvedValue(keyWith('reports:read', 'articles:write'))
      const { findCalls } = mount([articleRow(1)])
      const { status, body } = await list()
      expect(status).toBe(403)
      expect(body.error).toMatchObject({ code: 'INSUFFICIENT_SCOPE', details: { required_scope: 'articles:read' } })
      expect(findCalls('articles', 'select')).toEqual([])
    })

    it('no key is 401', async () => {
      mount([articleRow(1)])
      const res = await listArticles(v1Request('GET', '', undefined, 'Authorization'), routeParams)
      expect(res.status).toBe(401)
    })
  })

  it('answers 500, not an empty register, when the read fails', async () => {
    mockServiceClient.mockReturnValue(
      articleRegister([], { articles: { data: null, error: { code: '42703', message: 'no such column' } } }).supabase,
    )
    for (const query of ['', '?limit=10', '?updated_since=2026-01-01T00:00:00Z']) {
      expect((await list(query)).status, query).toBe(500)
    }
  })
})

describe('POST /api/v1/companies/:companyId/articles', () => {
  const OWNER = { data: { company_id: COMPANY_ID, role: 'owner' }, error: null }
  const NEW_ARTICLE = { name: 'Hemstädning', unit: 'tim', price_excl_vat: 400, housework_type: 'STAD' }

  beforeEach(() => {
    mockValidate.mockResolvedValue(keyWith('articles:write'))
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
