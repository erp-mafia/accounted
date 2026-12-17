#!/usr/bin/env node
/**
 * Guard: a Supabase read on a money path whose `error` is dropped.
 *
 * supabase-js does not throw. A read that fails for a moment (a statement
 * timeout, a dropped connection) answers `{ data: null, error }`, and code
 * that takes only `data` reads the failure as "there is nothing": no
 * registration verifikat, no earlier payment, no VAT registration on file.
 * Where that answer decided a booking it booked VAT for a company outside the
 * VAT register, posted the same accrual twice and let a rättelse move a bank
 * row's money to another account (#5380, #5381, #5389).
 *
 * Flagged, in the money paths below (tests and generated files excluded), for
 * a PostgREST read (`.from(...).select(...)`, `.rpc(...)` or `readInSlices(...)`,
 * which answers the same way):
 *   - `const { data } = await <read>` (also `count`), with no `error` taken;
 *   - the same with `error` renamed to a name that starts with `_`;
 *   - the same element of `const [{ data }, ...] = await Promise.all([<read>, ...])`;
 *   - `(await <read>).data`, and `<read>.then(({ data }) => ...)`.
 * The read may be a variable (`const query = supabase.from(...)...`) declared
 * in an enclosing block, or a filter's answer that is chained on
 * (`onlyOpen(supabase.from(...).select(...)).limit(1)`).
 *
 * Not flagged, because nothing is known to be dropped:
 *   - `const read = await ...`, whatever follows: the error is in `read`. Code
 *     that then never looks at `read.error` is the same bug, and this guard
 *     does not see it;
 *   - a rest element (`{ data, ...rest }`), and a chain with `.throwOnError()`;
 *   - a write (`.insert/.update/.upsert/.delete`, with or without `.select()`),
 *     storage, auth, and a helper that returns `{ data }` of its own.
 *
 * Where ignoring the error is right (the answer only fills a label), say so
 * on the line the read is taken, or above it or its statement:
 *   // read-error-ignored: <why a failed read may pass for an empty one here>
 * A marker without a reason does not count, and one marker covers one read.
 *
 * Ratchet: per file count, a file may only go down and a new file may not
 * introduce one.
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

export const DROPPED_READ_ERROR_HINT = [
  'Take `error` too and stop on it before the answer is used: return the code the door already has, or',
  'throw dbError(error, ...) (src/lib/errors/db-error.ts). A list can be read with fetchAllRows(), which throws.',
  'Where a missing row is a normal answer, read with .maybeSingle(): .single() answers it as an error.',
  'Where a failed read may pass for an empty one, say why on the line above:',
  '  // read-error-ignored: <reason>',
]

const AREAS =
  'bookkeeping|bokslut|core/bookkeeping|expenses|invoices|payments|pending-operations|reconciliation|salary|supplier-invoices|tax|transactions|vat'
/** The API folders that serve those areas: the session routes and the v1 routes name some of them differently. */
const ROUTES =
  'accrual-schedules|betala|bookkeeping|expense-claims|fiscal-periods|invoices|journal-entries|payment-orders|payments|' +
  'pending-operations|reconciliation|recurring-invoice-schedules|salary|salary-runs|skatteverket/tax-payments|' +
  'supplier-invoices|supplier-payment-batches|tax-deadlines|transactions|vat'
const MONEY_PATH = new RegExp(`^(?:lib/(?:${AREAS})|app/api/(?:v1/companies/\\[companyId\\]/)?(?:${ROUTES}))/`)

const SCANNED_DIRS = ['lib', 'app/api']
const IGNORE_DIRS = new Set(['node_modules', '__tests__', '__fixtures__', '_generated'])
const GENERATED_HEADER = /AUTO-GENERATED|@generated|DO NOT EDIT/
const MARKER = /(?:\/\/|\/\*|^\s*\*)\s*read-error-ignored:\s*[^\s*<]/

function* walk(dir) {
  if (!fs.existsSync(dir)) return
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) yield* walk(full)
    else if (/\.tsx?$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) yield full
  }
}

