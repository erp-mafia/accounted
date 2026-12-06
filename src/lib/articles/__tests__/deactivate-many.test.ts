/**
 * deactivateArticles (../deactivate-many.ts): many articles set inactive under
 * one approval, each through updateArticle (../article-commands.ts) and each
 * answered on its own row.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { createLogger } from '@/lib/logger'
import { eventBus } from '@/lib/events/bus'
import type { OperationContext } from '@/lib/operations/types'
import { deactivateArticles } from '../deactivate-many'

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ACTIVE = '11111111-1111-4111-8111-111111111111'
const INACTIVE = '22222222-2222-4222-8222-222222222222'
const FOREIGN = '33333333-3333-4333-8333-333333333333'

const ARTICLES = [
  { id: ACTIVE, name: 'Konsulttimme', article_number: '1001', active: true },
  { id: INACTIVE, name: 'Resetid', article_number: '1002', active: false },
]

type Call = { method: string; args: unknown[] }
const idOf = (calls: Call[]) => calls.find((c) => c.method === 'eq' && c.args[0] === 'id')?.args[1]

function setup() {
  const mock = createTableMockSupabase()
  mock.setTable('articles', (calls) => {
    if (calls.some((c) => c.method === 'update')) {
      const article = ARTICLES.find((a) => a.id === idOf(calls))
      return article ? { data: { ...article, active: false } } : { data: null }
    }
    const ids = (calls.find((c) => c.method === 'in')?.args[1] ?? []) as string[]
    return { data: ARTICLES.filter((article) => ids.includes(article.id)) }
  })
  const ctx: OperationContext = { supabase: mock.supabase as never, companyId: COMPANY_ID, userId: 'user-1', log: createLogger('test') }
  return { ...mock, ctx }
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
})

describe('deactivateArticles: dry run', () => {
  it('names the articles that will be deactivated, answers the others on their rows, and writes nothing', async () => {
    const { ctx, findCall, findCalls } = setup()

    const outcome = await deactivateArticles(ctx, [ACTIVE, INACTIVE, FOREIGN], { dryRun: true })

    expect(outcome).toEqual({
      ok: true,
      dryRun: true,
      preview: {
        deactivate_count: 1,
        skip_count: 2,
        article_names: ['Konsulttimme'],
        articles: [
          { article_id: ACTIVE, name: 'Konsulttimme', article_number: '1001', outcome: 'deactivate', code: null },
          { article_id: INACTIVE, name: 'Resetid', article_number: '1002', outcome: 'already_inactive', code: null },
          { article_id: FOREIGN, name: null, article_number: null, outcome: 'refused', code: 'ARTICLE_NOT_FOUND' },
        ],
      },
    })
    expect(findCall('articles', 'update')).toBeUndefined()
    expect(findCalls('articles', 'eq')).toContainEqual(['company_id', COMPANY_ID])
  })

  it('answers ARTICLE_NOT_FOUND for a single id that is not the company\'s', async () => {
    const { ctx } = setup()

    const outcome = await deactivateArticles(ctx, [FOREIGN], { dryRun: true })

    expect(outcome).toEqual({ ok: false, code: 'ARTICLE_NOT_FOUND', details: { article_id: FOREIGN } })
  })

  it('refuses with ARTICLES_NONE_TO_DEACTIVATE and every row when no article would change', async () => {
    const { ctx } = setup()

    const outcome = await deactivateArticles(ctx, [INACTIVE], { dryRun: true })

    expect(outcome).toMatchObject({
      ok: false,
      code: 'ARTICLES_NONE_TO_DEACTIVATE',
      details: { articles: [{ article_id: INACTIVE, outcome: 'already_inactive' }] },
    })
  })
})

describe('deactivateArticles: commit', () => {
  it('sets each active article inactive through updateArticle and answers each on its row', async () => {
    const { ctx, findCalls } = setup()
    const updated: string[] = []
    eventBus.on('article.updated', (payload) => {
      updated.push(payload.article.id)
    })

    const outcome = await deactivateArticles(ctx, [ACTIVE, INACTIVE], { dryRun: false })

    expect(outcome).toEqual({
      ok: true,
      data: {
        deactivated_count: 1,
        skipped_count: 1,
        articles: [
          { article_id: ACTIVE, name: 'Konsulttimme', article_number: '1001', outcome: 'deactivated', code: null },
          { article_id: INACTIVE, name: 'Resetid', article_number: '1002', outcome: 'already_inactive', code: null },
        ],
      },
    })
    expect(findCalls('articles', 'update')).toEqual([[{ active: false }]])
    expect(updated).toEqual([ACTIVE])
  })

  it('answers a row failed when the write fails, and fails the call when nothing changed', async () => {
    const { ctx, setTable } = setup()
    const error = { code: '57014', message: 'canceling statement due to statement timeout' }
    setTable('articles', (calls) =>
      calls.some((c) => c.method === 'update') ? { error } : { data: [ARTICLES[0]] },
    )

    const outcome = await deactivateArticles(ctx, [ACTIVE], { dryRun: false })

    expect(outcome).toEqual({ ok: false, code: 'UNKNOWN_ERROR', error })
  })
})
