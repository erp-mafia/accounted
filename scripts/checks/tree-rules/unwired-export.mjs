import path from 'node:path'
import ts from 'typescript'

/**
 * An export of src/ that nothing that ships uses.
 *
 * A rule gets written, its own tests pass, and no screen, route or job ever
 * asks it. The tests stay green because they prove the rule, not that
 * anything uses it, and the app behaves as if it had never been written. The
 * same happens when a rewrite of a screen drops the one call that asked.
 *
 * Flagged: a value exported from src/ (a function, component, class,
 * constant) that no shipping file imports and its own file does not use.
 * Shipping files are all but tests: src/, scripts/, packages/ and the config
 * files at the root. A re-export is followed to the export it names, so a
 * barrel file is not a use. A namespace import counts for the members it
 * reads, and for all of them where the namespace itself is handed on.
 *
 * Not flagged: what Next.js reads by name (pages, routes and the other file
 * conventions), what an extension's manifest or a root config file names,
 * generated files, types, and a hook for tests that says so in its name or its
 * comment. "Exported for tests" does not say so: it is what one writes over a
 * rule that the app should ask.
 */

const SHIPS = /^(?:(?:src|scripts|packages)\/.*|[^/]+)\.(?:tsx?|mts|mjs|js)$/
const NOT_SHIPPED = /\.test\.tsx?$|\.d\.ts$|(?:^|\/)(?:__tests__|__mocks__|_generated|dist|node_modules)\//
const MANIFEST = /^src\/extensions\/.*\/manifest\.json$/
const SUFFIXES = ['', '.ts', '.tsx', '.mts', '.mjs', '.js', '/index.ts', '/index.tsx', '/index.mjs']
const TEST_HOOK = /(?:ForTests?|ForTesting)$|^__/
const SAID_FOR_TESTS = /(?:^|[.:] )(?:(?:used in|only in|only for|for) tests|for testing only)\b|\btests? (?:only|hook|helper|seam)\b|^tests:/i

/** The files Next.js loads by their name and whose exports it reads itself. */
const FRAMEWORK_FILE =
  /(?:^|\/)(?:page|layout|template|default|loading|error|global-error|not-found|forbidden|unauthorized|route|sitemap|robots|manifest|icon|apple-icon|opengraph-image|twitter-image|middleware|proxy|instrumentation|instrumentation-client)\.tsx?$/

export default {
  rule: 'unwired-export',
  says: 'What src/ exports is used by something that ships, not only by its own tests.',
  why: 'A warning nobody asked for, a dialog that never named the company, closed years whose documents no page linked to: each was written, tested and called by nothing.',
  fix:
    'Ask it where it decides something (the screen, the route, the job), or take it out with its tests.\n' +
    '    A hook only tests need says so in its name (…ForTests) or its comment ("Tests only."). One that lands ahead of its first use goes in `allowed` here, with the reason.',
  named: true,
  wants: (file) => MANIFEST.test(file) || (SHIPS.test(file) && !NOT_SHIPPED.test(file)),
  load: (file, text, ast) => (MANIFEST.test(file) ? manifestFacts(JSON.parse(text)) : exportFacts(ast(), !file.includes('/'))),
  find: unwiredExports,
}

const facts = () => ({ exports: [], forwards: [], stars: [], uses: [], inside: [] })

/** An extension's entry files are loaded through lists made from its manifest. */
function manifestFacts({ entryPoint, exportName, pageServices, workspace }) {
  const uses = []
  if (entryPoint) uses.push({ from: entryPoint, name: exportName ?? '*' })
  if (pageServices) uses.push({ from: pageServices, name: 'pageServices' })
  if (workspace) uses.push({ from: workspace, name: 'default' })
  return { ...facts(), uses }
}

const isExported = (node) => ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((one) => one.kind === ts.SyntaxKind.ExportKeyword)
const isDefault = (node) => (ts.getModifiers(node) ?? []).some((one) => one.kind === ts.SyntaxKind.DefaultKeyword)

/** The comment right above a statement, as one line. */
function commentOver(source, node) {
  const last = ts.getLeadingCommentRanges(source.text, node.getFullStart())?.at(-1)
  return last ? source.text.slice(last.pos, last.end).replace(/^\/\*+|\*+\/$|^\/\/|\n\s*\*/g, ' ').replace(/\s+/g, ' ').trim() : ''
}

/**
 * What one file exports and what it uses of others: `exports` { name, local,
 * line }, `forwards` { name, from, source }, `stars` specifiers, `uses`
 * { from, name } where name '*' is the whole module, and `inside`, the
 * identifiers the file mentions more than once. `namesFiles` is a config file
 * at the root, where a path in a string is a file some tool loads.
 */
