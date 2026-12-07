/**
 * The browser copy of the error registry (scripts/build/structured-errors-
 * browser-loader.js, applied by next.config.ts to browser bundles only) comes
 * in two parts. The first, in every page's first load, knows every code and
 * carries the whole entries of FIRST_LOAD_ERROR_CODES and the conflict codes;
 * the second, loaded after the page, carries every entry. Once it is in, the
 * copy answers exactly like the real module for everything but remediation;
 * before that getErrorMessage() answers with the server's sentence, never the
 * raw text. Runs against the real src/lib/errors/structured-errors.ts, so a
 * new code is covered without touching this file.
 */
import { describe, it, expect, afterAll, beforeAll, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import * as real from '@/lib/errors/structured-errors'
import { getErrorMessage as realGetErrorMessage } from '@/lib/errors/get-error-message'
import { buildGraph } from '../perf/client-import-closure.mjs'

type Catalog = typeof real
type GetErrorMessage = typeof realGetErrorMessage
const require = createRequire(import.meta.url)
const { browserCatalogSource, browserTextsSource, isTextsQuery, TEXTS_SPECIFIER } = require(
  '../build/structured-errors-browser-loader.js',
) as {
  browserCatalogSource: (source: string, fileName?: string) => string
  browserTextsSource: (source: string, fileName?: string) => string
  isTextsQuery: (query: string | undefined) => boolean
  TEXTS_SPECIFIER: string
}

const SRC_ROOT = path.resolve(__dirname, '../../src')
const SOURCE_PATH = path.join(SRC_ROOT, 'lib/errors/structured-errors.ts')
const SOURCE = fs.readFileSync(SOURCE_PATH, 'utf8')
const tempDirs: string[] = []
let firstPart: string
let textsPart: string

const CONFLICT_CODES = real.listErrorCodes().filter((code) => real.conflictCode(code) === code)
const FIRST_LOAD = new Set<string>([...real.FIRST_LOAD_ERROR_CODES, ...CONFLICT_CODES])

/**
 * A fresh browser copy in a directory of its own, so nothing is loaded yet.
 * `texts` false leaves the second part out, as a failed fetch would.
 */
async function browserCopy({ texts = true }: { texts?: boolean } = {}): Promise<{ catalog: Catalog; dir: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'structured-errors-browser-'))
  tempDirs.push(dir)
  const specifier = JSON.stringify(TEXTS_SPECIFIER)
  expect(firstPart).toContain(specifier)
  if (texts) fs.writeFileSync(path.join(dir, 'texts.mjs'), textsPart)
  const file = path.join(dir, 'structured-errors.mjs')
  fs.writeFileSync(file, firstPart.replace(specifier, JSON.stringify('./texts.mjs')))
  const catalog = (await import(/* @vite-ignore */ pathToFileURL(file).href)) as Catalog
  return { catalog, dir }
}

/** getErrorMessage() over a browser copy, as the browser runs it. */
async function getErrorMessageOver(catalog: Catalog): Promise<GetErrorMessage> {
  vi.resetModules()
  vi.doMock('@/lib/errors/structured-errors', () => catalog)
  const { getErrorMessage } = await import('@/lib/errors/get-error-message')
  vi.doUnmock('@/lib/errors/structured-errors')
  return getErrorMessage
}

/** A sentence as it stands in an emitted module: JSON inside a JSON.parse string. */
const emittedText = (text: string) => JSON.stringify(JSON.stringify(text)).slice(3, -3)

beforeAll(() => {
  firstPart = browserCatalogSource(SOURCE, SOURCE_PATH)
  textsPart = browserTextsSource(SOURCE, SOURCE_PATH)
})

afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true })
})

