/**
 * Removing several articles at once from the register. Components are not
 * rendered in this suite (vitest runs in `node`), so the request helper is
 * tested with a stubbed fetch and the copy on the message files.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTranslator } from 'next-intl'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'
import { removeArticles } from '../remove-articles-client'

const ok = () => new Response(JSON.stringify({ success: true }), { status: 200 })
const refused = (status: number, code: string, message = 'Nej.') =>
  new Response(JSON.stringify({ error: { code, message, message_en: 'No.' } }), { status })

/** Answers each article's DELETE by its id; anything not named is removed. */
function stubDeletes(answers: Record<string, () => Response>) {
  const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => (answers[url.split('/').pop()!] ?? ok)())
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('removeArticles', () => {
  it('sends each article through the article page\'s own delete, once', async () => {
    const fetchMock = stubDeletes({})
    const ids = Array.from({ length: 40 }, (_, n) => `id-${n}`)

    const answer = await removeArticles(ids, 'sv')

    expect(answer).toEqual({ removedIds: ids, inUseIds: [], failedIds: [], failure: null })
    expect(fetchMock).toHaveBeenCalledTimes(40)
    expect(new Set(fetchMock.mock.calls.map(([url]) => url))).toEqual(new Set(ids.map((id) => `/api/articles/${id}`)))
    for (const [, init] of fetchMock.mock.calls) expect(init).toEqual({ method: 'DELETE' })
  })

  it('an article on an invoice is kept and does not stop the rest', async () => {
    stubDeletes({ b: () => refused(409, 'ARTICLE_IN_USE') })

    expect(await removeArticles(['a', 'b', 'c'], 'sv')).toEqual({
      removedIds: ['a', 'c'],
      inUseIds: ['b'],
      failedIds: [],
      failure: null,
    })
  })

  it('an article somebody else removed in the meantime is gone, which is what was asked', async () => {
    stubDeletes({ a: () => refused(404, 'ARTICLE_NOT_FOUND') })

    const answer = await removeArticles(['a'], 'sv')

    expect(answer.removedIds).toEqual(['a'])
    expect(answer.failure).toBeNull()
  })

  it('any other failure ends the run: the articles after it are not sent, and all are accounted for', async () => {
    const fetchMock = stubDeletes({ 'id-0': () => refused(403, 'FORBIDDEN', 'Du har endast läsbehörighet.') })
    const ids = Array.from({ length: 50 }, (_, n) => `id-${n}`)

    const answer = await removeArticles(ids, 'sv')

    expect(fetchMock.mock.calls.length).toBeLessThan(50)
    expect(answer.failedIds).toContain('id-0')
    expect(answer.failure).toBeTruthy()
    expect([...answer.removedIds, ...answer.inUseIds, ...answer.failedIds].sort()).toEqual([...ids].sort())
  })

  it('never throws when the request does not reach the server', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))))

    const answer = await removeArticles(['a', 'b'], 'sv')

    expect(answer.removedIds).toEqual([])
    expect(answer.failedIds).toEqual(['a', 'b'])
    expect(answer.failure).toBeTruthy()
  })
})

describe('the copy', () => {
  const tSv = createTranslator({ locale: 'sv', messages: sv, namespace: 'articles' })
  const tEn = createTranslator({ locale: 'en', messages: en, namespace: 'articles' })

  it('asks with the number, and says what stays', () => {
    expect(tSv('bulk_remove_confirm_title', { count: 1 })).toBe('Ta bort 1 artikel?')
    expect(tSv('bulk_remove_confirm_title', { count: 40 })).toBe('Ta bort 40 artiklar?')
    expect(tSv('bulk_remove_confirm_body', { count: 40 })).toContain('De som har använts på en faktura ligger kvar.')
    expect(tEn('bulk_remove_confirm_title', { count: 40 })).toBe('Delete 40 articles?')
  })

  it('names the articles that were kept', () => {
    expect(tSv('bulk_remove_in_use', { count: 1, names: 'Resetid' })).toBe(
      '1 artikel har använts på en faktura och ligger kvar: Resetid. Öppna och inaktivera den i stället.',
    )
    expect(tSv('bulk_remove_in_use', { count: 7, names: tSv('bulk_remove_names_more', { names: 'A, B, C, D, E', more: 2 }) })).toBe(
      '7 artiklar har använts på fakturor och ligger kvar: A, B, C, D, E och 2 till. Öppna och inaktivera dem i stället.',
    )
    expect(tEn('bulk_remove_in_use', { count: 2, names: 'A, B' })).toBe(
      '2 articles have been used on invoices and are kept: A, B. Open and deactivate them instead.',
    )
  })
})
