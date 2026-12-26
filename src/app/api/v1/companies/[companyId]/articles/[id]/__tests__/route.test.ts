/**
 * Tests for GET and PATCH /api/v1/companies/:companyId/articles/:id.
 *
 * That the PATCH writes the row the dashboard writes, and refuses what it
 * refuses: src/app/api/articles/__tests__/article-doors.parity.test.ts.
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
import {
  answered,
  articleId,
  articleRegister,
  articleRow,
  COMPANY_ID,
  keyWith,
  NOW,
  OTHER_COMPANY_ID,
  record,
  v1Request,
} from '../../__tests__/article-register'
import { GET as getArticle, PATCH as patchArticle } from '../route'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

const params = (id: string) => ({ params: Promise.resolve({ companyId: COMPANY_ID, id }) })

/** Articles 1 and 2 are the company's (2 is inactive), 3 is another company's. */
function mount(tables: Parameters<typeof articleRegister>[1] = {}) {
  const rows = [
    articleRow(1, { name: 'Takarbete', price_excl_vat: 850, notes: 'Per timme' }),
    articleRow(2, { active: false }),
    articleRow(3, { company_id: OTHER_COMPANY_ID }),
  ]
  const register = articleRegister(rows, tables)
  mockServiceClient.mockReturnValue(register.supabase)
  return { ...register, rows }
}

beforeEach(() => {
  vi.clearAllMocks()
  mockValidate.mockResolvedValue(keyWith('articles:read', 'articles:write'))
})

describe('GET /api/v1/companies/:companyId/articles/:id', () => {
  async function get(id: string) {
    const res = await getArticle(v1Request('GET', `/${id}`), params(id))
    return { status: res.status, body: await res.json() }
  }

  it('answers the article with the fields of the list', async () => {
    const { rows } = mount()
    const { status, body } = await get(articleId(1))
    expect(status).toBe(200)
    expect(body.data).toEqual(answered(rows[0]))
  })

  it('answers an inactive article too', async () => {
    mount()
    expect((await get(articleId(2))).body.data).toMatchObject({ id: articleId(2), active: false })
  })

  it('answers 404 for an unknown article and for another company\'s alike, asking for this company\'s only', async () => {
    const { findCalls } = mount()
    for (const id of [articleId(3), articleId(99)]) {
      const { status, body } = await get(id)
      expect(status).toBe(404)
      expect(body.error.code).toBe('ARTICLE_NOT_FOUND')
      expect(JSON.stringify(body)).not.toContain('Artikel 3')
    }
    expect(findCalls('articles', 'eq')).toEqual([
      ['company_id', COMPANY_ID],
      ['id', articleId(3)],
      ['company_id', COMPANY_ID],
      ['id', articleId(99)],
    ])
  })

  it('answers 400 for an id that is no UUID, before it reaches the database', async () => {
    const { findCalls } = mount()
    const { status, body } = await get('A-0001')
    expect(status).toBe(400)
    expect(body.error).toMatchObject({ code: 'VALIDATION_ERROR', details: { field: 'id' } })
    expect(findCalls('articles', 'select')).toEqual([])
  })

  it.each([['articles:read'], ['invoices:read']])('opens for a key with only %s', async (scope) => {
    mockValidate.mockResolvedValue(keyWith(scope))
    mount()
    expect((await get(articleId(1))).status).toBe(200)
  })

  it('answers 403 to a key with neither, and 401 without a key', async () => {
    mockValidate.mockResolvedValue(keyWith('customers:read'))
    mount()
    expect((await get(articleId(1))).status).toBe(403)
    const res = await getArticle(v1Request('GET', `/${articleId(1)}`, undefined, 'Authorization'), params(articleId(1)))
    expect(res.status).toBe(401)
  })

  it('answers 500 when the read fails, never 404', async () => {
    mount({ articles: { data: null, error: { code: '42703', message: 'no such column' } } })
    expect((await get(articleId(1))).status).toBe(500)
  })
})

