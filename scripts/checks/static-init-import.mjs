/**
 * Guard: lib/init, and the extension list it loads, is imported by
 * instrumentation.ts and by nothing else that a server entry or a client
 * module can reach.
 *
 * lib/init wires the core event handlers and loads every enabled extension.
 * instrumentation.ts register() registers its loader when the server boots
 * (a dynamic import, Node.js runtime only), and eventBus.emit() and every
 * getter of a registry that init fills wait for that loader
 * (lib/initialized.ts). Until 2026-10-11 about 300 entries called
 * ensureInitialized() at module scope; until 2026-10-16 lib/initialized.ts
 * itself imported lib/init dynamically, and since the bundler follows a
 * dynamic import, every server entry that touched the event bus or a
 * registry getter compiled lib/init and every extension (474 of about 1,090
 * entries, with every Vercel production build OOM-killed on 2026-10-15). An
 * import of lib/init anywhere a server entry can reach, static or dynamic,
 * would quietly bring that back.
 *
 * The graph is the runtime import graph the bundler builds: `import` and
 * `export ... from` declarations, dynamic `import('...')` and `require('...')`
 * with a literal specifier; type-only imports excluded. The sanctioned edges
 * are instrumentation.ts's dynamic imports: of lib/init, of its core half
 * (lib/init-core.ts), and of lib/extensions/load-one.ts, which loads a single
 * extension.
 *
 * Entry points: every App Router file convention Next.js runs on the server
 * (route handlers, pages, layouts, templates, metadata routes, ...), every
 * 'use server' module, and the root instrumentation, middleware and proxy
 * files.
 *
 * Client modules ('use client') get a stricter rule: they must not reach
 * lib/initialized.ts either, statically or dynamically. The event bus and the
 * registries are server state, filled in the server process by the loader
 * instrumentation.ts registers; a client module that imports a pure helper
 * from a server module that also emits ships the bus to the browser, where
 * emit() reaches no handler and the event is lost. Import the helper from a
 * module of its own. A 'use server' module is where the client walk stops:
 * the client bundle gets a reference to each action, not the module's code.
 *
 * No allowlist.
 *
 * A second, counted question rides on the same graph: which server entries
 * reach lib/init, following dynamic imports too, which is what compiles every
 * extension into an entry (findInitReach().lazyInitEntries). With the loader
 * in instrumentation.ts that is instrumentation.ts alone.
 * no-new-antipatterns.mjs ratchets the count.
 *
 * A third question: does an entry of INIT_FREE_ENTRIES reach a registry
 * getter, which waits for lib/init (findInitReach().initWaiters)? The first
 * wait in a server process loads lib/init and every extension, and the
 * process answers nothing while it evaluates them. Hem asked the extension
 * registry on every load until 2026-12-11, so whoever loaded it first in a
 * process waited for all of that: more than half again as long to the first
 * byte. static-init-import.test.ts pins that none does.
 */
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import operationIndexLoader from '../build/operation-index-loader.js'

/** Modules that load every extension: lib/init and what it loads them through. */
export const FORBIDDEN_IMPORTS = [
  'lib/init.ts',
  'lib/extensions/loader.ts',
  'lib/extensions/_generated/extension-list.ts',
  'lib/init-core.ts',
  'lib/extensions/load-one.ts',
  'lib/extensions/_generated/extension-loaders.ts',
]
/** The module every extension is compiled through. */
export const INIT_MODULE = 'lib/init.ts'

/**
 * What a new server process loads before its first answer, and how many
 * modules that may be: a module, its static imports and theirs. A dynamic
 * import is not counted, it loads when its code runs, and neither is an npm
 * package. Each limit is what the entry loaded when it was set (2027-01-02)
 * and some room. The first MCP request of a process took 2.5 seconds at the
 * start of December 2026 and 4.2 at its end: one import at a time, each too
 * small to notice.
 *
 * A `light` entry also loads no module that is slow to load (slowToLoad).
 */
