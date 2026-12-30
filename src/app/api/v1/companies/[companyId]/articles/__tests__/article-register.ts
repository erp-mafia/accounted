/**
 * An article register for the article route tests: rows of two companies that
 * every statement really filters, changes and adds to. A route that forgets
 * its company filter reads or changes the other company's row here, as it
 * would in the database (v1 runs on the service role, where no RLS applies).
 *
 * It keeps what the table itself keeps: one article number once per company
 * (uq_articles_company_number) and updated_at on every change. A read answers
 * the columns it names.
 */
import { expect } from 'vitest'
import { createRowsMockSupabase, createTableMockSupabase, type TableMockResolver } from '@/tests/helpers'

export const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
export const OTHER_COMPANY_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

export type ArticleRow = Record<string, unknown> & { id: string; company_id: string }

/** A UUID that sorts by its number. */
export const articleId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

/** Article number `n` of the company, created and last changed in the order of `n`. */
export function articleRow(n: number, over: Partial<ArticleRow> = {}): ArticleRow {
  const at = `2026-05-01T09:${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}.000Z`
  return {
    id: articleId(n),
    company_id: COMPANY_ID,
    user_id: 'user-1',
    article_number: `A-${n}`,
    name: `Artikel ${n}`,
    name_en: null,
    type: 'vara',
    unit: 'st',
    price_excl_vat: 100,
    currency: 'SEK',
    vat_rate: 25,
    revenue_account: null,
    cost_price: null,
    ean: null,
    housework_type: null,
    notes: null,
    active: true,
    created_at: at,
    updated_at: at,
    ...over,
  }
}

/** The record the API answers for a row: everything but the internal scoping. */
export function record(row: ArticleRow): Record<string, unknown> {
  const { company_id: _company, user_id: _user, ...fields } = row
  return fields
}

/** The record where it is the answer itself or a row of the list: with its typed handle. */
export const answered = (row: ArticleRow) => ({ ...record(row), handle: expect.stringMatching(/^art_/) })

/** When the register writes. */
export const NOW = '2026-06-01T12:00:00.000Z'

/** A client over `rows` (changed in place) and, unless given, one owner membership and an empty chart. */
export function articleRegister(rows: ArticleRow[], tables: Parameters<typeof createTableMockSupabase>[0] = {}) {
  const reads = createRowsMockSupabase({ articles: rows }).supabase

  const articles: TableMockResolver = (chain) => {
    const write = chain.find(({ method }) => method === 'insert' || method === 'update')
    if (!write) {
      type Query = Record<string, (...args: unknown[]) => Query> & PromiseLike<{ data: ArticleRow | ArticleRow[] | null }>
      const query = chain.reduce((q, { method, args }) => q[method](...args), reads.from('articles') as Query)
      const columns = String(chain.find(({ method }) => method === 'select')?.args[0]).split(', ')
      const cut = (row: ArticleRow) => Object.fromEntries(columns.map((column) => [column, row[column]]))
      return Promise.resolve(query).then(({ data }) => ({ data: Array.isArray(data) ? data.map(cut) : data && cut(data) }))
    }
    const set = write.args[0] as Partial<ArticleRow>
    const filters = chain.filter(({ method }) => method === 'eq').map(({ args }) => args as [string, unknown])
    const row =
      write.method === 'insert'
        ? articleRow(900 + rows.length, { created_at: NOW })
        : rows.find((candidate) => filters.every(([column, value]) => candidate[column] === value))
    if (!row) return { error: { code: 'PGRST116', message: 'no rows' } }
    const company = set.company_id ?? row.company_id
    const taken = rows.some(
      (other) => other !== row && other.company_id === company && other.article_number === set.article_number,
    )
    if (set.article_number && taken) return { error: { code: '23505', message: 'duplicate key' } }
    Object.assign(row, set, { updated_at: NOW })
    if (write.method === 'insert') rows.push(row)
    return { data: { ...row } }
  }

  return createTableMockSupabase({
    company_members: { data: { company_id: COMPANY_ID, role: 'owner' } },
    chart_of_accounts: { data: null },
    articles,
    ...tables,
  })
}

/** A call to a v1 article route with a key and, for a write, an Idempotency-Key; `without` leaves a header out. */
export function v1Request(method: string, path: string, body?: unknown, without?: 'Authorization' | 'Idempotency-Key'): Request {
  const request = new Request(`https://x.test/api/v1/companies/${COMPANY_ID}/articles${path}`, {
    method,
    headers: {
      Authorization: 'Bearer test-fixture-not-a-real-key',
      'Content-Type': 'application/json',
      ...(method === 'GET' ? {} : { 'Idempotency-Key': 'abcd1234-5555-4abc-8def-1234567890ab' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  if (without) request.headers.delete(without)
  return request
}

/** What validateApiKey answers for a key with these scopes. */
export function keyWith(...scopes: string[]) {
  return { userId: 'user-1', companyId: COMPANY_ID, apiKeyId: 'ak_1', apiKeyName: 'CI key', scopes, mode: 'live' }
}
