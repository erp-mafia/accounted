/**
 * Tests for POST /api/v1/companies/:companyId/articles/bulk-update. The
 * batch itself (order, a failed item, the summary) is lib/operations/v1-bulk.ts
 * and is tested with bulk-create; here it is which article an item names and
 * what of it changes.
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
import { toHandle } from '@/lib/handles'
import {
  articleId,
  articleRegister,
  articleRow,
  COMPANY_ID,
  keyWith,
  OTHER_COMPANY_ID,
  record,
  v1Request,
} from '../../__tests__/article-register'
import { POST as bulkUpdate } from '../route'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

/** Articles 1 to 3 are the company's (3 is inactive), 4 is another company's and has the number A-9. */
function mount() {
  const rows = [
    articleRow(1),
    articleRow(2),
    articleRow(3, { active: false }),
    articleRow(4, { company_id: OTHER_COMPANY_ID, article_number: 'A-9' }),
  ]
  const register = articleRegister(rows)
  mockServiceClient.mockReturnValue(register.supabase)
  return { ...register, rows }
}

async function send(request: Request) {
  const res = await bulkUpdate(request, { params: Promise.resolve({ companyId: COMPANY_ID }) })
  return { status: res.status, body: await res.json() }
}
const update = (articles: unknown, query = '') => send(v1Request('POST', `/bulk-update${query}`, { articles }))

beforeEach(() => {
  vi.clearAllMocks()
  mockValidate.mockResolvedValue(keyWith('articles:write'))
})

