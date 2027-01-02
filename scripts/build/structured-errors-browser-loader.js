/**
 * Turbopack loader: the browser copy of src/lib/errors/structured-errors.ts,
 * in two parts.
 *
 * The registry is one module for every runtime: errorResponse() on the server
 * reads httpStatus and remediation, getErrorMessage() in the browser reads the
 * Swedish and English messages. Shipped as written, the whole catalog (about
 * 320 KB minified) went to the browser with every page that can show an
 * error, remediation texts for agents included, which no client code reads
 * from the registry (an API envelope carries its own remediation).
 *
 * next.config.ts applies this loader to that one file under the `browser`
 * condition only. The server gets a copy of its own
 * (structured-errors-server-loader.js); the tests, tsc and ESLint read the
 * real module. The loader evaluates the module (it has no imports) and
 * emits the same functions over the same codes, with every entry field kept
 * except `remediation`, as two modules:
 *
 * - The module itself, in the first load of every page: every code's name,
 *   the conflict names, the supplier invoice refusal reasons, and the whole
 *   entries of FIRST_LOAD_ERROR_CODES and the conflict codes. Until the rest
 *   has arrived, getErrorEntry() answers undefined for any other code, while
 *   hasErrorEntry() and listErrorCodes() answer for every code.
 * - The same file with `?texts` (TEXTS_SPECIFIER): every entry. The first
 *   part fetches it with import() once the page has loaded, or at the first
 *   call of loadErrorTexts() before that, so it is a chunk of its own that no
 *   page waits for, and a new code adds only its name to the first load.
 *   getErrorMessage() answers with the server's sentence in the meantime.
 *
 * Nothing is generated into the repo: a new code is in the browser copy on
 * the next dev compile or build. Both parts come from the one source file, so
 * no cache can hold one part from an older registry than the other.
 *
 * scripts/__tests__/structured-errors-browser-loader.test.ts runs this
 * over the real file and compares every code against the module itself.
 */
'use strict'

// A Turbopack (webpack) loader is loaded with require(): CommonJS by contract.
/* eslint-disable @typescript-eslint/no-require-imports */
const vm = require('node:vm')
const ts = require('typescript')
/* eslint-enable @typescript-eslint/no-require-imports */

/** The module's value exports. A new one fails the build here, never silently in the browser. */
const KNOWN_EXPORTS = [
  'conflictCode',
  'FIRST_LOAD_ERROR_CODES',
  'getErrorEntry',
  'hasErrorEntry',
  'listErrorCodes',
  'loadErrorTexts',
  'SI_CREATE_INVALID_INPUT_REASONS',
  'siCreateInvalidInputMessages',
]

/** Fields the browser copy leaves out: read only by server code. */
const SERVER_ONLY_FIELDS = new Set(['remediation'])

/** How the first part imports the second: the registry file itself, with the query that selects every entry. */
const TEXTS_SPECIFIER = './structured-errors.ts?texts'

