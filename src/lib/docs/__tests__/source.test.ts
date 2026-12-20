/**
 * /docs/source: what docs.accounted.se fetches instead of keeping a copy.
 */
import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { LISTED_RESOURCES, RESOURCES } from '../content/reference-resources'
import * as source from '../source'

const APP = 'https://app.example.test'

// Read when the pages are first built, which the first test does.
beforeAll(() => void vi.stubEnv('NEXT_PUBLIC_APP_URL', APP))
afterAll(() => vi.unstubAllEnvs())

const unlisted = RESOURCES.filter((r) => r.unlisted).map((r) => r.slug)

describe('docs source', () => {
  it('has a page for every docs link in the sidebar', () => {
    const paths = new Set(source.buildSourcePages().map((p) => p.path))
    const dead = source
      .buildSourceIndex()
      .nav.flatMap((s) => s.links)
      .map((l) => l.href.split('#')[0])
      .filter((href) => href.startsWith('/docs/api'))
      .map((href) => href.slice('/docs/api/'.length) || 'index')
      .filter((path) => !paths.has(path))
    expect(dead).toEqual([])
  })

  it('names every page once, with a title, a description and text', () => {
    const pages = source.buildSourcePages()
    expect(new Set(pages.map((p) => p.path)).size).toBe(pages.length)
    expect(pages.filter((p) => !p.title || !p.description || !p.markdown.startsWith('# ')).map((p) => p.path)).toEqual([])
  })

  it('carries every listed reference page and no unlisted one, in any surface', () => {
    const { nav, featured, pages } = source.buildSourceIndex()
    for (const r of LISTED_RESOURCES) expect(pages.some((p) => p.path === `reference/${r.slug}`), r.slug).toBe(true)
    expect(unlisted).toContain('spend')
    for (const slug of unlisted) {
      expect(pages.some((p) => p.path === `reference/${slug}`)).toBe(false)
      expect(JSON.stringify({ nav, featured })).not.toContain(`/docs/api/reference/${slug}"`)
      for (const page of source.buildSourcePages()) expect(page.markdown.includes(`/docs/api/reference/${slug})`), page.path).toBe(false)
      expect(source.buildLlmsFullMd()).not.toContain(`/api/v1/companies/:companyId/${slug}/`)
    }
  })

  it('puts every page in the one-file docs', () => {
    const full = source.buildLlmsFullMd()
    expect(source.buildSourcePages().filter((p) => !full.includes(p.markdown.trim())).map((p) => p.path)).toEqual([])
  })

  it('writes links the app serves with its full address, and every other root link names a page the site has', () => {
    const openapi = source.buildSourceIndex().nav.flatMap((s) => s.links).find((l) => l.label === 'OpenAPI 3.1 spec')
    expect(openapi?.href).toBe(`${APP}/api/v1/openapi.json`)
    const pages = source.buildSourcePages()
    const served = new Set(['/llms.txt', '/llms-full.txt', '/docs/api', ...pages.map((p) => `/docs/api/${p.path}`)])
    const dead = pages.flatMap((p) =>
      [...p.markdown.matchAll(/\]\((\/[^)\s]*)/g)]
        .filter((m) => !served.has(m[1].split('#')[0].replace(/\/$/, '').replace(/(^\/docs\/api.*)\.md$/, '$1')))
        .map((m) => `${p.path}: ${m[1]}`),
    )
    expect(dead).toEqual([])
  })

  it('publishes the hash of each page as served', () => {
    const { pages } = source.buildSourceIndex()
    for (const page of source.buildSourcePages()) {
      expect(pages.find((p) => p.path === page.path)?.sha256).toBe(createHash('sha256').update(page.markdown, 'utf8').digest('hex'))
    }
  })

  it('names no support ticket: the pages are public and the tickets are not', () => {
    const texts = [...source.buildSourcePages().map((p) => [p.path, p.markdown]), ['index.json', JSON.stringify(source.buildSourceIndex())]]
    expect(texts.flatMap(([path, text]) => [...text.matchAll(/\bcrm#\d+/gi)].map((m) => `${path}: ${m[0]}`))).toEqual([])
  })

  it('keeps every page under the 2 MB the docs site can cache', () => {
    const tooBig = source.buildSourcePages().filter((p) => new TextEncoder().encode(p.markdown).length > 1_900_000)
    expect(tooBig.map((p) => p.path)).toEqual([])
  })
})
