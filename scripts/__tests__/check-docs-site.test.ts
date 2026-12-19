import { describe, expect, it, vi } from 'vitest'
// @ts-expect-error: a plain .mjs script without types
import { pagesBehind, shownHash } from '../check-docs-site.mjs'

const hash = (digit: string) => digit.repeat(64)
const html = (sha: string) => `<head><meta name="docs-source-sha256" content="${sha}"/></head>`

interface World {
  index: Record<string, string>
  site: Record<string, string>
}

function run(world: World, opts: { waits?: number[]; onSleep?: (round: number) => void } = {}) {
  let round = 0
  const sleepImpl = vi.fn(async () => opts.onSleep?.(++round))
  const fetchImpl = async (url: string) => {
    if (url === 'https://app/index.json') {
      return Response.json({ pages: Object.entries(world.index).map(([path, sha256]) => ({ path, sha256 })) })
    }
    const shown = world.site[url.slice('https://site/'.length) || 'index']
    return shown ? new Response(html(shown)) : new Response('Not found', { status: 404 })
  }
  const result = pagesBehind({ sourceUrl: 'https://app', siteUrl: 'https://site', waits: opts.waits ?? [1, 1], fetchImpl, sleepImpl, log: () => {} })
  return { result, sleepImpl }
}

describe('check-docs-site', () => {
  it('passes without waiting when every page shows the served text', async () => {
    const same = { index: hash('a'), errors: hash('b') }
    const { result, sleepImpl } = run({ index: same, site: same })
    expect(await result).toEqual([])
    expect(sleepImpl).not.toHaveBeenCalled()
  })

  it('names a page that shows another text, one that is missing and one without a hash', async () => {
    const { result } = run({
      index: { index: hash('a'), errors: hash('b'), 'reference/spend': hash('c'), cli: hash('d') },
      site: { index: hash('a'), errors: hash('0'), cli: 'nonsense' },
    })
    expect(await result).toEqual([
      { path: 'errors', problem: 'the site shows another text' },
      { path: 'reference/spend', problem: 'the site answers 404' },
      { path: 'cli', problem: 'the page does not say which text it shows' },
    ])
  })

  it('waits for a page that is refreshed late', async () => {
    const world = { index: { errors: hash('b') }, site: { errors: hash('0') } }
    const { result, sleepImpl } = run(world, { onSleep: () => void (world.site.errors = hash('b')) })
    expect(await result).toEqual([])
    expect(sleepImpl).toHaveBeenCalledTimes(1)
  })

  it('accepts the text served when the run started if a deploy changes it meanwhile', async () => {
    const world = { index: { errors: hash('b') }, site: { errors: hash('0') } }
    const { result } = run(world, {
      onSleep: () => {
        world.site.errors = hash('b')
        world.index.errors = hash('c')
      },
    })
    expect(await result).toEqual([])
  })

  it('drops a page the app stopped listing', async () => {
    const world: World = { index: { errors: hash('b'), gone: hash('c') }, site: { errors: hash('b') } }
    const { result } = run(world, { onSleep: () => void delete world.index.gone })
    expect(await result).toEqual([])
  })

  it('fails when the app lists no pages', async () => {
    await expect(run({ index: {}, site: {} }).result).rejects.toThrow('lists no pages')
  })

  it('reads the hash whatever the order of the attributes', () => {
    expect(shownHash(`<meta content="${hash('a')}" name="docs-source-sha256">`)).toBe(hash('a'))
    expect(shownHash('<meta name="description" content="x">')).toBeNull()
  })
})