function exportFacts(source, namesFiles) {
  const known = facts()
  const namespaces = new Map()
  const add = (name, local, node) =>
    known.exports.push({ name, local, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 })

  for (const node of source.statements) {
    if (isExported(node)) {
      if (SAID_FOR_TESTS.test(commentOver(source, node))) continue
      if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) {
        const local = node.name?.text ?? null
        add(isDefault(node) ? 'default' : local, local, node)
      } else if (ts.isEnumDeclaration(node)) {
        add(node.name.text, node.name.text, node)
      } else if (ts.isVariableStatement(node)) {
        for (const one of node.declarationList.declarations) {
          const names = ts.isIdentifier(one.name) ? [one.name] : one.name.elements.map((element) => element.name).filter((name) => name && ts.isIdentifier(name))
          for (const name of names) add(name.text, name.text, one)
        }
      }
    } else if (ts.isExportAssignment(node) && !node.isExportEquals) {
      add('default', ts.isIdentifier(node.expression) ? node.expression.text : null, node)
    } else if (ts.isExportDeclaration(node) && !node.isTypeOnly) {
      const from = node.moduleSpecifier?.text
      if (!node.exportClause) known.stars.push(from)
      else if (ts.isNamespaceExport(node.exportClause)) known.uses.push({ from, name: '*' })
      else {
        for (const one of node.exportClause.elements) {
          if (one.isTypeOnly) continue
          const local = (one.propertyName ?? one.name).text
          if (from) known.forwards.push({ name: one.name.text, from, source: local })
          else add(one.name.text, local, one)
        }
      }
    } else if (ts.isImportDeclaration(node) && node.importClause && !node.importClause.isTypeOnly) {
      const from = node.moduleSpecifier.text
      const { name, namedBindings } = node.importClause
      if (name) known.uses.push({ from, name: 'default' })
      if (namedBindings && ts.isNamespaceImport(namedBindings)) namespaces.set(namedBindings.name.text, from)
      else for (const one of namedBindings?.elements ?? []) if (!one.isTypeOnly) known.uses.push({ from, name: (one.propertyName ?? one.name).text })
    }
  }

  const mentions = new Map()
  const visit = (node) => {
    if (ts.isIdentifier(node)) {
      mentions.set(node.text, (mentions.get(node.text) ?? 0) + 1)
      const from = namespaces.get(node.text)
      if (from && !ts.isNamespaceImport(node.parent)) {
        const member = ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node ? node.parent.name.text : '*'
        known.uses.push({ from, name: member })
      }
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
      for (const name of namesRead(node)) known.uses.push({ from: node.arguments[0].text, name })
    } else if (loadsByPath(node)) {
      known.uses.push({ from: node.arguments[0].text, name: '*' })
    } else if (namesFiles && ts.isStringLiteralLike(node) && node.text.startsWith('./')) {
      known.uses.push({ from: node.text, name: '*' })
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  for (const [name, count] of mentions) if (count > 1) known.inside.push(name)
  return known
}

/** require('…') and new URL('…', import.meta.url), which starts a worker or finds a file. */
const loadsByPath = (node) =>
  (ts.isCallExpression(node) || ts.isNewExpression(node)) &&
  ts.isIdentifier(node.expression) &&
  node.expression.text === (ts.isNewExpression(node) ? 'URL' : 'require') &&
  node.arguments?.length > 0 &&
  ts.isStringLiteralLike(node.arguments[0])

/** The exports a dynamic import() reads where that shows, else the whole module. */
function namesRead(call) {
  let node = call.parent
  while (ts.isAwaitExpression(node) || ts.isParenthesizedExpression(node)) node = node.parent
  if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name)) return node.name.elements.map((one) => (one.propertyName ?? one.name).getText())
  if (ts.isPropertyAccessExpression(node) && !['then', 'catch', 'finally'].includes(node.name.text)) return [node.name.text]
  return ['*']
}

/** The file an import names, among `files`; null when it is a package or gone. */
export function resolveImport(from, specifier, files) {
  let base
  if (specifier.startsWith('@/scripts/') || specifier.startsWith('@/tests/')) base = specifier.slice(2)
  else if (specifier.startsWith('@/')) base = `src/${specifier.slice(2)}`
  else if (specifier.startsWith('.')) base = path.posix.join(path.posix.dirname(from), specifier)
  else return null
  for (const suffix of SUFFIXES) if (files.has(base + suffix)) return base + suffix
  return base.endsWith('.js') && files.has(`${base.slice(0, -3)}.ts`) ? `${base.slice(0, -3)}.ts` : null
}

function unwiredExports(files) {
  const used = new Set()
  const whole = new Set()

  const markWhole = (file) => {
    if (!file || whole.has(file)) return
    whole.add(file)
    for (const star of files.get(file)?.stars ?? []) markWhole(resolveImport(file, star, files))
    for (const one of files.get(file)?.forwards ?? []) mark(resolveImport(file, one.from, files), one.source)
  }
  const mark = (file, name) => {
    if (!file) return
    if (name === '*') return markWhole(file)
    const key = `${file}|${name}`
    if (used.has(key)) return
    used.add(key)
    const at = files.get(file)
    if (!at || at.exports.some((one) => one.name === name)) return
    const forward = at.forwards.find((one) => one.name === name)
    if (forward) mark(resolveImport(file, forward.from, files), forward.source)
    else for (const star of at.stars) mark(resolveImport(file, star, files), name)
  }
  for (const [file, one] of files) for (const use of one.uses) mark(resolveImport(file, use.from, files), use.name)

  const found = []
  for (const [file, one] of files) {
    if (!file.startsWith('src/') || FRAMEWORK_FILE.test(file) || whole.has(file)) continue
    const inside = new Set(one.inside)
    for (const { name, local, line } of one.exports) {
      if (used.has(`${file}|${name}`) || (local && inside.has(local))) continue
      if (TEST_HOOK.test(name === 'default' ? (local ?? '') : name)) continue
      found.push({ file, what: name === 'default' ? (local ?? 'default') : name, line })
    }
  }
  return found
}