export const COLD_LOADS = [
  { entry: 'proxy.ts', limit: 100, light: true, what: 'a request that passes the proxy' },
  { entry: 'lib/company-features/load.ts', limit: 30, light: true, what: 'any request: instrumentation.ts waits for it' },
  { entry: 'lib/api/with-route-context.ts', limit: 130, light: true, what: 'a request from the app, the route itself not counted' },
  { entry: 'lib/api/v1/with-api-v1.ts', limit: 170, light: true, what: 'a request to the v1 API, the route itself not counted' },
  { entry: 'lib/init-core.ts', limit: 90, light: true, what: 'the first event of a process, when no extension reacts to it' },
  { entry: 'app/api/extensions/ext/[...path]/route.ts', limit: 160, light: true, what: 'a request to an extension, the extension itself not counted' },
  { entry: 'extensions/general/mcp-server/server.ts', limit: 2200, what: 'an MCP request' },
]
/**
 * The module as written makes the operation index from the registry, which
 * imports every operation. A production build replaces it (next.config.ts), so
 * a server loads what the replacement imports and no operation.
 */
const REPLACED_BY_THE_BUILD = { 'lib/operations/operation-index.ts': operationIndexLoader() }
/** The core half of lib/init, and what loads one extension on its own: what a first event or request waits for instead. */
const LIGHT_INIT_MODULES = ['lib/init-core.ts', 'lib/extensions/load-one.ts']
/** The one module that may import those three, and only dynamically. */
export const INIT_IMPORTER = 'instrumentation.ts'
/** The event bus's and the registry getters' wait for the loader. */
export const LAZY_INIT_MODULE = 'lib/initialized.ts'
/** The event bus, which waits for lib/init only when something emits. */
export const EVENT_BUS_MODULE = 'lib/events/bus.ts'
/**
 * Server entries whose render must not wait for lib/init, so whose graph
 * reaches no registry getter: Hem, and the layout around every dashboard
 * page. Reaching the event bus is fine: a module that also writes may emit,
 * and rendering a page writes nothing. The module each extension's manifest
 * names as its "pageServices" counts as well: pages call it while they
 * render, and the generated list that imports it is empty where no extension
 * is enabled (CI).
 */
export const INIT_FREE_ENTRIES = ['app/(dashboard)/page.tsx', 'app/(dashboard)/layout.tsx']
/** What a client module must not reach: lib/init, and the server state behind lib/initialized.ts. */
export const FORBIDDEN_CLIENT_IMPORTS = [...FORBIDDEN_IMPORTS, LAZY_INIT_MODULE]

// The App Router file conventions Next.js runs on the server.
const APP_ENTRY_RE =
  /^(?:page|layout|template|default|loading|error|global-error|not-found|global-not-found|forbidden|unauthorized|route|sitemap|robots|manifest|icon|apple-icon|opengraph-image|twitter-image)\.(?:tsx?|jsx?)$/
const ROOT_ENTRY_RE = /^(?:instrumentation|middleware|proxy)\.(?:tsx?|jsx?)$/
const USE_SERVER_RE = /^(?:\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/))*\s*['"]use server['"]/
const USE_CLIENT_RE = /^(?:\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/))*\s*['"]use client['"]/
const RESOLVE_SUFFIXES = ['', '.ts', '.tsx', '.mjs', '.js', '/index.ts', '/index.tsx']

function isTestPath(rel) {
  return rel.includes('/__tests__/') || /\.test\.tsx?$/.test(rel)
}

function walkFiles(dir, accept, out = []) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) {
      if (e.name === '__tests__' || e.name === 'node_modules') continue
      walkFiles(full, accept, out)
    } else if (accept(full, e.name)) {
      out.push(full)
    }
  }
  return out
}

function findClientModules(sourceRoot) {
  return walkFiles(sourceRoot, (full, name) => {
    if (!/\.tsx?$/.test(name) || /\.test\.tsx?$/.test(name)) return false
    try {
      return USE_CLIENT_RE.test(fs.readFileSync(full, 'utf8'))
    } catch {
      return false
    }
  }).sort()
}

