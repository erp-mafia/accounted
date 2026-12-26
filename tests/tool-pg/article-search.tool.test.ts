/**
 * Finding articles over a real PostgREST (lib/articles/article-record.ts).
 *
 * The search term goes inside an `or=(...)`, where a comma, a parenthesis, a
 * quote and a backslash are PostgREST's own grammar, and on to Postgres as a
 * pattern, where other characters match anything. Article names hold all of
 * them ("Skruv 5,5 mm (blank)", "Låda 40*30"), and a mocked client accepts any
 * string. Here every such article has a neighbour that differs by that
 * character only.
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { listAllArticles, listArticlePage, updateArticleRecordByNumber } from '@/lib/articles/article-record'
import { createLogger } from '@/lib/logger'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

/** [article number, name, EAN] */
const ARTICLES = [
  ['S-5,5', 'Skruv 5,5 mm (blank)', '7310000000011'],
  ['S-55', 'Skruv 55 mm blank', '7310000000028'],
  ['P-1/2"', 'Plåt 1/2" galv', null],
  ['P-1/2', 'Plåt 1/2 galv', null],
  ['R_1', 'Rulle 50% bomull', null],
  ['RX1', 'Rulle 50 bomull', null],
  ['B\\1', 'Beslag A\\B', null],
  ['B1', 'Beslag AB', null],
  ['L-4*3', 'Låda 40*30', null],
  ['L-4x3', 'Låda 40x30', null],
] as const

const supabase = createToolPgClient()
const EVERYTHING = { includeInactive: false }

describe('finding articles over a real PostgREST', () => {
  let companyId: string
  let userId: string

  beforeAll(async () => {
    const seed = await seedCompany()
    const other = await seedCompany()
    companyId = seed.companyId
    userId = seed.userId
    // The other company has the same articles: every answer below would hold them twice without the company filter.
    for (const owner of [seed, other]) {
      await getPool().query(
        `INSERT INTO public.articles (company_id, user_id, article_number, name, ean)
         SELECT $1, $2, a.number, a.name, a.ean FROM unnest($3::text[], $4::text[], $5::text[]) AS a(number, name, ean)`,
        [owner.companyId, owner.userId, ARTICLES.map((a) => a[0]), ARTICLES.map((a) => a[1]), ARTICLES.map((a) => a[2])],
      )
    }
  })

  const numbers = async (filters: { articleNumber?: string; ean?: string; search?: string }) =>
    (await listAllArticles(supabase, companyId, { ...EVERYTHING, ...filters }, null)).map((a) => a.article_number)

  it.each([
    ['skruv', ['S-5,5', 'S-55']],
    ['5,5 mm (BLANK)', ['S-5,5']],
    ['(blank)', ['S-5,5']],
    ['1/2"', ['P-1/2"']],
    ['50%', ['R_1']],
    ['R_', ['R_1']],
    ['A\\B', ['B\\1']],
    ['b\\', ['B\\1']],
    ['LÅDA 40*30', ['L-4*3']],
    ['4*3', ['L-4*3']],
    ['.*', []],
    ['7310000000028', ['S-55']],
    ['S-55', ['S-55']],
    ['"),company_id.neq.x,name.imatch.("', []],
  ])('searches for %s as text, in the name, the number and the EAN', async (search, found) => {
    expect(await numbers({ search })).toEqual(found)
  })

  it.each(ARTICLES.map(([number]) => number))('finds exactly the article numbered %s', async (articleNumber) => {
    expect(await numbers({ articleNumber })).toEqual([articleNumber])
  })

  it('takes a number and an EAN whole, and only together when both are given', async () => {
    expect(await numbers({ articleNumber: 's-55' })).toEqual([])
    expect(await numbers({ articleNumber: 'S-5' })).toEqual([])
    expect(await numbers({ ean: '731000000002' })).toEqual([])
    expect(await numbers({ ean: '7310000000028' })).toEqual(['S-55'])
    expect(await numbers({ ean: '7310000000028', articleNumber: 'S-5,5' })).toEqual([])
    expect(await numbers({ ean: '7310000000028', search: 'skruv' })).toEqual(['S-55'])
  })

  /** Every article number, page by page. */
  async function walk(updatedSince: string | null) {
    const seen: Array<string | null> = []
    let last = ''
    let cursor: string | null = null
    do {
      const page = await listArticlePage(supabase, companyId, EVERYTHING, { limit: 3, cursor, updatedSince })
      seen.push(...page.articles.map((a) => a.article_number))
      last = page.articles.at(-1)?.updated_at ?? last
      cursor = page.nextCursor ?? null
    } while (cursor)
    return { seen, last }
  }

  // The articles above were inserted by one statement, as an import does it: every one has the same timestamps.
  it('walks articles that share a timestamp to the end, each once, and then answers only what changed', async () => {
    const all = ARTICLES.map((a) => a[0] as string).sort()
    expect((await walk(null)).seen.sort()).toEqual(all)
    const first = await walk('2020-01-01T00:00:00Z')
    expect(first.seen.sort()).toEqual(all)

    const ctx = { supabase, companyId, userId, log: createLogger('test') }
    const changed = await updateArticleRecordByNumber(ctx, 'P-1/2"', { price_excl_vat: 12.34567 }, { dryRun: false })
    expect(changed).toMatchObject({ ok: true, data: { article_number: 'P-1/2"', price_excl_vat: 12.34567 } })

    // At or after the watermark: the rows that carry it come again, and the changed article is last.
    const second = await walk(first.last)
    expect(second.seen.at(-1)).toBe('P-1/2"')
    expect(second.seen).toHaveLength(ARTICLES.length)
    expect((await walk(second.last)).seen).toEqual(['P-1/2"'])
  })
})
