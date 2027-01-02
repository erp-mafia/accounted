import ts from 'typescript'
import { resolveImport } from './unwired-export.mjs'

/**
 * A one-time link used up by opening the page.
 *
 * Mail scanners and link previews open every address in a message, scripts
 * and all. A page that spends its token as soon as it loads hands the one use
 * to them, and the person who clicks later meets a dead link.
 *
 * Flagged: a page that reads a token from its address and an effect of which
 * (or a function it calls, up to three steps, across files) sends a request
 * that changes something (POST, PUT, PATCH, DELETE) with that token.
 */

const CODE = /^src\/.*\.tsx?$/
const NOT_SHIPPED = /\.test\.tsx?$|(?:^|\/)(?:__tests__|__mocks__)\//
const SCREEN = /^src\/(?:app|components|extensions)\//
const CHANGES = /^['"`](?:POST|PUT|PATCH|DELETE)['"`]$/
const TOKEN = /^(?:token|tokenHash|token_hash|code|inviteToken|otp)$/i
const FROM_ADDRESS = /searchParams(?:\(\))?\??\.get\(\s*['"](?:token|token_hash|code|invite|t)['"]|params\.token|\btoken\s*:\s*string|\{\s*token\b/i
const ADDRESS = /(?:params|query)(?:\(\))?$/i
const STEPS = 3

export default {
  rule: 'link-token-on-load',
  says: 'A page opened from a one-time link spends the token when the person acts, never when it loads.',
  why: 'Mail scanners opened the password reset link, the page checked the token at once, and the link was dead when its owner clicked.',
  fix: 'Send the token from the button or the form. An effect may read what the link is about (GET), not use it up.',
  wants: (file) => CODE.test(file) && !NOT_SHIPPED.test(file),
  load(file, text, ast) {
    if (!/use(?:Layout)?Effect\b/.test(text) && !/method:\s*['"`](?:POST|PUT|PATCH|DELETE)/.test(text)) return null
    return pageFacts(ast(), SCREEN.test(file) && FROM_ADDRESS.test(text))
  },
  find,
}

/** The functions of a file, its effects and imports; for each body what it calls and what it sends, and whether the token goes along. */
function pageFacts(source, fromAddress) {
  const functions = {}
  const imports = {}
  const effects = []
  for (const node of source.statements) {
    if (!ts.isImportDeclaration(node) || !node.importClause?.namedBindings || !ts.isNamedImports(node.importClause.namedBindings)) continue
    for (const one of node.importClause.namedBindings.elements) imports[one.name.text] = { from: node.moduleSpecifier.text, name: (one.propertyName ?? one.name).text }
  }
  const isAddress = (node) => ADDRESS.test(node.getText(source))
  /** `params.get('t')`: the token, whatever the variable it lands in is called. */
  const readsAddress = (node) =>
    ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && isAddress(node.expression.expression) && FROM_ADDRESS.test(`searchParams.get(${node.arguments[0]?.getText(source)}`)
  const fromLink = new Set()
  const collect = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const value = ts.isBinaryExpression(node.initializer) ? node.initializer.left : node.initializer
      if (readsAddress(value)) fromLink.add(node.name.text)
    }
    ts.forEachChild(node, collect)
  }
  if (fromAddress) collect(source)

  const body = (root) => {
    const known = { calls: new Map(), sends: [] }
    const holders = new Set(fromLink)
    /** Whether the token is in `node`, by its name or in something made with it. `params.code` is the token, `error.code` is not. */
    const holds = (node) => {
      if (ts.isIdentifier(node)) return TOKEN.test(node.text) || holders.has(node.text)
      if (ts.isPropertyAccessExpression(node) && node.name.text.toLowerCase() === 'code') return isAddress(node.expression) || holds(node.expression)
      return readsAddress(node) || (ts.forEachChild(node, (child) => holds(child) || undefined) ?? false)
    }
    /** The variable at the root of `form.append`, `payload.token` or `body` now holds the token. */
    const handTo = (node) => {
      let at = node
      while (ts.isPropertyAccessExpression(at) || ts.isElementAccessExpression(at)) at = at.expression
      if (ts.isIdentifier(at)) holders.add(at.text)
    }
    const visit = (node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && holds(node.initializer)) holders.add(node.name.text)
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && holds(node.right)) handTo(node.left)
      if (ts.isCallExpression(node)) {
        if (ts.isPropertyAccessExpression(node.expression) && /^(?:append|set)$/.test(node.expression.name.text) && node.arguments.slice(1).some(holds)) handTo(node.expression.expression)
        const token = node.arguments.some(holds)
        if (ts.isIdentifier(node.expression)) known.calls.set(node.expression.text, token || known.calls.get(node.expression.text) === true)
        const [url, options] = node.arguments
        if (options && ts.isObjectLiteralExpression(options) && url.getText(source).includes('/api/')) {
          const method = options.properties.find((one) => one.name?.getText(source) === 'method')?.initializer?.getText(source) ?? ''
          if (CHANGES.test(method)) known.sends.push({ url: url.getText(source), token })
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(root)
    return known
  }
  const visit = (node) => {
    if (ts.isFunctionDeclaration(node) && node.name) functions[node.name.text] = body(node)
    else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const wrapped = ts.isCallExpression(node.initializer) && /^(?:React\.)?useCallback$/.test(node.initializer.expression.getText(source))
      const value = wrapped ? node.initializer.arguments[0] : node.initializer
      if (value && (ts.isArrowFunction(value) || ts.isFunctionExpression(value))) functions[node.name.text] = body(value)
    } else if (fromAddress && ts.isCallExpression(node) && /^(?:React\.)?use(?:Layout)?Effect$/.test(node.expression.getText(source)) && node.arguments[0]) {
      effects.push({ ...body(node.arguments[0]), line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 })
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return { functions, imports, effects }
}

function find(files) {
  /** What a body sends, itself and through what it calls; `given` when its caller handed it the token. */
  const reach = (file, known, seen, steps, given = false) => {
    const sent = known.sends.map(({ url, token }) => ({ url, token: token || given }))
    if (steps === 0) return sent
    const at = files.get(file)
    for (const [name, token] of known.calls) {
      let next = Object.hasOwn(at.functions, name) ? { file, body: at.functions[name] } : null
      if (!next && Object.hasOwn(at.imports, name)) {
        const other = resolveImport(file, at.imports[name].from, files)
        const functions = files.get(other)?.functions ?? {}
        if (Object.hasOwn(functions, at.imports[name].name)) next = { file: other, body: functions[at.imports[name].name] }
      }
      // Reached before without the token, it is looked at again when it is handed it.
      if (!next || (seen.has(next.body) && (seen.get(next.body) || !token))) continue
      seen.set(next.body, token)
      sent.push(...reach(next.file, next.body, seen, steps - 1, token))
    }
    return sent
  }
  const found = new Map()
  for (const [file, { effects }] of files) {
    for (const effect of effects) {
      for (const { url, token } of reach(file, effect, new Map(), STEPS)) {
        if (token) found.set(`${file} ${url}`, { file, what: url, line: effect.line })
      }
    }
  }
  return [...found.values()]
}
