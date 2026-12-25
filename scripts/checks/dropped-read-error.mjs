#!/usr/bin/env node
/**
 * Guard: a Supabase read on a path that decides money, a booking or a filing,
 * or one that looks up a key, a link or a token, whose `error` is dropped.
 *
 * supabase-js does not throw. A read that fails for a moment (a statement
 * timeout, a dropped connection) answers `{ data: null, error }`, and code
 * that takes only `data` reads the failure as "there is nothing": no
 * registration verifikat, no earlier payment, no VAT registration on file.
 * Where that answer decided a booking it booked VAT for a company outside the
 * VAT register, posted the same accrual twice and let a rättelse move a bank
 * row's money to another account (#5380, #5381, #5389). Where it looked up a
 * link by its token, a link that works was called no longer valid
 * (src/lib/auth/credential-unread.ts).
 *
 * Scanned (tests and generated files excluded): the money areas under lib/
 * (AREAS: bookkeeping, invoices, payments, salary, VAT and the rest), the
 * filing, import and commerce paths that book or file on their own
 * (skatteverket, import, operations, pos-sales, webshop-orders, bolaget,
 * collections, booking-review, posting, customer-loss, spend, the event
 * handlers and the v1 API helpers), the API routes that serve them (ROUTES,
 * also under v1/companies/[companyId]/), and the skatteverket, bolagsverket
 * and mcp-server extensions. The same for the connections to a previous
 * accounting system (lib/providers, the arcim-migration extension), where a
 * read that failed told a customer to make a working connection again, and for
 * the cloud-backup extension, where one would send the backup to a new folder,
 * and for the whatsapp-inbox extension, where one would skip a receipt for good.
 * Everywhere else under lib/, app/ and extensions/, only the reads that find a
 * row by what somebody presented, or take the stored secret it is compared
 * with (CREDENTIAL_LOOKUP).
 *
 * Flagged, for a PostgREST read (`.from(...).select(...)`, `.rpc(...)` or
 * `readInSlices(...)`, which answers the same way):
 *   - `const { data } = await <read>` (also `count`), with no `error` taken;
 *   - the same with `error` renamed to a name that starts with `_`;
 *   - the same element of `const [{ data }, ...] = await Promise.all([<read>, ...])`;
 *   - `(await <read>).data`, and `<read>.then(({ data }) => ...)`;
 *   - the answer kept whole and never checked: `const read = await <read>`
 *     (also `let`, and an element of `const [a, b] = await Promise.all([...])`)
 *     where the code takes `read.data` or `read.count` (or destructures it
 *     without `error`) and never reads `read.error`.
 * The read may be a variable (`const query = supabase.from(...)...`) declared
 * in an enclosing block, a filter's answer that is chained on
 * (`onlyOpen(supabase.from(...).select(...)).limit(1)`), or stand inside a
 * wrapper that answers what the read answers (HANDS_ANSWER_ON:
 * `queryInExecutionBudget(supabase.from(...).select(...), options)`).
 *
 * Not flagged, because nothing is known to be dropped:
 *   - a kept answer that is handed on whole: passed to a call
 *     (`requirePeriod(read)`), put into an array or object
 *     (`for (const r of [a, b]) if (r.error) ...`), spread, returned, or given
 *     another name. Whoever receives it may check the error;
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
  'Take `error` too (on a kept answer, read `read.error`) and stop on it before the answer is used: return the code',
  'the door already has, or throw dbError(error, ...) (src/lib/errors/db-error.ts). A list can be read with',
  'fetchAllRows(), which throws.',
  'Where a missing row is a normal answer, read with .maybeSingle(): .single() answers it as an error.',
  'Where a failed read may pass for an empty one, say why on the line above:',
  '  // read-error-ignored: <reason>',
]

const AREAS =
  'api/v1|bokslut|bolaget|booking-review|bookkeeping|collections|core/bookkeeping|customer-loss|events/handlers|expenses|' +
  'import|invoices|operations|payments|pending-operations|pos-sales|posting|providers|reconciliation|salary|skatteverket|' +
  'spend|supplier-invoices|tax|transactions|vat|webshop-orders'
/** The API folders that serve those areas: the session routes and the v1 routes name some of them differently. */
const ROUTES =
  'accrual-schedules|betala|bookkeeping|expense-claims|extensions|fiscal-periods|import|invoices|journal-entries|' +
  'payment-orders|payments|pending-operations|pos-sales|reconciliation|recurring-invoice-schedules|reports/vat-declaration|' +
  'salary|salary-runs|skatteverket|supplier-invoices|supplier-payment-batches|tax-deadlines|transactions|vat|webshop-orders'
/**
 * The extensions that file with Skatteverket and Bolagsverket, book through the
 * MCP tools, bring in the books of a previous system, store the backup or take
 * in receipts from the chat.
 */
const EXTENSIONS = 'arcim-migration|bolagsverket|cloud-backup|mcp-server|skatteverket|whatsapp-inbox'
const MONEY_PATH = new RegExp(
  `^(?:lib/(?:${AREAS})|app/api/(?:v1/companies/\\[companyId\\]/)?(?:${ROUTES})|extensions/general/(?:${EXTENSIONS}))/`,
)

/**
 * A filter on the hash of a key, a link's token, a sitting or a code, or on
 * the token of a calendar feed or a payment reminder; or a read of a secret
 * column.
 */
