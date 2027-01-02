/**
 * The pure half of the bug replay (replay.mjs): which files a patch touches,
 * which tests lie nearest to them, and whose bug a finding belongs to.
 */
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import unwiredExport from '../checks/tree-rules/unwired-export.mjs'

const SKIP_DIRS = new Set(['node_modules', '.next', '.git', '.claude', '.local', '.ci-cache', 'dist', 'build', 'coverage', 'docs'])
const SOURCE = /\.[cm]?[jt]sx?$/
const CODE_FILE = /\.(?:tsx?|mts|mjs|js|json)$/
const TEST_FILE = /\.test\.tsx?$/
const OTHER_PROJECT = /\.(?:pg|tool|sim|k3sim)\.test\.ts$/

export const isPgTest = (file) => /\.pg\.test\.ts$/.test(file)
export const isUnitTest = (file) => /\.test\.ts$/.test(file) && !OTHER_PROJECT.test(file)

/** The files a unified diff changes, by their path after the change. */
export function patchedFiles(patch) {
  return [...patch.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)].map((match) => match[2])
}

export function listFiles(root, dir = root, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) listFiles(root, full, out)
    else if (CODE_FILE.test(entry.name)) out.push(path.relative(root, full).split(path.sep).join('/'))
  }
  return out
}

/** `@/x` and relative specifiers to a file of the tree; null for a package. */
export function resolveImport(from, specifier, files) {
  let base
  if (specifier.startsWith('.')) base = path.posix.normalize(path.posix.join(path.posix.dirname(from), specifier))
  else if (specifier === '@accounted/connect-contract') base = 'packages/connect-contract/src/index.ts'
  else if (specifier.startsWith('@/tests/')) base = `tests/${specifier.slice(8)}`
  else if (specifier.startsWith('@/scripts/')) base = `scripts/${specifier.slice(10)}`
  else if (specifier.startsWith('@/')) base = `src/${specifier.slice(2)}`
  else return null
  const endings = ['', '.ts', '.tsx', '.mts', '.mjs', '.js', '.json', '/index.ts', '/index.tsx', '/index.mjs', '/index.js']
  for (const ending of endings) if (files.has(base + ending)) return base + ending
  return base.endsWith('.js') && files.has(`${base.slice(0, -3)}.ts`) ? `${base.slice(0, -3)}.ts` : null
}

