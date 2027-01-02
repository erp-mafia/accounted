/**
 * Turbopack loader: the server copy of src/lib/errors/structured-errors.ts in
 * a production build.
 *
 * As written, the module makes an object of each of its 2,600 entries while it
 * loads: about 35 ms of CPU and 950 kB of code. A server process pays that
 * before its first answer, once per module graph (the proxy, instrumentation
 * and the route have one each), and a request that succeeds reads no entry.
 * This copy holds the entries as one compressed string: about 2 ms to load,
 * and 10 once, when the first entry is asked for.
 *
 * next.config.ts applies it under the `node` and `production` conditions, so
 * `next dev`, the tests, tsc and ESLint read the real module. It takes no
 * edit: a new code is in the next build. CI checks that its build has it, and
 * scripts/__tests__/structured-errors-server-loader.test.ts compares every
 * code against the module itself.
 */
'use strict'

// A Turbopack (webpack) loader is loaded with require(): CommonJS by contract.
/* eslint-disable @typescript-eslint/no-require-imports */
const { brotliCompressSync, constants } = require('node:zlib')
const { evaluateCatalog, sharedExportsSource } = require('./structured-errors-browser-loader.js')
/* eslint-enable @typescript-eslint/no-require-imports */

/** The server module source for a structured-errors.ts source text. */
function serverCatalogSource(source, fileName = 'structured-errors.ts') {
  const catalog = evaluateCatalog(source, fileName)
  const codes = catalog.listErrorCodes()
  const entries = Object.fromEntries(codes.map((code) => [code, catalog.getErrorEntry(code)]))
  const conflicts = codes.filter((code) => catalog.conflictCode(code) === code)
  // Quality 9: 20 ms here, where 11 takes 800 for a tenth less.
  const packed = brotliCompressSync(JSON.stringify(entries), { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } })

  return `// Server copy of src/lib/errors/structured-errors.ts, emitted by
// scripts/build/structured-errors-server-loader.js.
import { brotliDecompressSync } from 'node:zlib'
${sharedExportsSource(catalog, conflicts)}let registry
function entries() {
  return (registry ??= JSON.parse(brotliDecompressSync(Buffer.from('${packed.toString('base64')}', 'base64')).toString()))
}
export function getErrorEntry(code) {
  return entries()[code]
}
export function hasErrorEntry(code) {
  return code in entries()
}
export function listErrorCodes() {
  return Object.keys(entries())
}
export function loadErrorTexts() {
  return Promise.resolve()
}
`
}

module.exports = function structuredErrorsServerLoader(source) {
  return serverCatalogSource(source, this.resourcePath)
}
module.exports.serverCatalogSource = serverCatalogSource