function evaluateCatalog(source, fileName) {
  const { outputText } = ts.transpileModule(source, {
    fileName,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  const sandboxModule = { exports: {} }
  const sandboxRequire = (specifier) => {
    throw new Error(
      `structured-errors-browser-loader: ${fileName} imports '${specifier}'. The copies a build makes evaluate ` +
        'the registry standalone; keep the module free of imports or teach the loader to resolve them.',
    )
  }
  vm.runInNewContext(
    outputText,
    { module: sandboxModule, exports: sandboxModule.exports, require: sandboxRequire },
    { filename: fileName },
  )
  const catalog = sandboxModule.exports
  const unknown = Object.keys(catalog).filter((name) => !KNOWN_EXPORTS.includes(name))
  if (unknown.length) {
    throw new Error(
      `structured-errors-browser-loader: ${fileName} exports ${unknown.join(', ')}, which the copies a build makes ` +
        'do not carry. Add it to KNOWN_EXPORTS and to the modules emitted here and in structured-errors-server-loader.js.',
    )
  }
  return catalog
}

/**
 * Every entry as a row, [httpStatus, message_sv, message_en, rest?]: the three
 * fields every entry has, positionally, so 2,000+ entries do not repeat their
 * key names. With them the conflict codes, and the codes of the first part.
 */
function catalogRows(catalog, fileName) {
  const rows = {}
  const conflicts = []
  for (const code of catalog.listErrorCodes()) {
    const { httpStatus, message_sv, message_en, ...more } = catalog.getErrorEntry(code)
    const rest = {}
    for (const [key, value] of Object.entries(more)) {
      if (!SERVER_ONLY_FIELDS.has(key)) rest[key] = value
    }
    rows[code] = Object.keys(rest).length
      ? [httpStatus, message_sv, message_en, rest]
      : [httpStatus, message_sv, message_en]
    if (catalog.conflictCode(code) === code) conflicts.push(code)
  }
  const named = [...(catalog.FIRST_LOAD_ERROR_CODES ?? [])]
  const unregistered = named.filter((code) => !Object.hasOwn(rows, code))
  if (unregistered.length) {
    throw new Error(
      `structured-errors-browser-loader: FIRST_LOAD_ERROR_CODES in ${fileName} names ${unregistered.join(', ')}, ` +
        'which the registry does not have. Remove it from the list or register the code.',
    )
  }
  return { rows, conflicts, firstLoad: [...new Set([...named, ...conflicts])] }
}

/** The exports both the browser and the server copy carry as they are. */
function sharedExportsSource(catalog, conflicts) {
  return `const DB_CONFLICTS = new Set(${JSON.stringify(conflicts)})
export const FIRST_LOAD_ERROR_CODES = JSON.parse(${JSON.stringify(JSON.stringify(catalog.FIRST_LOAD_ERROR_CODES ?? []))})
export const SI_CREATE_INVALID_INPUT_REASONS = JSON.parse(${JSON.stringify(JSON.stringify(catalog.SI_CREATE_INVALID_INPUT_REASONS ?? {}))})
export function conflictCode(dbMessage) {
  return typeof dbMessage === 'string' && DB_CONFLICTS.has(dbMessage) ? dbMessage : 'CONFLICT'
}
export function siCreateInvalidInputMessages(details) {
  const reason = details == null ? undefined : details.reason
  if (typeof reason !== 'string' || !Object.hasOwn(SI_CREATE_INVALID_INPUT_REASONS, reason)) return null
  return SI_CREATE_INVALID_INPUT_REASONS[reason]
}
`
}

/** The first part: the browser module source for a structured-errors.ts source text. */
function browserCatalogSource(source, fileName = 'structured-errors.ts') {
  const catalog = evaluateCatalog(source, fileName)
  const { rows, conflicts, firstLoad } = catalogRows(catalog, fileName)
  const firstLoadRows = {}
  for (const code of firstLoad) firstLoadRows[code] = rows[code]

  return `// Browser copy of src/lib/errors/structured-errors.ts, emitted by
// scripts/build/structured-errors-browser-loader.js: the part in the first load.
${sharedExportsSource(catalog, conflicts)}const CODES = JSON.parse(${JSON.stringify(JSON.stringify(Object.keys(rows)))})
const KNOWN = {}
for (const code of CODES) KNOWN[code] = true
const REGISTRY = {}
function install(rows) {
  for (const code of Object.keys(rows)) {
    const [httpStatus, message_sv, message_en, rest] = rows[code]
    REGISTRY[code] = { httpStatus, message_sv, message_en, ...rest }
  }
}
install(JSON.parse(${JSON.stringify(JSON.stringify(firstLoadRows))}))
let complete = false
let loading = null
export function loadErrorTexts() {
  if (complete) return Promise.resolve()
  if (!loading) {
    loading = import(${JSON.stringify(TEXTS_SPECIFIER)}).then(
      (texts) => {
        install(texts.ROWS)
        complete = true
      },
      () => {
        loading = null
      },
    )
  }
  return loading
}
export function getErrorEntry(code) {
  return REGISTRY[code]
}
export function hasErrorEntry(code) {
  return code in KNOWN
}
export function listErrorCodes() {
  return CODES.slice()
}
// The other entries once the page has loaded: no page waits for them.
if (typeof window !== 'undefined') {
  const start = () => {
    loadErrorTexts()
  }
  if (document.readyState === 'complete') setTimeout(start, 0)
  else window.addEventListener('load', start, { once: true })
}
`
}

/** The second part, for the `?texts` request of the same file: every entry. */
function browserTextsSource(source, fileName = 'structured-errors.ts') {
  const { rows } = catalogRows(evaluateCatalog(source, fileName), fileName)
  return `// Every entry of src/lib/errors/structured-errors.ts but remediation, emitted by
// scripts/build/structured-errors-browser-loader.js: the part the browser loads after the page.
export const ROWS = JSON.parse(${JSON.stringify(JSON.stringify(rows))})
`
}

/** Whether a request's query (`?texts`, as TEXTS_SPECIFIER asks) selects the second part. */
function isTextsQuery(query) {
  return new URLSearchParams(query ?? '').has('texts')
}

module.exports = function structuredErrorsBrowserLoader(source) {
  return isTextsQuery(this.resourceQuery)
    ? browserTextsSource(source, this.resourcePath)
    : browserCatalogSource(source, this.resourcePath)
}
module.exports.browserCatalogSource = browserCatalogSource
module.exports.evaluateCatalog = evaluateCatalog
module.exports.sharedExportsSource = sharedExportsSource
module.exports.browserTextsSource = browserTextsSource
module.exports.isTextsQuery = isTextsQuery
module.exports.TEXTS_SPECIFIER = TEXTS_SPECIFIER