/** Who loads whom, both ways: static, dynamic and mocked imports. */
export function importGraph(root) {
  const files = new Set(listFiles(root))
  const imports = new Map()
  const importers = new Map()
  for (const file of files) {
    if (file.endsWith('.json')) continue
    const text = fs.readFileSync(path.join(root, file), 'utf8')
    const specifiers = ts.preProcessFile(text, true, true).importedFiles.map((found) => found.fileName)
    for (const mock of text.matchAll(/vi\.(?:mock|doMock|importActual)(?:<[^>]*>)?\(\s*['"]([^'"]+)['"]/g)) specifiers.push(mock[1])
    const targets = new Set(specifiers.map((specifier) => resolveImport(file, specifier, files)).filter(Boolean))
    imports.set(file, targets)
    for (const target of targets) {
      if (!importers.has(target)) importers.set(target, new Set())
      importers.get(target).add(file)
    }
  }
  return { imports, importers }
}

/**
 * Whose change `file` feels: the owner of the nearest file it loads that has
 * one. Null when none does, or when two owners are equally near.
 */
export function nearestOwner(file, imports, ownerOf) {
  const seen = new Set([file])
  let frontier = [file]
  while (frontier.length > 0) {
    const owners = new Set(frontier.map((one) => ownerOf.get(one)).filter(Boolean))
    if (owners.size > 0) return owners.size === 1 ? [...owners][0] : null
    frontier = frontier.flatMap((one) => [...(imports.get(one) ?? [])]).filter((one) => !seen.has(one) && seen.add(one))
  }
  return null
}

/**
 * The tests that load any of `changed`, nearest first: fewest imports between
 * the test and the change, then the change's own folder.
 */
export function nearestTests(changed, importers, wanted = isUnitTest) {
  const distance = new Map(changed.map((file) => [file, 0]))
  let frontier = [...changed]
  while (frontier.length > 0) {
    const next = []
    for (const file of frontier) {
      for (const importer of importers.get(file) ?? []) {
        if (distance.has(importer)) continue
        distance.set(importer, distance.get(file) + 1)
        if (!TEST_FILE.test(importer)) next.push(importer)
      }
    }
    frontier = next
  }
  const folder = (file) => path.posix.dirname(file).replace(/\/__tests__$/, '')
  const home = new Set(changed.map(folder))
  return [...distance.keys()]
    .filter(wanted)
    .sort(
      (a, b) =>
        distance.get(a) - distance.get(b) ||
        Number(home.has(folder(b))) - Number(home.has(folder(a))) ||
        (a < b ? -1 : 1),
    )
}

/** The database objects a migration makes or changes: functions, views and triggers by name, then the tables it alters and the functions put_back() changes. */
export function sqlObjects(sql) {
  const named = (pattern) => [...sql.matchAll(pattern)].map((match) => match[1].toLowerCase())
  const made = named(/\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:CONSTRAINT\s+)?(?:FUNCTION|PROCEDURE|TRIGGER|(?:MATERIALIZED\s+)?VIEW)\s+(?:public\.)?"?(\w+)/gi)
  const altered = named(/\bALTER\s+(?:TABLE|FUNCTION)\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:public\.)?"?(\w+)/gi)
  const putBack = named(/\bput_back\(\s*'(?:public\.)?(\w+)\(/gi)
  return [...new Set([...made, ...altered, ...putBack])]
}

/** The first syntax error of a source file, or null. The guards read syntax trees and stop at a file without one. */
export function syntaxError(file, text) {
  if (!SOURCE.test(file)) return null
  const [first] = ts.createSourceFile(file, text, ts.ScriptTarget.Latest).parseDiagnostics
  if (!first) return null
  const line = text.slice(0, first.start).split('\n').length
  return { check: 'types', rule: `TS${first.code}`, file, line, text: ts.flattenDiagnosticMessageText(first.messageText, ' ') }
}

/** Failed cases of a Vitest JSON report: { file, test, message }. */
export function redCases(report, root) {
  const red = []
  for (const result of report.testResults) {
    if (result.status !== 'failed') continue
    const file = path.relative(root, result.name).split(path.sep).join('/')
    const failed = result.assertionResults.filter((one) => one.status === 'failed')
    for (const one of failed) red.push({ file, test: one.fullName, message: firstLine(one.failureMessages[0]) })
    if (failed.length === 0) red.push({ file, test: null, message: firstLine(result.message) })
  }
  return red
}

const firstLine = (text) => (text ?? '').split('\n')[0].slice(0, 240)

/**
 * The findings of a guard run. Under a `✗ rule:` heading stands one finding per
 * line, four spaces in, its file first (from src/ or from the root); deeper
 * lines explain it, and after `→` comes advice, which names files that are not
 * at fault. A rule that is red and names no file, because it counts, is one
 * finding without a file.
 */
export function guardFindings(output, exists) {
  const findings = []
  for (const section of output.split(/^(?=✗ )/m)) {
    const rule = /^✗ ([\w-]+)/.exec(section)?.[1]
    if (!rule) continue
    const [report] = section.split(/^ *→/m)
    const before = findings.length
    for (const [, line] of report.matchAll(/^ {4}(\S.*)$/gm)) {
      const match = /([\w@.()[\]-]+(?:\/[\w@.()[\]-]+)+\.(?:tsx?|mjs|css|sql|json|ya?ml|md))(?::(\d+))?/.exec(line)
      const file = match && [match[1], `src/${match[1]}`].find(exists)
      if (file) findings.push({ rule, file, line: match[2] ? Number(match[2]) : null })
    }
    if (findings.length === before) findings.push({ rule, file: null, line: null })
  }
  return findings
}

/** Every nth bug, so shards get equal work; shard counts from 1. */
export const shardOf = (list, shard, of) => list.filter((_, index) => index % of === shard - 1)

/**
 * Why a red test says nothing about the bug, or null when it does. A bug is
 * caught by a test that got its answer and found it wrong. A file that never
 * loaded, a test that ran out of time or a database that was not there is red
 * without having asked: 'unclear'. So is code that calls a name that is gone,
 * and then the undo no longer fits the code it was put into: 'stale'.
 *
 * The words count anywhere in the message, because an assertion quotes the
 * error it got (`promise rejected "ReferenceError: ..." instead of resolving`).
 * What a database says counts in a pg test only: in a unit test a mock says it.
 */
export function unasked({ test, message }, kind) {
  const unclear = (why) => ({ outcome: 'unclear', why: `${why}: ${message}` })
  if (test === null) return unclear('the file did not run')
  // Vitest's report opens a timed-out test with STACK_TRACE_ERROR, not with its message.
  if (/timed out in (?:\d+ ?ms|waitFor|waitUntil)|STACK_TRACE_ERROR/i.test(message)) return unclear('a test ran out of time')
  if (/ENOSPC|no space left on device/i.test(message)) return unclear('the disk is full')
  if (kind === 'pg' && NO_DATABASE.test(message)) return unclear('the database did not answer')
  const gone = GONE.test(message) || (kind === 'pg' && GONE_IN_DATABASE.test(message))
  return gone ? { outcome: 'stale', why: `the undo names something that is gone: ${message}` } : null
}

const NO_DATABASE = /no free worker database|ECONNREFUSED|ECONNRESET|Connection terminated|terminating connection|not queryable|too many clients|remaining connection slots|deadlock detected|out of (?:shared )?memory/i
const GONE = /\bis not defined\b|\bis not a (?:function|constructor)\b|\[vitest\] No "\w+" export is defined on the /
const GONE_IN_DATABASE = /\b(?:column|function|relation|type|operator|schema) .* does not exist\b|\brecord "\w+" has no field\b/

/**
 * What a source file takes from the repository that is not there any more: a
 * file, or a name its file does not export. `read` gives a file's text, or
 * null. Generated files are left out: a checkout need not have them.
 */
export function goneImports(file, text, read) {
  if (!SOURCE.test(file)) return []
  const files = { has: (one) => read(one) !== null }
  const gives = (at, name, seen) => {
    if (at === null || seen.has(at)) return false
    seen.add(at)
    const { names, stars } = exportsOf(at, read(at))
    return names.has(name) || stars.some((from) => gives(resolveImport(at, from, files), name, seen))
  }
  const { uses } = unwiredExport.load(file, text, () => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true))
  return uses
    .filter(({ from }) => /^(?:\.|@\/).*[^/]$/.test(from) && !from.includes('/_generated/'))
    .flatMap(({ from, name }) => {
      const target = resolveImport(file, from, files)
      if (target === null) return [`${file} loads ${from}, which is gone`]
      return name === '*' || !SOURCE.test(target) || gives(target, name, new Set()) ? [] : [`${file} takes ${name} from ${target}, which does not export it`]
    })
}

const known = new Map()

/** What a source file exports, values and types: the `names`, and the files it passes on whole (`stars`). */
export function exportsOf(file, text) {
  if (known.get(file)?.text === text) return known.get(file)
  const names = new Set()
  const stars = []
  const bind = (name) => (ts.isIdentifier(name) ? names.add(name.text) : name.elements.forEach((one) => one.name && bind(one.name)))
  for (const node of SOURCE.test(file) ? ts.createSourceFile(file, text, ts.ScriptTarget.Latest).statements : []) {
    if (ts.isExportAssignment(node)) names.add('default')
    else if (ts.isExportDeclaration(node)) {
      if (!node.exportClause) stars.push(node.moduleSpecifier.text)
      else if (ts.isNamespaceExport(node.exportClause)) names.add(node.exportClause.name.text)
      else for (const one of node.exportClause.elements) names.add(one.name.text)
    } else if (has(node, ts.SyntaxKind.ExportKeyword)) {
      if (has(node, ts.SyntaxKind.DefaultKeyword)) names.add('default')
      else if (ts.isVariableStatement(node)) for (const one of node.declarationList.declarations) bind(one.name)
      else names.add(node.name.text)
    }
  }
  known.set(file, { text, names, stars })
  return known.get(file)
}

const has = (node, keyword) => (ts.canHaveModifiers(node) ? (ts.getModifiers(node) ?? []) : []).some((one) => one.kind === keyword)

/** "Cannot find name", as the compiler puts it for a value, a namespace, a shorthand property and a member used without `this`. */
const NO_SUCH_NAME = new Set([2304, 2503, 2552, 2662, 2663, 18004])
const ALONE = {
  noResolve: true, noEmit: true, allowJs: true, checkJs: true, types: [], jsx: ts.JsxEmit.Preserve, target: ts.ScriptTarget.ESNext,
  lib: ['lib.esnext.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'], moduleDetection: ts.ModuleDetectionKind.Force,
}
const host = ts.createCompilerHost(ALONE)
const library = new Map()

/**
 * The names a source file uses since a change that nothing declares: the
 * change took their declaration and left a use. The compiler reads the two
 * versions alone, so what other files declare for everyone (Node, React) is
 * missing from both, and no loss.
 */
export function lostNames(file, before, now) {
  if (!SOURCE.test(file)) return []
  const versions = new Map([[`/before/${file}`, before], [`/now/${file}`, now]])
  const getSourceFile = (name, options) => {
    if (versions.has(name)) return ts.createSourceFile(name, versions.get(name), options, true)
    return library.get(name) ?? library.set(name, host.getSourceFile(name, options)).get(name)
  }
  const program = ts.createProgram([...versions.keys()], ALONE, { ...host, getSourceFile })
  const [always, undeclared] = [...versions.keys()].map((name) => {
    const source = program.getSourceFile(name)
    return program.getSemanticDiagnostics(source).filter((one) => NO_SUCH_NAME.has(one.code)).map((one) => source.text.slice(one.start, one.start + one.length))
  })
  return [...new Set(undeclared)].filter((name) => !always.includes(name))
}

const speaks = (one) => (hit) => hit.check === one.check && hit.file === one.file && (!one.rule || hit.rule === one.rule)

/**
 * What a run says about one bug: 'caught' when every recorded check found
 * something wrong, 'missed' when one stayed green, and otherwise why one of
 * them says nothing: 'stale' or 'unclear' (unasked). `detail` names what
 * spoke, or what did not.
 */
export function verdict(recorded, found) {
  const answers = recorded.map((one) => {
    const hits = found.filter(speaks(one))
    return { one, hit: hits.find((hit) => !hit.nothing), nothing: hits.find((hit) => hit.nothing)?.nothing }
  })
  const name = ({ file, check, rule }) => (rule ? `${file} (${check} ${rule})` : file)
  const silent = answers.filter(({ hit }) => !hit)
  if (silent.length === 0) return { outcome: 'caught', detail: answers.map(({ one, hit }) => `${name(one)}: ${hit.text ?? ''}`).join('; ') }
  const green = silent.filter(({ nothing }) => !nothing)
  if (green.length > 0) return { outcome: 'missed', detail: green.map(({ one }) => name(one)).join(', ') }
  return {
    outcome: silent.some(({ nothing }) => nothing.outcome === 'stale') ? 'stale' : 'unclear',
    detail: silent.map(({ one, nothing }) => `${name(one)}: ${nothing.why}`).join('; '),
  }
}
