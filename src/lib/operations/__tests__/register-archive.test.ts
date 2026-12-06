/**
 * customers.archive and articles.deactivate: one card or article, or up to
 * 200, under one approval. The rules are tested beside them
 * (lib/customers/__tests__/archive-many.test.ts,
 * lib/articles/__tests__/deactivate-many.test.ts); here the contract of the
 * doors: scope, risk, what is staged and how the approval is titled.
 */
import { describe, expect, it } from 'vitest'
import { customersArchive } from '../customers'
import { articlesDeactivate } from '../articles'

const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'
const C = '33333333-3333-4333-8333-333333333333'

describe('customers.archive: contract', () => {
  it('is a medium-risk customers:write, like archiving a supplier, that stages over MCP as archive_customers, behind search, with no v1 door', () => {
    expect(customersArchive.kind).toBe('write')
    expect(customersArchive.scope).toBe('customers:write')
    expect(customersArchive.risk).toBe('medium')
    expect(customersArchive.reversible).toBe(true)
    expect(customersArchive.http).toBeUndefined()
    expect(customersArchive.mcp?.name).toBe('gnubok_archive_customers')
    expect(customersArchive.mcp?.visibility ?? 'search').toBe('search')
    expect(customersArchive.mcp?.stage?.pendingType).toBe('archive_customers')
  })

  it('takes 1 to 200 customer uuids and no other field (validation, 400)', () => {
    const parse = (value: unknown) => customersArchive.input.safeParse(value).success
    expect(parse({ customer_ids: [A] })).toBe(true)
    expect(parse({ customer_ids: Array.from({ length: 200 }, () => A) })).toBe(true)
    expect(parse({ customer_ids: [] })).toBe(false)
    expect(parse({ customer_ids: Array.from({ length: 201 }, () => A) })).toBe(false)
    expect(parse({ customer_ids: ['customer-1'] })).toBe(false)
    expect(parse({ customer_id: A })).toBe(false)
    expect(parse({ customer_ids: [A], force: true })).toBe(false)
  })

  it('stages only the cards the preview will archive', () => {
    const pin = customersArchive.mcp!.stage!.pinParams!
    const preview = {
      customers: [
        { customer_id: A, outcome: 'archive' },
        { customer_id: B, outcome: 'refused' },
        { customer_id: C, outcome: 'already_archived' },
      ],
    }
    expect(pin({ customer_ids: [A, B, C] }, preview)).toEqual({ customer_ids: [A] })
    expect(customersArchive.input.safeParse(pin({ customer_ids: [A, B, C] }, preview)).success).toBe(true)
  })

  it('titles the approval by the card, or by the count of cards', () => {
    const title = customersArchive.mcp!.stage!.title
    expect(title({ customer_ids: [A] }, { customer_names: ['Exempel AB'] }).text).toBe('Arkivera kund: Exempel AB')
    expect(title({ customer_ids: [A, B, C] }, { customer_names: ['Exempel AB', 'Kund AB'] }).text).toBe('Arkivera 2 kunder')
  })
})

describe('articles.deactivate: contract', () => {
  it('is a low-risk articles:write, like gnubok_update_article, that stages over MCP as deactivate_articles, behind search, with no v1 door', () => {
    expect(articlesDeactivate.kind).toBe('write')
    expect(articlesDeactivate.scope).toBe('articles:write')
    expect(articlesDeactivate.risk).toBe('low')
    expect(articlesDeactivate.reversible).toBe(true)
    expect(articlesDeactivate.http).toBeUndefined()
    expect(articlesDeactivate.mcp?.name).toBe('gnubok_deactivate_articles')
    expect(articlesDeactivate.mcp?.visibility ?? 'search').toBe('search')
    expect(articlesDeactivate.mcp?.stage?.pendingType).toBe('deactivate_articles')
  })

  it('takes 1 to 200 article uuids and no other field (validation, 400)', () => {
    const parse = (value: unknown) => articlesDeactivate.input.safeParse(value).success
    expect(parse({ article_ids: [A, B] })).toBe(true)
    expect(parse({ article_ids: [] })).toBe(false)
    expect(parse({ article_ids: Array.from({ length: 201 }, () => A) })).toBe(false)
    expect(parse({ article_ids: [A], active: true })).toBe(false)
  })

  it('stages only the articles the preview will deactivate', () => {
    const pin = articlesDeactivate.mcp!.stage!.pinParams!
    const preview = {
      articles: [
        { article_id: A, outcome: 'refused' },
        { article_id: B, outcome: 'deactivate' },
        { article_id: C, outcome: 'already_inactive' },
      ],
    }
    expect(pin({ article_ids: [A, B, C] }, preview)).toEqual({ article_ids: [B] })
  })

  it('titles the approval by the article, or by the count of articles', () => {
    const title = articlesDeactivate.mcp!.stage!.title
    expect(title({ article_ids: [A] }, { article_names: ['Konsulttimme'] }).text).toBe('Inaktivera artikel: Konsulttimme')
    expect(title({ article_ids: [A, B, C] }, { article_names: ['Konsulttimme', 'Resetid', 'Milersättning'] }).text).toBe(
      'Inaktivera 3 artiklar',
    )
  })
})