const CREDENTIAL_LOOKUP =
  /\.(?:eq|contains)\(\s*['"](?:(?:\w+_)?(?:token|key|session|code)_hash(?:es)?|(?:feed|action)_token)['"]|\.select\(\s*['"`][^'"`]*\b(?:\w+_)?secret\b/

const SCANNED_DIRS = ['lib', 'app', 'extensions']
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

/** Wrappers that hold a query to a deadline and answer what it answers, its `error` included. */
const HANDS_ANSWER_ON = new Set(['queryInExecutionBudget', 'withinMigrationDeadline'])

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
  if (ts.isIdentifier(callee) && HANDS_ANSWER_ON.has(callee.text)) {
    return called.size === 0 && expr.arguments.length > 0 && isRead(expr.arguments[0], called, depth + 1)
  }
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

/** The block a declaration's name is seen in. */
function scopeOf(declaration) {
  for (let node = declaration.parent; node; node = node.parent) {
    if (ts.isBlock(node) || ts.isSourceFile(node) || ts.isCaseOrDefaultClause(node)) return node
  }
  return declaration.getSourceFile()
}

/** Whether `node`, a function, block or loop inside the scope, declares `name` again for its own body. */
function redeclares(node, name) {
  if (ts.isFunctionLike(node) && node.parameters.some((p) => binds(p.name, name))) return true
  if (ts.isCatchClause(node) && node.variableDeclaration && binds(node.variableDeclaration.name, name)) return true
  if ((ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node)) && node.initializer) {
    if (ts.isVariableDeclarationList(node.initializer) && node.initializer.declarations.some((d) => binds(d.name, name))) return true
  }
  if (ts.isBlock(node) || ts.isCaseOrDefaultClause(node)) {
    return node.statements.some((s) => ts.isVariableStatement(s) && s.declarationList.declarations.some((d) => binds(d.name, name)))
  }
  return false
}

/**
 * `const read = await <read>`: whether the code takes `read.data` or
 * `read.count` and never reads `read.error`. Handing the whole answer on (an
 * argument, an array or object, a spread, a return, another name) counts as
 * checked: the error goes with it.
 */
function keptAnswerDropsError(nameNode, declaration) {
  const name = nameNode.text
  const scope = scopeOf(declaration)
  let answered = false
  let checked = false
  const visit = (node) => {
    if (checked) return
    if (node !== scope && redeclares(node, name)) return
    if (ts.isIdentifier(node) && node.text === name && node !== nameNode) {
      const parent = node.parent
      // A property or key of that name, not the answer.
      if (
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        ((ts.isPropertyAssignment(parent) || ts.isBindingElement(parent) || ts.isPropertyDeclaration(parent)) && parent.propertyName === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node)
      ) {
        return
      }
      // `read = await <another read>` gives the name a new answer; its uses are the same uses.
      if (ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) return
      let use = node
      while (
        ts.isParenthesizedExpression(use.parent) ||
        ts.isNonNullExpression(use.parent) ||
        ts.isAsExpression(use.parent) ||
        ts.isSatisfiesExpression(use.parent)
      ) {
        use = use.parent
      }
      const at = use.parent
      if (ts.isPropertyAccessExpression(at) && at.expression === use) {
        const key = at.name.text
        if (key === 'error') checked = true
        else if (key === 'data' || key === 'count') answered = true
        return
      }
      if (ts.isVariableDeclaration(at) && at.initializer === use && ts.isObjectBindingPattern(at.name)) {
        if (dropsError(at.name)) answered = true
        else checked = true
        return
      }
      // Handed on whole, or used in a way this guard does not read.
      checked = true
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(scope)
  return answered && !checked
}

/** [{ line }] for every dropped read error in one source text; with `only`, of the statements it matches. */
export function findDroppedReadErrorsInSource(fileName, src, only = null) {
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
  const statementOf = (node) => {
    let statement = node
    while (statement.parent && !ts.isStatement(statement)) statement = statement.parent
    return statement
  }
  const isMarked = (node) => {
    const at = lineAt(node.getStart(source))
    if (takeMarker(at)) return true
    for (const start of new Set([at, lineAt(statementOf(node).getStart(source))])) {
      for (let line = start - 1; line >= 0 && /^\s*(?:\/\/|\/\*|\*)/.test(lines[line]); line--) {
        if (takeMarker(line)) return true
      }
    }
    return false
  }
  const report = (node) => {
    if (only && !only.test(statementOf(node).getText(source))) return
    if (!isMarked(node)) findings.push({ line: lineAt(node.getStart(source)) + 1 })
  }

  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const initializer = unwrap(node.initializer)
      if (dropsError(node.name)) {
        if (isAwaitedRead(initializer)) report(node)
      } else if (ts.isIdentifier(node.name)) {
        if (isAwaitedRead(initializer) && keptAnswerDropsError(node.name, node)) report(node)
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
            if (!ts.isBindingElement(element) || !isRead(reads[index])) continue
            if (dropsError(element.name)) report(element)
            else if (ts.isIdentifier(element.name) && keptAnswerDropsError(element.name, element)) report(element)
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

/**
 * [{ file, line }] under `root` (the src directory): every dropped read error
 * on a money path, and elsewhere those of a credential lookup.
 */
export function findDroppedReadErrors(root) {
  const findings = []
  for (const dir of SCANNED_DIRS) {
    for (const full of walk(path.join(root, dir))) {
      const file = path.relative(root, full).split(path.sep).join('/')
      const only = MONEY_PATH.test(file) ? null : CREDENTIAL_LOOKUP
      const src = fs.readFileSync(full, 'utf8')
      if (only && !only.test(src)) continue
      if (GENERATED_HEADER.test(src.slice(0, 600))) continue
      for (const finding of findDroppedReadErrorsInSource(file, src, only)) findings.push({ file, ...finding })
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