function findServerActionModules(sourceRoot) {
  return walkFiles(sourceRoot, (full, name) => {
    if (!/\.tsx?$/.test(name) || /\.test\.tsx?$/.test(name)) return false
    try {
      return USE_SERVER_RE.test(fs.readFileSync(full, 'utf8'))
    } catch {
      return false
    }
  })
}

function findEntryPoints(sourceRoot, serverActions) {
  const appEntries = walkFiles(path.join(sourceRoot, 'app'), (_full, name) => APP_ENTRY_RE.test(name))
  const rootEntries = fs
    .readdirSync(sourceRoot)
    .filter((name) => ROOT_ENTRY_RE.test(name))
    .map((name) => path.join(sourceRoot, name))
  return [...new Set([...appEntries, ...rootEntries, ...serverActions])].sort()
}

/** True for `import type`, and `import { type A, type B }`. */
function isTypeOnlyImport(node) {
  const clause = node.importClause
  if (!clause) return false
  if (clause.isTypeOnly) return true
  if (clause.name) return false
  const bindings = clause.namedBindings
  if (!bindings || !ts.isNamedImports(bindings)) return false
  return bindings.elements.length > 0 && bindings.elements.every((el) => el.isTypeOnly)
}

/** A literal module specifier: 'x', "x" or `x` without substitutions. */
function literalSpecifier(node) {
  return node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : null
}

/**
 * The runtime imports of a module, each `{ specifier, dynamic }`: import and
 * re-export declarations (static), and `import('...')` / `require('...')`
 * calls with a literal specifier anywhere in the module (dynamic).
 */
function moduleImports(fileName, text) {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false)
  const found = []
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (!isTypeOnlyImport(node)) found.push({ specifier: node.moduleSpecifier.text, dynamic: false })
      return
    }
    if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) && !node.isTypeOnly) {
        found.push({ specifier: node.moduleSpecifier.text, dynamic: false })
      }
      return
    }
    if (ts.isCallExpression(node)) {
      const isImport = node.expression.kind === ts.SyntaxKind.ImportKeyword
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require'
      const specifier = isImport || isRequire ? literalSpecifier(node.arguments[0]) : null
      if (specifier) found.push({ specifier, dynamic: true })
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

/** React on the server is Next's whole page runtime (700 kB), and these three import it. */
const BRINGS_PAGE_RUNTIME = new Set(['react', 'next/headers', 'next/navigation', 'next-intl/server'])

/** The lookups of lib/errors/structured-errors.ts: each unpacks the registry of a built server. */
const READS_ERROR_REGISTRY = new Set(['getErrorEntry', 'hasErrorEntry', 'listErrorCodes'])

/**
 * What a module does as it loads that costs every new process milliseconds,
 * measured 2027-01-02: a static import that brings React's page runtime
 * (16 ms), which a request that renders nothing and reads no cookie never
 * uses, the first Intl object of a process, which reads Node's language data
 * (10 ms), and the first look into the error registry, which a built server
 * keeps packed until then (10 ms).
 */
function slowToLoad(fileName, text) {
  const found = moduleImports(fileName, text)
    .filter(({ specifier, dynamic }) => !dynamic && BRINGS_PAGE_RUNTIME.has(specifier))
    .map(({ specifier }) => `imports ${specifier}`)
  const visit = (node) => {
    // A function waits until somebody calls it, and a field until somebody makes the object.
    if (ts.isFunctionLike(node)) return
    if (ts.isPropertyDeclaration(node) && !node.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.StaticKeyword)) return visit(node.name)
    if (ts.isCallExpression(node)) {
      let called = node.expression
      while (ts.isParenthesizedExpression(called)) called = called.expression
      if (ts.isFunctionLike(called)) ts.forEachChild(called, visit)
    }
    if ((ts.isNewExpression(node) || ts.isCallExpression(node)) && ts.isPropertyAccessExpression(node.expression)) {
      const { expression: owner, name } = node.expression
      if (ts.isIdentifier(owner) && owner.text === 'Intl') found.push(`makes an Intl.${name.text}`)
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && READS_ERROR_REGISTRY.has(node.expression.text)) {
      found.push('reads the error registry')
    }
    ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false))
  return found
}

