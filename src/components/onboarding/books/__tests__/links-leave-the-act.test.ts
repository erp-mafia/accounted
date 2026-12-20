import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { BOOKS_PATH, decideBooksGate } from '@/lib/onboarding/books-gate'

/**
 * In a person's first session the gate sends every page of the app back to the
 * books act, so a plain link in the act leads nowhere. A link there must be
 * followed through BooksCtx.leaveTo, which leaves the act first.
 */
const ACT = join(__dirname, '..')
const sources = readdirSync(ACT, { recursive: true, encoding: 'utf8' })
  .filter((name) => name.endsWith('.tsx') && !name.includes('__tests__'))
  .map((name) => ({ name, source: readFileSync(join(ACT, name), 'utf8') }))

describe('links in the books act', () => {
  it('the gate sends the pages they name back to the act', () => {
    for (const pathname of ['/bookkeeping', '/transactions', '/invoices', '/import', '/reports/vat-declaration', '/skattekonto']) {
      const decision = decideBooksGate({ pathname, search: '', cookieCompanyId: 'c1', activeCompanyId: 'c1', enabled: true })
      expect(decision).toMatchObject({ action: 'redirect', to: expect.stringContaining(BOOKS_PATH) })
    }
  })

  it('has no plain link to a page of the app', () => {
    const plain = sources.flatMap(({ name, source }) =>
      // An opening tag up to its href: what follows is the handler, or the tag's end.
      [...source.matchAll(/<(?:a|Link)\s[^<]*?href=(?:"\/|\{)[^<]*?(?=<)/g)]
        .filter(([tag]) => !tag.includes('onClick='))
        .map(([tag]) => `${name}: ${tag.slice(0, 60)}`),
    )
    expect(plain).toEqual([])
  })

  it('hands the closed-years offer, shared with other pages, the way out of the act', () => {
    const offers = sources.flatMap(({ source }) => source.match(/<CloseImportedYearsOffer[^>]*>?/g) ?? [])
    expect(offers.length).toBeGreaterThan(0)
    const uses = sources.filter(({ source }) => source.includes('<CloseImportedYearsOffer'))
    for (const { source } of uses) expect(source).toMatch(/<CloseImportedYearsOffer[\s\S]*?onOpenLink=/)
  })
})