describe('PATCH /api/v1/companies/:companyId/articles/:id', () => {
  async function send(id: string, request: Request) {
    const res = await patchArticle(request, params(id))
    return { status: res.status, headers: res.headers, body: await res.json() }
  }
  const patch = (id: string, body: unknown, query = '') => send(id, v1Request('PATCH', `/${id}${query}`, body))

  it('changes the fields sent and answers the whole article, as the list does', async () => {
    const { rows, payloads } = mount()
    const before = { ...rows[0] }

    const { status, body } = await patch(articleId(1), { price_excl_vat: 895, notes: '' })

    expect(status).toBe(200)
    expect(body.data).toEqual(answered({ ...before, price_excl_vat: 895, notes: null, updated_at: NOW }))
    expect(payloads('articles', 'update')).toEqual([{ price_excl_vat: 895, notes: null }])
    expect(eventBus.emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'article.updated' }))
  })

  it.each([[0.005], [1.005], [12.3456], [0], [1234567.89]])('keeps the decimals of a price as sent: %s', async (price) => {
    const { rows } = mount()
    const { body } = await patch(articleId(1), { price_excl_vat: price })
    expect(body.data.price_excl_vat).toBe(price)
    expect(rows[0].price_excl_vat).toBe(price)
  })

  it('takes an article out of use and brings it back', async () => {
    const { rows } = mount()
    expect((await patch(articleId(1), { active: false })).body.data.active).toBe(false)
    expect(rows[0].active).toBe(false)
    // An inactive article is still changed by its id.
    expect((await patch(articleId(1), { active: true })).body.data.active).toBe(true)
    expect(rows[0].active).toBe(true)
  })

  it('answers 404 for another company\'s article and leaves it as it was', async () => {
    const { rows, findCalls } = mount()
    const theirs = { ...rows[2] }

    const { status, body } = await patch(articleId(3), { price_excl_vat: 1 })

    expect(status).toBe(404)
    expect(body.error.code).toBe('ARTICLE_NOT_FOUND')
    expect(rows[2]).toEqual(theirs)
    expect(findCalls('articles', 'eq')).toContainEqual(['company_id', COMPANY_ID])
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('answers 409 for a number another article of the company has, and writes nothing', async () => {
    const { rows } = mount()
    const { status, body } = await patch(articleId(1), { article_number: 'A-2', price_excl_vat: 1 })
    expect(status).toBe(409)
    expect(body.error).toMatchObject({ code: 'ARTICLE_DUPLICATE_NUMBER', details: { articleNumber: 'A-2' } })
    expect(rows[0]).toMatchObject({ article_number: 'A-1', price_excl_vat: 850 })
  })

  it('takes a number only another company uses', async () => {
    const { rows } = mount()
    expect((await patch(articleId(1), { article_number: 'A-3' })).status).toBe(200)
    expect(rows[0].article_number).toBe('A-3')
  })

  it.each([
    ['nothing', {}],
    ['only a field we do not know', { price: 895 }],
  ])('answers 400 for a body with %s: the article is there, there is nothing to change', async (_what, sent) => {
    const { findCalls } = mount()
    const { status, body } = await patch(articleId(1), sent)
    expect(status).toBe(400)
    expect(body.error).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { field: 'body', message: 'At least one field must be supplied for update.' },
    })
    expect(findCalls('articles', 'update')).toEqual([])
  })

  it.each([
    ['a negative price', { price_excl_vat: -1 }],
    ['a price as text', { price_excl_vat: '895' }],
    ['an empty name', { name: ' ' }],
    ['an unknown housework type', { housework_type: 'HOVERING' }],
    ['active as text', { active: 'no' }],
  ])('answers 400 for %s', async (_what, sent) => {
    const { findCalls } = mount()
    const { status, body } = await patch(articleId(1), sent)
    expect(status).toBe(400)
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(findCalls('articles', 'update')).toEqual([])
  })

  it('answers 400 for a malformed id and a body that is no JSON', async () => {
    mount()
    expect((await patch('A-0001', { price_excl_vat: 1 })).body.error.details.field).toBe('id')
    const cutOff = new Request(v1Request('PATCH', `/${articleId(1)}`), { body: '{"price_excl_vat":' })
    expect((await send(articleId(1), cutOff)).status).toBe(400)
  })

  it('checks a revenue account against the chart, before any write', async () => {
    const { findCalls } = mount({ chart_of_accounts: { data: { account_class: 3, is_active: false } } })
    const { status, body } = await patch(articleId(1), { revenue_account: '3041' })
    expect(status).toBe(400)
    expect(body.error).toMatchObject({ code: 'ACCOUNTS_NOT_IN_CHART', details: { account_numbers: ['3041'] } })
    expect(findCalls('articles', 'update')).toEqual([])
  })

  describe('?dry_run=true', () => {
    it('answers the article as it would be and what would change, and writes nothing', async () => {
      const { rows, findCalls } = mount()
      const before = { ...rows[0] }

      const { status, headers, body } = await patch(
        articleId(1),
        { price_excl_vat: 895, name: 'Takarbete', notes: null },
        '?dry_run=true',
      )

      expect(status).toBe(200)
      expect(headers.get('X-Dry-Run')).toBe('true')
      expect(body.data).toEqual({
        dry_run: true,
        preview: {
          ...record(before),
          price_excl_vat: 895,
          notes: null,
          // The name is sent and stays what it was: no change.
          changes: { price_excl_vat: { from: 850, to: 895 }, notes: { from: 'Per timme', to: null } },
        },
      })
      expect(rows[0]).toEqual(before)
      expect(findCalls('articles', 'update')).toEqual([])
      expect(eventBus.emit).not.toHaveBeenCalled()
    })

    it('answers 404 for another company\'s article, and never what it holds', async () => {
      mount()
      const { status, body } = await patch(articleId(3), { price_excl_vat: 1 }, '?dry_run=true')
      expect(status).toBe(404)
      expect(JSON.stringify(body)).not.toContain('Artikel 3')
    })
  })

  it('answers 400 without an Idempotency-Key', async () => {
    const { findCalls } = mount()
    const request = v1Request('PATCH', `/${articleId(1)}`, { price_excl_vat: 1 }, 'Idempotency-Key')
    expect((await send(articleId(1), request)).status).toBe(400)
    expect(findCalls('articles', 'update')).toEqual([])
  })

  it.each([['articles:read'], ['invoices:write']])('answers 403 to a key with %s', async (scope) => {
    mockValidate.mockResolvedValue(keyWith(scope))
    const { findCalls } = mount()
    const { status, body } = await patch(articleId(1), { price_excl_vat: 1 })
    expect(status).toBe(403)
    expect(body.error.code).toBe('INSUFFICIENT_SCOPE')
    expect(findCalls('articles', 'update')).toEqual([])
  })

  it('answers 401 without a key and 404 to one whose user is not a member', async () => {
    mount()
    const request = v1Request('PATCH', `/${articleId(1)}`, { price_excl_vat: 1 }, 'Authorization')
    expect((await send(articleId(1), request)).status).toBe(401)
    mount({ company_members: { data: null } })
    expect((await patch(articleId(1), { price_excl_vat: 1 })).status).toBe(404)
  })
})