/**
 * Every server entry point under sourceRoot that reaches one of
 * FORBIDDEN_IMPORTS other than through instrumentation.ts's dynamic import of
 * lib/init, and every client module that reaches one of
 * FORBIDDEN_CLIENT_IMPORTS, each with one import chain that proves it
 * (sourceRoot-relative, forward-slash paths, entry first) and its kind
 * ('server' or 'client'). Static and dynamic imports alike.
 */
export function findStaticInitImports(sourceRoot) {
  return findInitReach(sourceRoot).staticInitImports
}

/**
 * The four questions from one graph walk: `staticInitImports` as above;
 * `lazyInitEntries`, every server entry whose graph reaches INIT_MODULE
 * (sanctioned edge included); `initWaiters`, every one of
 * INIT_FREE_ENTRIES and the extensions' page services whose graph reaches
 * LAZY_INIT_MODULE other than through the event bus, all three in the same
 * shape and sorted by entry; and `coldLoads`, each of COLD_LOADS with the
 * number of modules it loads, over its limit the direct imports that bring
 * the most modules nothing else brings, and for a light one the modules that
 * are slow to load.
 */
export function findInitReach(sourceRoot, loads = COLD_LOADS) {
  const rel = (p) => path.relative(sourceRoot, p).split(path.sep).join('/')
  const abs = (r) => path.join(sourceRoot, r)
  const edges = new Map()

  const resolve = (fromAbs, spec) => {
    let base
    if (spec.startsWith('@/')) base = path.join(sourceRoot, spec.slice(2))
    else if (spec.startsWith('.')) base = path.resolve(path.dirname(fromAbs), spec)
    else return null
    for (const suffix of RESOLVE_SUFFIXES) {
      const candidate = base + suffix
      try {
        if (fs.statSync(candidate).isFile()) return candidate
      } catch {
        // try the next suffix
      }
    }
    return null
  }

  /** The resolved runtime imports in a module's source, each `{ to, dynamic }`. */
  const edgesIn = (file, source) =>
    moduleImports(file, source)
      .map(({ specifier, dynamic }) => ({ to: resolve(file, specifier), dynamic }))
      .filter(({ to }) => to && !isTestPath(rel(to)))
  const edgesOf = (file) => {
    if (!edges.has(file)) {
      let next = []
      try {
        next = edgesIn(file, fs.readFileSync(file, 'utf8'))
      } catch {
        // unreadable: no edges
      }
      edges.set(file, next)
    }
    return edges.get(file)
  }

  // 1. The graph reachable from the entries, dynamic imports included, built once.
  const serverActions = findServerActionModules(sourceRoot)
  const serverEntries = findEntryPoints(sourceRoot, serverActions)
  const clientModules = findClientModules(sourceRoot)
  const pageServices = walkFiles(path.join(sourceRoot, 'extensions'), (_full, name) => name === 'manifest.json')
    .map((manifest) => JSON.parse(fs.readFileSync(manifest, 'utf8')).pageServices)
    .filter(Boolean)
    .map((specifier) => {
      const file = resolve(sourceRoot, specifier)
      if (!file) throw new Error(`an extension's manifest names page services that are not there: ${specifier}`)
      return file
    })
  const stack = [...serverEntries, ...clientModules, ...pageServices]
  while (stack.length > 0) {
    for (const { to } of edgesOf(stack.pop())) if (!edges.has(to)) stack.push(to)
  }

  const initImporter = abs(INIT_IMPORTER)
  const initModule = abs(INIT_MODULE)
  const sanctioned = new Set([initModule, ...LIGHT_INIT_MODULES.map(abs)])
  const isSanctioned = (from, edge) => from === initImporter && sanctioned.has(edge.to) && edge.dynamic
  // A client module that imports a 'use server' module gets a reference to
  // each action, not the module's code: the client walk stops there.
  const actionModules = new Set(serverActions)
  const isServerActionImport = (_from, edge) => actionModules.has(edge.to)

  const offendersFor = (kind, entries, forbiddenRel, skipEdge) => {
    const forbidden = new Set(forbiddenRel.map(abs))
    const importers = new Map()
    for (const [from, targets] of edges) {
      for (const edge of targets) {
        if (skipEdge(from, edge)) continue
        if (!importers.has(edge.to)) importers.set(edge.to, [])
        importers.get(edge.to).push(from)
      }
    }
    // 2. Every module that can reach a forbidden one (reverse reachability).
    const reaching = new Set([...forbidden].filter((f) => edges.has(f)))
    const queue = [...reaching]
    while (queue.length > 0) {
      for (const from of importers.get(queue.pop()) ?? []) {
        if (!reaching.has(from)) {
          reaching.add(from)
          queue.push(from)
        }
      }
    }
    // 3. One shortest chain per offending entry, searched within `reaching`.
    const found = []
    for (const entry of entries) {
      if (!reaching.has(entry)) continue
      const parent = new Map([[entry, null]])
      const bfs = [entry]
      let hit = null
      while (bfs.length > 0) {
        const current = bfs.shift()
        if (forbidden.has(current)) {
          hit = current
          break
        }
        for (const edge of edgesOf(current)) {
          if (skipEdge(current, edge)) continue
          if (reaching.has(edge.to) && !parent.has(edge.to)) {
            parent.set(edge.to, current)
            bfs.push(edge.to)
          }
        }
      }
      const chain = []
      for (let at = hit; at; at = parent.get(at)) chain.unshift(rel(at))
      found.push({ kind, entry: rel(entry), chain })
    }
    return found
  }

  const builtEdges = new Map(
    Object.entries(REPLACED_BY_THE_BUILD).map(([module, source]) => [abs(module), edgesIn(abs(module), source)]),
  )
  const loadedWith = (entry, skip = null) => {
    const loaded = new Set([entry])
    const next = [entry]
    while (next.length > 0) {
      const from = next.pop()
      for (const { to, dynamic } of builtEdges.get(from) ?? edgesOf(from)) {
        if (dynamic || loaded.has(to) || (from === entry && to === skip)) continue
        loaded.add(to)
        next.push(to)
      }
    }
    return loaded
  }
  const coldLoads = loads.filter(({ entry }) => fs.existsSync(abs(entry))).map((load) => {
    const entry = abs(load.entry)
    const loaded = loadedWith(entry)
    const modules = loaded.size
    const heaviest = []
    if (modules > load.limit) {
      for (const to of new Set(edgesOf(entry).filter((edge) => !edge.dynamic).map((edge) => edge.to))) {
        heaviest.push({ module: rel(to), brings: modules - loadedWith(entry, to).size })
      }
      heaviest.sort((a, b) => b.brings - a.brings).splice(8)
    }
    const slow = !load.light
      ? []
      : [...loaded].sort().flatMap((file) => slowToLoad(file, fs.readFileSync(file, 'utf8')).map((does) => ({ module: rel(file), does })))
    return { ...load, modules, heaviest, slow }
  })

  return {
    coldLoads,
    staticInitImports: [
      ...offendersFor('server', serverEntries, FORBIDDEN_IMPORTS, isSanctioned),
      ...offendersFor('client', clientModules, FORBIDDEN_CLIENT_IMPORTS, isServerActionImport),
    ],
    lazyInitEntries: offendersFor('server', serverEntries, [INIT_MODULE], () => false),
    initWaiters: offendersFor(
      'server',
      [...INIT_FREE_ENTRIES.map(abs), ...pageServices].sort(),
      [LAZY_INIT_MODULE],
      (from, edge) => from === abs(EVENT_BUS_MODULE) || isServerActionImport(from, edge),
    ),
  }
}