describe('structured-errors browser loader: the first part, in the first load', () => {
  it('knows every code, in the registry order', async () => {
    const { catalog } = await browserCopy()
    expect(catalog.listErrorCodes()).toEqual(real.listErrorCodes())
    for (const code of real.listErrorCodes()) expect(catalog.hasErrorEntry(code), code).toBe(true)
  })

  it('carries the whole entry of the first-load and conflict codes, and of no other code', async () => {
    const { catalog } = await browserCopy()
    expect(CONFLICT_CODES.length).toBeGreaterThan(0)
    for (const code of real.listErrorCodes()) {
      if (FIRST_LOAD.has(code)) {
        const { remediation: _remediation, ...expected } = real.getErrorEntry(code)!
        expect(catalog.getErrorEntry(code), code).toEqual(expected)
      } else {
        expect(catalog.getErrorEntry(code), code).toBeUndefined()
      }
    }
  })

  it('leaves the other codes\' sentences out of the module', () => {
    const kept = [...FIRST_LOAD].flatMap((code) => [real.getErrorEntry(code)!.message_sv, real.getErrorEntry(code)!.message_en])
    kept.push(...Object.values(real.SI_CREATE_INVALID_INPUT_REASONS).flatMap((r) => [r.message_sv, r.message_en]))
    const others = real
      .listErrorCodes()
      .filter((code) => !FIRST_LOAD.has(code))
      .flatMap((code) => [real.getErrorEntry(code)!.message_sv, real.getErrorEntry(code)!.message_en])
      .filter((text) => text.length > 40 && !kept.some((k) => k.includes(text)))
    expect(others.length).toBeGreaterThan(1000)
    for (const text of others) expect(firstPart.includes(emittedText(text)), text).toBe(false)
    // The needle is the emitted form: the second part has the same sentence.
    expect(textsPart.includes(emittedText(others[0]))).toBe(true)
  })

  it('grows by the code name alone when the registry gains a code', () => {
    const anchor = 'const REGISTRY: Record<string, StructuredErrorEntry> = {\n'
    expect(SOURCE).toContain(anchor)
    const code = 'ZZ_NEW_CODE_FOR_THE_TEST'
    const sv = 'En helt ny mening som bara finns i det här testet, och den är ganska lång.'
    const en = 'A brand new sentence that exists only in this test, and it is fairly long.'
    const grown = SOURCE.replace(anchor, `${anchor}  ${code}: { httpStatus: 400, message_sv: '${sv}', message_en: '${en}' },\n`)
    const grownFirst = browserCatalogSource(grown, SOURCE_PATH)
    expect(grownFirst).toContain(code)
    expect(grownFirst).not.toContain(sv)
    expect(grownFirst.length - firstPart.length).toBeLessThanOrEqual(code.length + 8)
    expect(browserTextsSource(grown, SOURCE_PATH)).toContain(sv)
  })

  it('maps database conflict names like the real module', async () => {
    const { catalog } = await browserCopy()
    const inputs: unknown[] = [...real.listErrorCodes(), 'NOT_A_CODE', 'toString', '', undefined, null, 42, {}]
    for (const input of inputs) expect(catalog.conflictCode(input), String(input)).toBe(real.conflictCode(input))
  })

  it('answers SI_CREATE_INVALID_INPUT reasons like the real module', async () => {
    const { catalog } = await browserCopy()
    expect(catalog.SI_CREATE_INVALID_INPUT_REASONS).toEqual(real.SI_CREATE_INVALID_INPUT_REASONS)
    const inputs: unknown[] = [null, undefined, {}, { reason: 'toString' }, { reason: 42 }, { reason: 'nope' }]
    for (const reason of Object.keys(real.SI_CREATE_INVALID_INPUT_REASONS)) inputs.push({ reason })
    for (const input of inputs) {
      expect(catalog.siCreateInvalidInputMessages(input), JSON.stringify(input)).toEqual(real.siCreateInvalidInputMessages(input))
    }
  })

  it('refuses a registry that gains an export or an import, or a first-load code it does not have', () => {
    expect(() => browserCatalogSource(`export const EXTRA = 1\nexport function listErrorCodes() { return [] }`)).toThrow(/EXTRA/)
    expect(() => browserCatalogSource(`import x from 'somewhere'\nexport const y = x`)).toThrow(/somewhere/)
    const missing = SOURCE.replace("'TARGET_PERIOD_CLOSED',", "'TARGET_PERIOD_CLOSED',\n  'NOT_A_REGISTERED_CODE',")
    expect(missing).not.toBe(SOURCE)
    expect(() => browserCatalogSource(missing)).toThrow(/NOT_A_REGISTERED_CODE/)
  })
})