/** The expression under parentheses, casts and non-null marks. */
function unwrap(expr) {
  while (
    ts.isParenthesizedExpression(expr) ||
    ts.isAsExpression(expr) ||
    ts.isNonNullExpression(expr) ||
    ts.isSatisfiesExpression(expr) ||
    ts.isTypeAssertionExpression(expr)
  ) {
    expr = expr.expression
  }
  return expr
}

/** Whether a declared name, plain or destructured, binds `name`. */
function binds(bound, name) {
  if (ts.isIdentifier(bound)) return bound.text === name
  return bound.elements.some((element) => ts.isBindingElement(element) && binds(element.name, name))
}

/**
 * What `name` was declared as, from its nearest declaration. Null when that
 * one says nothing about a query (a parameter, a destructured value, a loop or
 * catch variable): an outer query of the same name is not the one awaited.
 */
function initializerOf(name, from) {
  for (let node = from.parent; node; node = node.parent) {
    if (ts.isFunctionLike(node) && node.parameters.some((p) => binds(p.name, name))) return null
    if (ts.isCatchClause(node) && node.variableDeclaration && binds(node.variableDeclaration.name, name)) return null
    const lists = []
    if (ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node)) {
      if (node.initializer && ts.isVariableDeclarationList(node.initializer)) lists.push(node.initializer)
    } else if (ts.isBlock(node) || ts.isSourceFile(node) || ts.isCaseOrDefaultClause(node)) {
      for (const statement of node.statements) if (ts.isVariableStatement(statement)) lists.push(statement.declarationList)
    }
    for (const { declarations } of lists) {
      const declaration = declarations.find((d) => binds(d.name, name))
      if (declaration) return ts.isIdentifier(declaration.name) ? (declaration.initializer ?? null) : null
    }
  }
  return null
}

const WRITES = ['insert', 'update', 'upsert', 'delete']

/**
 * Whether awaiting `expr` answers a PostgREST `{ data, error }` of a read.
 * `called` is what the chain calls on the way down to its root.
 */
function isRead(expr, called = new Set(), depth = 0) {
  if (depth > 5) return false
  expr = unwrap(expr)
  // Either branch: `cond ? <read> : Promise.resolve({ data: null })` drops the read's error too.
  if (ts.isConditionalExpression(expr)) {
    return isRead(expr.whenTrue, new Set(called), depth + 1) || isRead(expr.whenFalse, new Set(called), depth + 1)
  }
  if (ts.isIdentifier(expr)) {
    const initializer = initializerOf(expr.text, expr)
    // An awaited initializer is an answer already, never a query.
    return !!initializer && !ts.isAwaitExpression(unwrap(initializer)) && isRead(initializer, called, depth + 1)
  }
  if (!ts.isCallExpression(expr)) return false
  const callee = unwrap(expr.expression)
  // `filterOwed(supabase.from(...).select(...)).order(...)`: a filter that is
  // handed the query and whose answer is chained on is a query itself. Awaited
  // as it is, the helper's answer is its own and nothing is known about it.
  if (ts.isIdentifier(callee) && callee.text === 'readInSlices') return called.size === 0
  if (ts.isIdentifier(callee)) return called.size > 0 && expr.arguments.length > 0 && isRead(expr.arguments[0], called, depth + 1)
  if (!ts.isPropertyAccessExpression(callee)) return false
  const method = callee.name.text
  // Not PostgREST's answer any more, or one that throws.
  if (method === 'then' || method === 'catch' || method === 'throwOnError') return false
  if (method === 'rpc') return true
  if (method === 'from') {
    const receiver = unwrap(callee.expression)
    const isStorage = ts.isPropertyAccessExpression(receiver) && receiver.name.text === 'storage'
    return !isStorage && called.has('select') && !WRITES.some((write) => called.has(write))
  }
  called.add(method)
  return isRead(callee.expression, called, depth)
}

/** `await <read>`, or a choice with one in a branch: `cond ? { data: null } : await <read>`. */
function isAwaitedRead(expr) {
  expr = unwrap(expr)
  if (ts.isConditionalExpression(expr)) return isAwaitedRead(expr.whenTrue) || isAwaitedRead(expr.whenFalse)
  return ts.isAwaitExpression(expr) && isRead(expr.expression)
}

