/**
 * The server copy of the error registry (scripts/build/structured-errors-
 * server-loader.js, applied by next.config.ts in a production build) answers
 * exactly like the real module, and builds no entry while it loads. Runs
 * against the real src/lib/errors/structured-errors.ts, so a new code is
 * covered without touching this file.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import zlib from 'node:zlib'
import * as real from '@/lib/errors/structured-errors'

const require = createRequire(import.meta.url)
const { serverCatalogSource } = require('../build/structured-errors-server-loader.js') as {
  serverCatalogSource: (source: string, fileName?: string) => string
}
const SOURCE_PATH = path.resolve(__dirname, '../../src/lib/errors/structured-errors.ts')

let dir: string
let copy: typeof real
let source: string

beforeAll(async () => {
  source = fs.readFileSync(SOURCE_PATH, 'utf8')
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'structured-errors-server-'))
  const file = path.join(dir, 'structured-errors.mjs')
  fs.writeFileSync(file, serverCatalogSource(source))
  copy = (await import(/* @vite-ignore */ pathToFileURL(file).href)) as typeof real
})
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

describe('the server copy of the error registry', () => {
  it('exports what the module exports', () => {
    expect(Object.keys(copy).sort()).toEqual(Object.keys(real).sort())
  })

  it('has every code in order, each with its whole entry, remediation included', () => {
    const codes = real.listErrorCodes()
    expect(codes.length).toBeGreaterThan(2000)
    expect(copy.listErrorCodes()).toEqual(codes)
    for (const code of codes) expect(copy.getErrorEntry(code), code).toEqual(real.getErrorEntry(code))
  })

  it('answers the same for a code nobody registered', () => {
    for (const code of ['NOT_A_CODE', '', 'toString']) {
      expect(typeof copy.getErrorEntry(code)).toBe(typeof real.getErrorEntry(code))
      expect(copy.hasErrorEntry(code)).toBe(real.hasErrorEntry(code))
    }
  })

  it('answers the same for a conflict the database names and for a refusal reason', () => {
    for (const code of [...real.listErrorCodes(), 'toString', '', undefined, 7]) {
      expect(copy.conflictCode(code)).toBe(real.conflictCode(code))
    }
    expect(copy.SI_CREATE_INVALID_INPUT_REASONS).toEqual(real.SI_CREATE_INVALID_INPUT_REASONS)
    for (const reason of [...Object.keys(real.SI_CREATE_INVALID_INPUT_REASONS), 'toString', undefined]) {
      expect(copy.siCreateInvalidInputMessages({ reason })).toEqual(real.siCreateInvalidInputMessages({ reason }))
    }
    expect(copy.siCreateInvalidInputMessages(null)).toBeNull()
    expect(copy.FIRST_LOAD_ERROR_CODES).toEqual(real.FIRST_LOAD_ERROR_CODES)
  })

  it('unpacks the entries when the first is asked for, and once', async () => {
    const unpack = vi.spyOn(zlib, 'brotliDecompressSync')
    const file = path.join(dir, 'counted.mjs')
    // The default import is the object the spy sits on; a named import is bound past it.
    const counted = serverCatalogSource(source).replace("import { brotliDecompressSync } from 'node:zlib'", "import zlib from 'node:zlib'\nconst brotliDecompressSync = (data) => zlib.brotliDecompressSync(data)")
    expect(counted).toContain('zlib.brotliDecompressSync(data)')
    fs.writeFileSync(file, counted)
    const fresh = (await import(/* @vite-ignore */ pathToFileURL(file).href)) as typeof real
    expect(unpack).not.toHaveBeenCalled()
    fresh.getErrorEntry('CONFLICT')
    fresh.hasErrorEntry('CONFLICT')
    expect(unpack).toHaveBeenCalledTimes(1)
    unpack.mockRestore()
  })
})