describe('structured-errors browser loader: the second part, after the page', () => {
  it('is what the same file emits for a ?texts request', () => {
    expect(TEXTS_SPECIFIER.endsWith('?texts')).toBe(true)
    for (const query of ['?texts', '?a=1&texts', '?texts=1']) expect(isTextsQuery(query), query).toBe(true)
    for (const query of ['', '?', '?textsx', '?a=texts', undefined]) expect(isTextsQuery(query), String(query)).toBe(false)
  })

  it('answers every entry field but remediation once loaded', async () => {
    const { catalog } = await browserCopy()
    await catalog.loadErrorTexts()
    for (const code of real.listErrorCodes()) {
      const { remediation: _remediation, ...expected } = real.getErrorEntry(code)!
      expect(catalog.getErrorEntry(code), code).toEqual(expected)
      expect(catalog.hasErrorEntry(code), code).toBe(true)
    }
    expect(catalog.listErrorCodes()).toEqual(real.listErrorCodes())
  })

  it('leaves remediation text out of both parts', () => {
    const descriptions = real
      .listErrorCodes()
      .map((code) => real.getErrorEntry(code)!.remediation?.description)
      .filter((d): d is string => typeof d === 'string' && d.length > 40)
    expect(descriptions.length).toBeGreaterThan(0)
    for (const d of descriptions) {
      expect(firstPart.includes(emittedText(d)), d).toBe(false)
      expect(textsPart.includes(emittedText(d)), d).toBe(false)
    }
  })

  it('answers unknown and prototype names like the real module, before and after the load', async () => {
    const { catalog } = await browserCopy()
    const names = ['NOT_A_CODE', '', 'toString', 'constructor', 'hasOwnProperty', 'CONFLICT']
    for (const loaded of [false, true]) {
      if (loaded) await catalog.loadErrorTexts()
      for (const name of names) {
        expect(catalog.hasErrorEntry(name), name).toBe(real.hasErrorEntry(name))
        expect(typeof catalog.getErrorEntry(name), name).toBe(typeof real.getErrorEntry(name))
      }
    }
  })

  it('loads once at a time and never rejects: a failed load leaves the first part as it was and is asked for again', async () => {
    const { catalog } = await browserCopy({ texts: false })
    const deferred = real.listErrorCodes().find((code) => !FIRST_LOAD.has(code))!
    const first = catalog.loadErrorTexts()
    expect(catalog.loadErrorTexts()).toBe(first)
    await expect(first).resolves.toBeUndefined()
    expect(catalog.getErrorEntry(deferred)).toBeUndefined()
    expect(catalog.getErrorEntry(real.FIRST_LOAD_ERROR_CODES[0])).toBeDefined()
    expect(catalog.loadErrorTexts()).not.toBe(first)
  })
})

describe('getErrorMessage over the browser copy', () => {
  const locales = ['sv', 'en'] as const

  it('answers an errorResponse envelope before the sentences arrive exactly as after', async () => {
    const { catalog } = await browserCopy({ texts: false })
    const getErrorMessage = await getErrorMessageOver(catalog)
    for (const code of real.listErrorCodes()) {
      const entry = real.getErrorEntry(code)!
      for (const locale of locales) {
        // What errorResponse() and errorResponseFromCode() send: the registry's two sentences.
        const envelope = { error: { code, message: entry.message_sv, message_en: entry.message_en } }
        expect(getErrorMessage(envelope, { locale }), `${code} ${locale}`).toBe(realGetErrorMessage(envelope, { locale }))
      }
    }
  })

  it('never shows a registered code\'s raw text before the sentences arrive', async () => {
    const { catalog } = await browserCopy({ texts: false })
    const getErrorMessage = await getErrorMessageOver(catalog)
    const raw = 'raw engine text'
    for (const code of real.listErrorCodes()) {
      for (const locale of locales) {
        const fallback = realGetErrorMessage(null, { locale })
        const envelopes: unknown[] = [
          { error: { code, message: raw } },
          Object.assign(new Error(`${code}: ${raw}`), { code }),
          { code: 'P0001', message: `${code}: ${raw}` },
          { code: 'PT409', message: code },
        ]
        for (const envelope of envelopes) {
          const before = getErrorMessage(envelope, { locale })
          const after = realGetErrorMessage(envelope, { locale })
          // The registry's answer, or the fallback chain's while it is on its way.
          expect([after, fallback], `${code} ${locale} ${JSON.stringify(envelope)}`).toContain(before)
          if (!after.includes(raw)) expect(before, `${code} ${locale}`).not.toContain(raw)
        }
      }
    }
  })

  it('starts the load when it needs a sentence, and answers like the real module once it is in', async () => {
    const { catalog } = await browserCopy()
    const getErrorMessage = await getErrorMessageOver(catalog)
    const deferred = real.listErrorCodes().find((code) => !FIRST_LOAD.has(code))!
    getErrorMessage({ error: { code: deferred, message: 'raw engine text' } }, { locale: 'sv' })
    await catalog.loadErrorTexts()
    for (const code of real.listErrorCodes()) {
      for (const locale of locales) {
        const envelopes: unknown[] = [
          { error: { code, message: 'raw engine text' } },
          { error: { code } },
          Object.assign(new Error(`${code}: detail`), { code }),
          { code: 'PT409', message: code },
          { code: 'P0001', message: `${code}: detail` },
        ]
        for (const envelope of envelopes) {
          expect(getErrorMessage(envelope, { locale }), `${code} ${locale}`).toBe(realGetErrorMessage(envelope, { locale }))
        }
      }
    }
  })
})

