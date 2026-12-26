#!/usr/bin/env node
/**
 * Does docs.accounted.se show the text the app serves today?
 *
 * The docs site reads every page from /docs/source and refreshes hourly. When
 * that refresh breaks it keeps showing the last good page, which looks fine
 * and goes stale in silence. The app's index names each page with the SHA-256
 * of its text, and the site repeats the hash of the text it shows in a
 * `docs-source-sha256` meta tag: this compares the two, page by page.
 *
 * Reading a page older than an hour is what makes the site refresh it, so a
 * page that differs is read again, for as long as a refresh may take (WAITS).
 *
 *   node scripts/check-docs-site.mjs          waits for pages that lag
 *   node scripts/check-docs-site.mjs --once   one look, no waiting
 *
 * DOCS_SOURCE_URL and DOCS_SITE_URL point it at other deployments.
 * Exit 0: every page is up to date. Exit 1: the pages printed are not.
 */
import { pathToFileURL } from 'node:url'

const MINUTE = 60_000
/** 70 minutes in all: the site's hourly refresh, and some margin. */
const WAITS = [1, 9, 20, 20, 20].map((minutes) => minutes * MINUTE)
const CONCURRENCY = 6

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** The hash the site says it shows, or null when the page carries none. */
export function shownHash(html) {
  const tag = /<meta\b[^>]*\bname="docs-source-sha256"[^>]*>/.exec(html)?.[0]
  return /\bcontent="([0-9a-f]{64})"/.exec(tag ?? '')?.[1] ?? null
}

async function readIndex(sourceUrl, fetchImpl) {
  const response = await fetchImpl(`${sourceUrl}/index.json`)
  if (!response.ok) throw new Error(`the app's docs index answered ${response.status}`)
  const { pages } = await response.json()
  if (!Array.isArray(pages) || pages.length === 0) throw new Error("the app's docs index lists no pages")
  return pages
}

/** Why the page is not up to date, or null when it is. */
async function problemWith(path, hashes, siteUrl, fetchImpl) {
  try {
    const response = await fetchImpl(`${siteUrl}/${path === 'index' ? '' : path}`)
    if (!response.ok) return `the site answers ${response.status}`
    const shown = shownHash(await response.text())
    if (!shown) return 'the page does not say which text it shows'
    return hashes.has(shown) ? null : 'the site shows another text'
  } catch (error) {
    return `the site could not be read (${error instanceof Error ? error.message : String(error)})`
  }
}

/**
 * The pages that are still behind after the last wait, as { path, problem }.
 *
 * A deploy can land while this runs, and the pages it changed then have an
 * hour of their own. So a page passes on any text the app has served since
 * the run started, and a page the app no longer lists is dropped.
 */
export async function pagesBehind({ sourceUrl, siteUrl, waits = WAITS, fetchImpl = fetch, sleepImpl = sleep, log = console.log }) {
  const hashes = new Map()
  let open = null
  for (let round = 0; ; round++) {
    const pages = await readIndex(sourceUrl, fetchImpl)
    for (const { path, sha256 } of pages) hashes.set(path, (hashes.get(path) ?? new Set()).add(sha256))
    const listed = new Set(pages.map((page) => page.path))
    const paths = open ? open.map((page) => page.path).filter((path) => listed.has(path)) : [...listed]

    const behind = []
    for (let i = 0; i < paths.length; i += CONCURRENCY) {
      const batch = paths.slice(i, i + CONCURRENCY)
      const problems = await Promise.all(batch.map((path) => problemWith(path, hashes.get(path), siteUrl, fetchImpl)))
      problems.forEach((problem, n) => problem && behind.push({ path: batch[n], problem }))
    }
    open = behind
    log(`${listed.size} pages, ${open.length} not up to date`)
    if (open.length === 0 || round >= waits.length) return open
    log(`Looking again in ${waits[round] / MINUTE} min.`)
    await sleepImpl(waits[round])
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const behind = await pagesBehind({
    sourceUrl: process.env.DOCS_SOURCE_URL || 'https://app.accounted.se/docs/source',
    siteUrl: process.env.DOCS_SITE_URL || 'https://docs.accounted.se',
    waits: process.argv.includes('--once') ? [] : WAITS,
  })
  for (const { path, problem } of behind) console.log(`- ${path}: ${problem}`)
  if (behind.length > 0) process.exitCode = 1
}