/** The binding takes `data` or `count` and lets `error` go. */
function dropsError(pattern) {
  if (!ts.isObjectBindingPattern(pattern)) return false
  let takesAnswer = false
  for (const element of pattern.elements) {
    if (element.dotDotDotToken) return false
    const named = element.propertyName ?? element.name
    // `{ 'error': readError }` takes it as `{ error: readError }` does.
    const key = ts.isIdentifier(named) || ts.isStringLiteral(named) ? named.text : null
    if (key === 'data' || key === 'count') takesAnswer = true
    if (key === 'error' && !(ts.isIdentifier(element.name) && element.name.text.startsWith('_'))) return false
  }
  return takesAnswer
}

/** [{ line }] for every dropped read error in one source text. */
export function findDroppedReadErrorsInSource(fileName, src) {
  if (!/\bawait\b|\bthen\b/.test(src)) return []
  const source = ts.createSourceFile(fileName, src, ts.ScriptTarget.Latest, true, fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const lines = src.split('\n')
  const lineAt = (pos) => source.getLineAndCharacterOfPosition(pos).line
  const findings = []

  /**
   * A marker stands beside the site, or above it or its statement. Each is
   * spent on the first read it covers, so a read added to a marked statement
   * later still needs its own.
   */
  const spent = new Set()
  const takeMarker = (line) => {
    if (spent.has(line) || !MARKER.test(lines[line])) return false
    spent.add(line)
    return true
  }
  const isMarked = (node) => {
    const at = lineAt(node.getStart(source))
    let statement = node
    while (statement.parent && !ts.isStatement(statement)) statement = statement.parent
    if (takeMarker(at)) return true
    for (const start of new Set([at, lineAt(statement.getStart(source))])) {
      for (let line = start - 1; line >= 0 && /^\s*(?:\/\/|\/\*|\*)/.test(lines[line]); line--) {
        if (takeMarker(line)) return true
      }
    }
    return false
  }
  const report = (node) => {
    if (!isMarked(node)) findings.push({ line: lineAt(node.getStart(source)) + 1 })
  }

  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const initializer = unwrap(node.initializer)
      if (dropsError(node.name)) {
        if (isAwaitedRead(initializer)) report(node)
      } else if (ts.isAwaitExpression(initializer)) {
        const awaited = unwrap(initializer.expression)
        if (
          ts.isArrayBindingPattern(node.name) &&
          ts.isCallExpression(awaited) &&
          awaited.expression.getText(source) === 'Promise.all' &&
          awaited.arguments.length === 1 &&
          ts.isArrayLiteralExpression(awaited.arguments[0])
        ) {
          const reads = awaited.arguments[0].elements
          for (const [index, element] of node.name.elements.entries()) {
            // Past a spread the positions no longer line up.
            if (!reads[index] || ts.isSpreadElement(reads[index])) break
            if (ts.isBindingElement(element) && dropsError(element.name) && isRead(reads[index])) report(element)
          }
        }
      }
    } else if (ts.isPropertyAccessExpression(node) && (node.name.text === 'data' || node.name.text === 'count')) {
      if (isAwaitedRead(node.expression)) report(node)
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'then') {
      const [handler] = node.arguments
      const param = handler && (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler)) ? handler.parameters[0] : undefined
      if (param && dropsError(param.name) && isRead(node.expression.expression)) report(param)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return findings
}

/** [{ file, line }] for every dropped read error on a money path under `root` (the src directory). */
export function findDroppedReadErrors(root) {
  const findings = []
  for (const dir of SCANNED_DIRS) {
    for (const full of walk(path.join(root, dir))) {
      const file = path.relative(root, full).split(path.sep).join('/')
      if (!MONEY_PATH.test(file)) continue
      const src = fs.readFileSync(full, 'utf8')
      if (GENERATED_HEADER.test(src.slice(0, 600))) continue
      for (const finding of findDroppedReadErrorsInSource(file, src)) findings.push({ file, ...finding })
    }
  }
  return findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src')
  const started = Date.now()
  const findings = findDroppedReadErrors(root)
  for (const f of findings) console.log(`src/${f.file}:${f.line}`)
  console.log(`${findings.length} dropped read error(s) in ${new Set(findings.map((f) => f.file)).size} file(s), ${Date.now() - started} ms`)
}