/**
 * Client modules whose every registry read comes after loadErrorTexts() has
 * resolved, or runs only on the server.
 */
const READS_AFTER_LOAD: Record<string, string> = {
  'components/settings/PeppolReceiveSettings.tsx': 'load() sets the state only once loadErrorTexts() has resolved.',
  'components/onboarding/books/lib/provider.ts': 'providerPreview() answers only once loadErrorTexts() has resolved.',
  'lib/errors/refusal.ts': 'serviceRefusal builds an agent-facing message on the server; a missing sentence is left out.',
  'lib/bookkeeping/errors.ts': 'The route answer reads httpStatus, on the server only.',
}

/**
 * Reads the entry of any code it is handed, and answers for one that has not
 * arrived yet (awaitingRegistryText). A code it names must be in the first load.
 */
const READS_ANY_CODE = 'lib/errors/get-error-message.ts'

const USE_SERVER_RE = /^(?:\s|\/\/[^\n]*\n|\/\*(?:[^*]|\*(?!\/))*\*\/)*['"]use server['"]/

describe('client code and the first load', () => {
  it('reads by name only the codes whose entries the first load carries', () => {
    const graph = buildGraph(SRC_ROOT)
    const sources = new Map<string, string>()
    const sourceOf = (file: string) => {
      if (!sources.has(file)) sources.set(file, fs.readFileSync(file, 'utf8'))
      return sources.get(file)!
    }
    // Every module a client module reaches statically. A server action's
    // module stays on the server, so the walk does not go past one.
    const reached = new Set<string>()
    const queue = [...graph].filter(([, node]) => node.client).map(([file]) => file)
    while (queue.length) {
      const file = queue.shift()!
      if (reached.has(file)) continue
      reached.add(file)
      if (USE_SERVER_RE.test(sourceOf(file))) continue
      for (const next of graph.get(file)?.edges ?? []) {
        if (!next.startsWith('bare:') && !reached.has(next)) queue.push(next)
      }
    }
    expect(reached.has(path.join(SRC_ROOT, 'lib/errors/get-error-message.ts'))).toBe(true)

    const findings: string[] = []
    for (const file of reached) {
      const relative = path.relative(SRC_ROOT, file).split(path.sep).join('/')
      if (relative === 'lib/errors/structured-errors.ts' || relative in READS_AFTER_LOAD) continue
      for (const call of sourceOf(file).matchAll(/\bgetErrorEntry\(([^)]*)\)/g)) {
        const named = /^(['"`])([A-Z0-9_]+)\1$/.exec(call[1].trim())
        if (named) {
          if (!FIRST_LOAD.has(named[2])) findings.push(`${relative}: getErrorEntry('${named[2]}')`)
        } else if (relative !== READS_ANY_CODE) {
          findings.push(`${relative}: getErrorEntry(${call[1].trim()})`)
        }
      }
    }
    expect(
      findings,
      'A client module reads a registry entry the browser has only after the page. Read the sentence through ' +
        'getErrorMessage(), add a code read by name to FIRST_LOAD_ERROR_CODES in src/lib/errors/structured-errors.ts, ' +
        'or read only once loadErrorTexts() has resolved and list the module in READS_AFTER_LOAD here.',
    ).toEqual([])
    // Each listed module still reads the registry: an entry that no longer does is dropped from the list.
    for (const listed of Object.keys(READS_AFTER_LOAD)) {
      expect(sourceOf(path.join(SRC_ROOT, listed)), listed).toMatch(/\bgetErrorEntry\(/)
    }
  })
})