describe('POST /api/v1/companies/:companyId/articles/bulk-update', () => {
  it('changes each article, named by its number or its id, and answers each whole', async () => {
    const { rows } = mount()

    const { status, body } = await update([
      { article_number: 'A-1', price_excl_vat: 0.005 },
      { article_id: articleId(2), active: false },
    ])

    expect(status).toBe(200)
    expect(rows[0]).toMatchObject({ price_excl_vat: 0.005, active: true, article_number: 'A-1' })
    expect(rows[1]).toMatchObject({ price_excl_vat: 100, active: false, article_number: 'A-2' })
    expect(body.data).toEqual({
      results: [
        { ok: true, request_index: 0, data: record(rows[0]) },
        { ok: true, request_index: 1, data: record(rows[1]) },
      ],
      summary: { total: 2, succeeded: 2, failed: 0 },
    })
  })

  it('finds an inactive article by its number, so a product can be brought back', async () => {
    const { rows } = mount()
    await update([{ article_number: ' A-3 ', active: true }])
    expect(rows[2].active).toBe(true)
  })

  it('gives an article named by its id another number, one named by its number never', async () => {
    const { rows, payloads } = mount()
    await update([{ article_id: articleId(1), article_number: 'NY-1' }, { article_number: 'A-2', price_excl_vat: 5 }])
    expect(rows.map((row) => row.article_number)).toEqual(['NY-1', 'A-2', 'A-3', 'A-9'])
    expect(payloads('articles', 'update')).toEqual([{ article_number: 'NY-1' }, { price_excl_vat: 5 }])
  })

  it('refuses an article the company does not have on its own row, another company\'s too, and changes the rest', async () => {
    const { rows, findCalls } = mount()
    const theirs = { ...rows[3] }

    const { status, body } = await update([
      { article_number: 'A-9', price_excl_vat: 1 },
      { article_id: articleId(4), price_excl_vat: 1 },
      { article_number: 'A-1', price_excl_vat: 1 },
    ])

    expect(status).toBe(200)
    const notFound = { code: 'ARTICLE_NOT_FOUND', message: 'Article not found.' }
    expect(body.data.results.map((row: { ok: boolean; error?: unknown }) => row.error ?? row.ok)).toEqual([notFound, notFound, true])
    expect(body.data.summary).toEqual({ total: 3, succeeded: 1, failed: 2 })
    expect(rows[3]).toEqual(theirs)
    // Named in the lookup by number, in the refused change and in the change that went through with its own lookup.
    expect(findCalls('articles', 'eq').filter(([column]) => column === 'company_id')).toEqual(
      Array(4).fill(['company_id', COMPANY_ID]),
    )
  })

  it('refuses a taken number, and an item with nothing to change, as PATCH does', async () => {
    mount()
    const { body } = await update([{ article_id: articleId(1), article_number: 'A-2' }, { article_number: 'A-1' }])
    expect(body.data.results).toMatchObject([
      { ok: false, error: { code: 'ARTICLE_DUPLICATE_NUMBER', details: { articleNumber: 'A-2' } } },
      {
        ok: false,
        error: { code: 'VALIDATION_ERROR', details: { message: 'At least one field must be supplied for update.' } },
      },
    ])
  })

  it('applies two changes of one article in the order sent', async () => {
    const { rows } = mount()
    await update([{ article_number: 'A-1', price_excl_vat: 5 }, { article_number: 'A-1', price_excl_vat: 7 }])
    expect(rows[0].price_excl_vat).toBe(7)
  })

  it('takes a typed handle as article_id', async () => {
    const { rows } = mount()
    await update([{ article_id: toHandle('article', articleId(2)), price_excl_vat: 5 }])
    expect(rows[1].price_excl_vat).toBe(5)
  })

  it('answers what would change on ?dry_run=true, and writes nothing', async () => {
    const { rows, findCalls } = mount()
    const { status, body } = await update([{ article_number: 'A-1', price_excl_vat: 5 }, { article_number: 'A-9', price_excl_vat: 5 }], '?dry_run=true')
    expect(status).toBe(200)
    expect(body.data.dry_run).toBe(true)
    expect(body.data.preview.summary).toEqual({ total: 2, succeeded: 1, failed: 1 })
    expect(body.data.preview.results).toMatchObject([
      { ok: true, data: { preview: { id: articleId(1), price_excl_vat: 5, changes: { price_excl_vat: { from: 100, to: 5 } } } } },
      { ok: false, error: { code: 'ARTICLE_NOT_FOUND' } },
    ])
    expect(rows[0].price_excl_vat).toBe(100)
    expect(findCalls('articles', 'update')).toEqual([])
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it.each([
    ['names no article', { price_excl_vat: 5 }, 'articles.1.article_id'],
    ['names it with a blank number', { article_number: ' ', price_excl_vat: 5 }, 'articles.1.article_id'],
    ['calls the id id', { id: articleId(2), price_excl_vat: 5 }, 'articles.1.article_id'],
    ['sends an id that is no UUID', { article_id: 'A-2', price_excl_vat: 5 }, 'articles.1.article_id'],
    ['breaks the schema', { article_number: 'A-2', price_excl_vat: -5 }, 'articles.1.price_excl_vat'],
  ])('refuses the whole call with 400, before any change, when an item %s', async (_what, item, field) => {
    const { findCalls } = mount()
    const { status, body } = await update([{ article_number: 'A-1', price_excl_vat: 5 }, item])
    expect(status).toBe(400)
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(JSON.stringify(body.error.details)).toContain(field)
    expect(findCalls('articles', 'select')).toEqual([])
  })

  it('takes 50 articles and refuses 51', async () => {
    mount()
    const items = (n: number) => Array.from({ length: n }, () => ({ article_number: 'A-1', price_excl_vat: 5 }))
    expect((await update(items(50))).body.data.summary).toEqual({ total: 50, succeeded: 50, failed: 0 })
    expect((await update(items(51))).status).toBe(400)
    expect((await update([])).status).toBe(400)
  })

  it('answers 401 without a key, 403 without articles:write and 400 without an Idempotency-Key', async () => {
    const { findCalls } = mount()
    const body = { articles: [{ article_number: 'A-1', price_excl_vat: 5 }] }
    expect((await send(v1Request('POST', '/bulk-update', body, 'Authorization'))).status).toBe(401)
    expect((await send(v1Request('POST', '/bulk-update', body, 'Idempotency-Key'))).status).toBe(400)
    mockValidate.mockResolvedValue(keyWith('articles:read', 'invoices:write'))
    expect((await send(v1Request('POST', '/bulk-update', body))).status).toBe(403)
    expect(findCalls('articles', 'update')).toEqual([])
  })
})
