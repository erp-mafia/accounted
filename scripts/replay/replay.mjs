#!/usr/bin/env node
/**
 * Bug replay: puts bugs this repository once fixed back into today's code, one
 * at a time, and checks that CI's own checks go red.
 *
 * bugs.json lists the bugs and, for each, the check that catches it
 * (`caughtBy`, `own` when that check came with the bug's own fix; `why` for
 * the ones nothing catches). bugs/<id>.patch puts the bug back, cut down to
 * the lines its check needs. BUGS.md at the root says how the list was made
 * and what it measures.
 *
 *   node scripts/replay/replay.mjs                 every recorded check must still catch its bug
 *   node scripts/replay/replay.mjs --search        what catches each bug now (nearest tests, static checks)
 *   node scripts/replay/replay.mjs --refresh       rewrite the patches against today's code, where git can merge them
 *
 *   --shard 1/4          a share of the bugs
 *   --only B001,B002     some bugs
 *   --kind unit,pg       bugs caught by these checks: unit, pg, static
 *   --near 40            --search: how many of the nearest unit tests to run (and a third as many pg tests)
 *   --bugs <dir>         another folder with bugs.json and bugs/
 *   --tree <dir>         another checkout to put the bugs into
 *   --out <file>         the result as JSON
 *
 * A bug is caught when its recorded check finds something wrong, and that
 * check is green without the bug. It is unclear when the check is red for
 * another reason: a file that did not load, a timeout, no database, a check
 * that is red anyway. It is stale when the code has moved from under it: the
 * patch no longer applies, or uses or removes a name the rest of the code no
 * longer has or still needs. Port a stale patch by hand, or drop the bug if its
 * code is gone. What this does not see is an undo that calls a method or reads a
 * property that is gone: where a route answers that with a 500, its test is red
 * and looks like a catch. Read what a new record says before trusting it.
 *
 * Exit code 1 when a check stopped catching its bug, when nothing was put
 * back, and when more bugs are stale or unclear than the limits below allow. A
 * check that was renamed or replaced is entered in caughtBy anew:
 * --search --only <id> says what catches the bug.
 *
 * A bug in a database function comes back through put_back() (put-back.sql),
 * which changes the lines of the function as it stands today.
 *
 * pg needs DATABASE_URL, migrated, on a server where databases can be created.
 * The checkout needs its full history: git merges a patch whose lines have
 * moved from the version it was made against. The run edits and restores the
 * files its patches name, so the checkout must not hold changes to them.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  exportsOf, goneImports, guardFindings, importGraph, isPgTest, listFiles, lostNames, nearestOwner, nearestTests, patchedFiles, redCases,
  shardOf, sqlObjects, syntaxError, unasked, verdict,
} from './lib.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
// An option it does not know stops the run: a misspelt --kind would run everything.
const { values: asked } = parseArgs({
  options: {
    search: { type: 'boolean' },
    refresh: { type: 'boolean' },
    shard: { type: 'string', default: '1/1' },
    only: { type: 'string' },
    kind: { type: 'string', default: 'unit,pg,static' },
    near: { type: 'string', default: '40' },
    bugs: { type: 'string', default: HERE },
    tree: { type: 'string', default: path.join(HERE, '..', '..') },
    out: { type: 'string' },
  },
})
const TREE = path.resolve(asked.tree)
const BUGS = path.resolve(asked.bugs)
const NEAR = Number(asked.near)
const PUT_BACK = path.join(HERE, 'put-back.sql')
// The code moves from under one undo in nine a week and one in five in three
// weeks (measured on main in December 2026): past a quarter, somebody ports them.
const STALE_LIMIT = 0.25
// A slow runner costs a test now and then. More than two in a part is a fault.
const UNCLEAR_LIMIT = 2
const KINDS = { unit: 'unit', pg: 'pg', guards: 'static', types: 'static', lint: 'static' }
// Texts of many screens in one file: bugs that change different ones still fit side by side.
const SHARED = /^src\/messages\/\w+\.json$/
const REPLAY_MIGRATION = /^supabase\/migrations\/2099\d+_.*\.sql$/

const run = (command, argv, options = {}) =>
  spawnSync(command, argv, { cwd: TREE, encoding: 'utf8', maxBuffer: 1 << 28, ...options, env: { ...process.env, TZ: 'UTC', ...options.env } })
// Without rerere: a refused patch would be remembered as a conflict and its solution.
const git = (...argv) => run('git', ['-c', 'rerere.enabled=false', ...argv])
const patchOf = (bug) => path.join(BUGS, 'bugs', `${bug.id}.patch`)
const filesOf = (bug) => patchedFiles(fs.readFileSync(patchOf(bug), 'utf8'))
const exists = (file) => fs.existsSync(path.join(TREE, file))
const textOf = (file) => (exists(file) && fs.statSync(path.join(TREE, file)).isFile() ? fs.readFileSync(path.join(TREE, file), 'utf8') : null)

/** Puts the bug in, or says why it no longer fits and leaves nothing behind. */
function putIn(bug) {
  const plain = git('apply', '--index', '--whitespace=nowarn', patchOf(bug))
  if (plain.status !== 0 && git('apply', '--3way', '--whitespace=nowarn', patchOf(bug)).status !== 0) {
    restore()
    return 'the patch no longer applies'
  }
  const why = misfit(bug)
  if (why) restore()
  return why
}

/**
 * Why a patch that applies does not fit the code around it: broken syntax, a
 * name it takes or uses that is gone, or one it removes that others take. A
 * guard reads code without running it, so a name nothing declares does not
 * matter to a bug that only guards catch.
 */
function misfit(bug) {
  const onlyRead = bug.caughtBy?.length > 0 && bug.caughtBy.every((one) => one.check === 'guards')
  for (const file of filesOf(bug)) {
    const now = textOf(file)
    const broken = now !== null && syntaxError(file, now)
    if (broken) return `${file}:${broken.line} ${broken.text}`
    const [missing] = now === null ? [] : goneImports(file, now, textOf)
    if (missing) return missing
    const before = git('show', `HEAD:${file}`).stdout
    // A file the undo brings back whole has nothing to be compared with.
    const [undeclared] = onlyRead || now === null || before === '' ? [] : lostNames(file, before, now)
    if (undeclared) return `${file} uses ${undeclared}, which nothing declares`
    const { names: left } = exportsOf(file, now ?? '')
    for (const name of exportsOf(file, before).names) {
      if (left.has(name)) continue
      for (const user of git('grep', '-lwF', name, '--', '*.ts', '*.tsx', '*.mjs').stdout.split('\n').filter(Boolean)) {
        const [lost] = goneImports(user, textOf(user), textOf)
        if (lost) return lost
      }
    }
  }
  return null
}

/** Takes the staged patches out again. What stayed behind would count for every bug after it, so then the run stops. */
function restore() {
  const staged = git('diff', '--cached', '--no-renames', '--name-status', 'HEAD')
  const changes = staged.stdout.split('\n').filter(Boolean).map((line) => line.split('\t'))
  for (const [status, file] of changes) {
    if (status === 'A') {
      git('rm', '-q', '--cached', '--force', '--', file)
      fs.rmSync(path.join(TREE, file), { force: true })
    } else {
      git('checkout', '-q', 'HEAD', '--', file)
    }
  }
  const files = changes.map(([, file]) => file)
  if (staged.status !== 0 || (files.length > 0 && git('diff', '--quiet', 'HEAD', '--', ...files).status !== 0)) throw new Error(`could not take the patch out again: ${staged.stderr}${files.join(', ')}`)
}

function vitest(project, files, env = {}) {
  const present = files.filter((file) => fs.existsSync(path.join(TREE, file)))
  if (present.length === 0) return { ran: 0, red: [] }
  const report = path.join(os.tmpdir(), `replay-${process.pid}.json`)
  fs.rmSync(report, { force: true })
  const result = run('npx', ['vitest', 'run', '--project', project, '--reporter=json', `--outputFile=${report}`, ...present], { env })
  const parsed = fs.existsSync(report) ? JSON.parse(fs.readFileSync(report, 'utf8')) : { testResults: [] }
  // Nothing ran is not green: the suite's own setup failed.
  if (parsed.testResults.length === 0) {
    const refused = /PG_REAL_EXTRA_SQL \S+: .*/.exec(`${result.stderr}\n${result.stdout}`)?.[0]
    throw new Error(refused ?? `no test ran:\n${result.stdout.slice(-2000)}\n${result.stderr.slice(-2000)}`)
  }
  const red = redCases(parsed, TREE)
  if (red.length === 0 && result.status !== 0) red.push({ file: present[0], test: null, message: `the run failed outside its cases: ${/^\w*Error: .*$/m.exec(result.stderr)?.[0] ?? `exit ${result.status}`}` })
  return { ran: parsed.testResults.length, red }
}

/** The pg-real files that call what the bug's migration changes, most of it first, then those that load the changed code. */
function nearestPgTests(files, importers) {
  const sql = files.filter((file) => REPLAY_MIGRATION.test(file)).map((file) => fs.readFileSync(path.join(TREE, file), 'utf8')).join('\n')
  const names = sqlObjects(sql).map((name) => new RegExp(`\\b${name}\\b`))
  const naming = names.length === 0 ? [] : [...listFiles(TREE, path.join(TREE, 'tests')), ...listFiles(TREE, path.join(TREE, 'src'))]
    .filter(isPgTest)
    .map((file) => {
      const text = fs.readFileSync(path.join(TREE, file), 'utf8')
      return { file, hits: names.filter((name) => name.test(text)).length }
    })
    .filter((one) => one.hits > 0)
    .sort((a, b) => b.hits - a.hits || (a.file < b.file ? -1 : 1))
    .map((one) => one.file)
  return [...new Set([...naming, ...nearestTests(files, importers, isPgTest)])]
}

/**
 * pg-real files on copies of the migrated database that also ran the bug's own
 * migration (tests/pg/global-setup.ts), or none without a bug. The migrated
 * database stays as it is.
 */
function pgReal(bug, files) {
  if (!process.env.DATABASE_URL) throw new Error('pg checks need DATABASE_URL')
  const migrations = bug ? filesOf(bug).filter((file) => REPLAY_MIGRATION.test(file)) : []
  return vitest('pg-real', files, { PG_REAL_WORKERS: '2', PG_REAL_EXTRA_SQL: migrations.length > 0 ? [PUT_BACK, ...migrations].join(',') : '' })
}

/** Lint of the changed files, the type check and the guards, as asked, over everything staged. */
function staticFindings(files, checks) {
  const code = files.filter((file) => /\.(?:tsx?|mjs|js)$/.test(file) && exists(file))
  const findings = []
  if (checks.has('lint') && code.length > 0) {
    const lint = run('npx', ['eslint', '--quiet', '--no-warn-ignored', '--format', 'json', ...code])
    for (const result of JSON.parse(lint.stdout)) {
      const file = path.relative(TREE, result.filePath).split(path.sep).join('/')
      for (const one of result.messages) findings.push({ check: 'lint', rule: one.ruleId, file, line: one.line, text: one.message })
    }
  }
  if (checks.has('guards')) {
    const guards = run('node', ['scripts/checks/no-new-antipatterns.mjs'])
    const found = guardFindings(guards.stderr, exists)
    if (guards.status !== 0 && found.length === 0) {
      // The guards load some of the app's own code: a bug in it can stop them.
      const at = [...guards.stderr.matchAll(/([\w@.()[\]/-]+\.tsx?):(\d+)/g)].find((one) => path.resolve(one[1]).startsWith(path.join(TREE, 'src')))
      if (!at) throw new Error(`guards failed without a finding:\n${guards.stderr.slice(-2000)}`)
      return { crash: { check: 'guards', rule: 'crash', file: path.relative(TREE, at[1]), line: Number(at[2]), text: /^\w*Error: .*$/m.exec(guards.stderr)?.[0] } }
    }
    for (const one of found) findings.push({ check: 'guards', ...one })
  }
  if (checks.has('types')) {
    const types = run('node', ['scripts/checks/no-new-type-errors.mjs'])
    if (types.status === 2) throw new Error(types.stderr)
    for (const match of types.stderr.matchAll(/^\s+(\S+?):(\d+):\d+ (TS\d+) (.*)$/gm)) {
      findings.push({ check: 'types', rule: match[3], file: match[1], line: Number(match[2]), text: match[4] })
    }
  }
  return { findings }
}

/**
 * Applies as many patches as fit side by side (no two name the same file, nor
 * the file where another's recorded check speaks), so one run of the static
 * checks answers for all of them. A finding belongs to the bug whose patch
 * names its file; in a file no patch names (a caller that no longer compiles),
 * to the bug whose change that file loads nearest; and to a bug that is alone
 * in its round, whatever it names. What is left has no owner and is printed:
 * ask those bugs one at a time (--only). `onResult` gets
 * { findings, unowned }, { crash } when a guard stopped, or { stale }.
 */
function staticChecks(bugs, onResult, checks = new Set(['lint', 'guards', 'types'])) {
  let imports = null
  let waiting = bugs
  let most = Infinity
  while (waiting.length > 0) {
    const batch = new Map()
    const owner = new Map()
    const patched = []
    const later = []
    for (const bug of waiting) {
      const named = filesOf(bug)
      const files = [...named, ...(bug.caughtBy ?? []).map((one) => one.file)].filter((file) => !SHARED.test(file))
      if (batch.size >= most || files.some((file) => owner.has(file))) {
        later.push(bug)
        continue
      }
      if (batch.size === 0) {
        const stale = putIn(bug)
        if (stale) {
          onResult(bug, { stale })
          continue
        }
      } else if (git('apply', '--index', '--whitespace=nowarn', patchOf(bug)).status !== 0) {
        // Beside others a refused patch may only meet one of them: it gets a round of its own.
        later.push(bug)
        continue
      } else if (misfit(bug)) {
        git('apply', '--index', '-R', '--whitespace=nowarn', patchOf(bug))
        later.push(bug)
        continue
      }
      batch.set(bug, [])
      patched.push(...named)
      for (const file of files) owner.set(file, bug)
    }
    console.log(`static checks over ${batch.size} bugs at once, ${later.length} wait for the next round`)
    const whose = (finding) => {
      if (batch.size === 1) return [...batch.keys()][0]
      if (owner.has(finding.file)) return owner.get(finding.file)
      imports ??= importGraph(TREE).imports
      return nearestOwner(finding.file, imports, owner)
    }
    const { findings = [], crash } = batch.size > 0 ? staticFindings(patched, checks) : {}
    if (crash) {
      const bug = whose(crash)
      restore()
      if (bug) onResult(bug, { crash })
      else most = Math.ceil(batch.size / 2)
      waiting = [...batch.keys(), ...later].filter((one) => one !== bug)
      continue
    }
    const unowned = findings.filter((finding) => !whose(finding))
    if (unowned.length > 0) console.log(`red, and no telling for which bug: ${[...new Set(unowned.map(({ rule, file }) => (file ? `${rule} ${file}` : rule)))].slice(0, 8).join(', ')}`)
    for (const finding of findings) if (whose(finding)) batch.get(whose(finding)).push(finding)
    restore()
    for (const [bug, own] of batch) onResult(bug, { findings: own, unowned })
    waiting = later
  }
}

const kindOf = (recorded) => KINDS[recorded.check]
const ANYWAY = { outcome: 'unclear', why: 'it is red without any bug' }

/** Nightly: the recorded checks of every bug and nothing else. Each must find something wrong, and be green without the bug. */
function verify(bugs, kinds) {
  const results = []
  const settle = (bug, { outcome, detail }) => {
    results.push({ id: bug.id, outcome, detail })
    console.log(`${bug.id} ${outcome}: ${detail}`)
  }
  const spoken = (bug, check) => bug.caughtBy.filter((one) => one.check === check)

  for (const kind of ['unit', 'pg'].filter((one) => kinds.has(one))) {
    const mine = bugs.filter((bug) => spoken(bug, kind).length > 0)
    if (mine.length === 0) continue
    const tests = (bug, files) => (kind === 'pg' ? pgReal(bug, files) : vitest('unit', files)).red
    const redAnyway = new Set(tests(null, [...new Set(mine.flatMap((bug) => spoken(bug, kind).map((one) => one.file)))]).map((one) => one.file))
    console.log(`without any bug: ${redAnyway.size === 0 ? 'green' : `red in ${[...redAnyway].join(', ')}`}`)
    for (const bug of mine) {
      const recorded = spoken(bug, kind)
      const lost = recorded.filter(({ file }) => !exists(file))
      if (lost.length > 0) {
        settle(bug, { outcome: 'missed', detail: `${lost.map(({ file }) => file).join(', ')} is gone` })
        continue
      }
      const stale = putIn(bug)
      if (stale) {
        settle(bug, { outcome: 'stale', detail: stale })
        continue
      }
      try {
        const red = tests(bug, recorded.map(({ file }) => file))
        settle(bug, verdict(recorded, red.map((one) => ({ check: kind, file: one.file, text: `${one.test}: ${one.message}`, nothing: redAnyway.has(one.file) ? ANYWAY : unasked(one, kind) }))))
      } catch (error) {
        const sql = /PG_REAL_EXTRA_SQL \S+: (.*)/.exec(error.message)?.[1]
        settle(bug, sql ? { outcome: 'stale', detail: `its SQL no longer fits: ${sql}` } : { outcome: 'unclear', detail: error.message.slice(0, 500) })
      } finally {
        restore()
      }
    }
  }

  for (const check of kinds.has('static') ? ['guards', 'types', 'lint'] : []) {
    const mine = bugs.filter((bug) => spoken(bug, check).length > 0)
    if (mine.length === 0) continue
    const { findings: anyway = [], crash: broken } = staticFindings(mine.flatMap(filesOf), new Set([check]))
    if (broken) throw new Error(`${check} stops without any bug: ${broken.file}:${broken.line} ${broken.text}`)
    const known = new Set(anyway.map((one) => `${one.rule} ${one.file}`))
    console.log(`${check} without any bug: ${known.size === 0 ? 'green' : [...known].join(', ')}`)
    const nothing = (one) => (known.has(`${one.rule} ${one.file}`) ? ANYWAY : null)
    staticChecks(
      mine,
      (bug, { findings, stale, crash }) => {
        if (stale) settle(bug, { outcome: 'stale', detail: stale })
        else if (crash) settle(bug, { outcome: 'unclear', detail: `${check} stopped at ${crash.file}:${crash.line} ${crash.text}` })
        else settle(bug, verdict(spoken(bug, check), findings.map((one) => ({ ...one, text: `${one.file}:${one.line}`, nothing: nothing(one) }))))
      },
      new Set([check]),
    )
  }
  return results
}

/** Scoring: everything near the bug, whatever bugs.json says. */
function search(bugs, kinds) {
  const results = new Map(bugs.map((bug) => [bug.id, { id: bug.id, red: [], findings: [] }]))
  if (kinds.has('unit') || kinds.has('pg')) {
    const { importers } = importGraph(TREE)
    for (const bug of bugs) {
      const result = results.get(bug.id)
      const stale = putIn(bug)
      if (stale) {
        result.stale = stale
        console.log(`${bug.id} does not fit: ${stale}`)
        continue
      }
      const started = Date.now()
      try {
        const files = filesOf(bug)
        const near = nearestTests(files, importers)
        result.related = near.length
        if (kinds.has('unit')) {
          const first = (bug.tests ?? []).filter((file) => !/\.(?:pg|tool)\.test\.ts$/.test(file))
          const unit = vitest('unit', [...new Set([...first, ...near.slice(0, NEAR)])])
          result.ran = unit.ran
          result.red.push(...unit.red)
        }
        const pgFiles = kinds.has('pg') ? [...new Set([...(bug.tests ?? []).filter(isPgTest), ...nearestPgTests(files, importers).slice(0, Math.ceil(NEAR / 3))])] : []
        if (pgFiles.length > 0) {
          const pg = pgReal(bug, pgFiles)
          result.ranPg = pg.ran
          result.red.push(...pg.red)
        }
      } catch (error) {
        result.error = String(error.message).slice(0, 4000)
      } finally {
        restore()
      }
      console.log(`${bug.id} ran ${result.ran ?? 0} of ${result.related} related${result.ranPg ? ` and ${result.ranPg} pg` : ''}, red ${result.red.length}, ${Math.round((Date.now() - started) / 1000)} s${result.error ? ` ERROR ${result.error}` : ''}`)
    }
  }
  if (kinds.has('static')) {
    staticChecks(bugs, (bug, { findings = [], unowned = [], crash, stale }) => {
      const result = results.get(bug.id)
      if (crash) findings.push(crash)
      Object.assign(result, stale ? { stale } : { findings, unowned })
      if (findings.length > 0) console.log(`${bug.id} ${findings.map((one) => `${one.check} ${one.rule} ${one.file}:${one.line}`).slice(0, 4).join('; ')}`)
    })
  }
  return [...results.values()]
}

/** Patches that only git's merge still places are written again against today's lines. */
function refresh(bugs) {
  for (const bug of bugs) {
    if (git('apply', '--check', '--whitespace=nowarn', patchOf(bug)).status === 0) continue
    const stale = putIn(bug)
    if (stale) {
      console.log(`${bug.id} does not fit (${stale}): port it by hand, or drop it if its code is gone`)
      continue
    }
    fs.writeFileSync(patchOf(bug), git('diff', '--cached', '--no-renames', '--full-index', 'HEAD').stdout)
    restore()
    console.log(`${bug.id} rewritten`)
  }
}

/** The bugs asked for. Fails when that is nothing, or a recorded bug has no patch: an empty run must not pass for a good one. */
function chosen(kinds) {
  const unknown = [...kinds].filter((kind) => !['unit', 'pg', 'static'].includes(kind))
  if (unknown.length > 0) throw new Error(`no such kind: ${unknown.join(', ')}`)
  const all = JSON.parse(fs.readFileSync(path.join(BUGS, 'bugs.json'), 'utf8')).bugs
  const only = asked.only?.split(',')
  const strangers = (only ?? []).filter((id) => !all.some((bug) => bug.id === id))
  if (strangers.length > 0) throw new Error(`not in bugs.json: ${strangers.join(', ')}`)
  const lost = all.filter((bug) => !fs.existsSync(patchOf(bug)))
  if (lost.length > 0) throw new Error(`no patch for ${lost.map((bug) => bug.id).join(', ')}`)
  const mistyped = all.flatMap((bug) => bug.caughtBy.filter((one) => !kindOf(one)).map((one) => `${bug.id} ${one.check}`))
  if (mistyped.length > 0) throw new Error(`no such check: ${mistyped.join(', ')}`)
  const verifies = !asked.search && !asked.refresh
  const bugs = all.filter((bug) => (!only || only.includes(bug.id)) && (!verifies || bug.caughtBy.some((one) => kinds.has(kindOf(one)))))
  const [shard, of] = asked.shard.split('/').map(Number)
  const share = shardOf(bugs, shard, of)
  if (share.length === 0) throw new Error('no bug to put back')
  return share
}

function main() {
  const kinds = new Set(asked.kind.split(','))
  const bugs = chosen(kinds)
  if (git('diff', '--cached', '--quiet', 'HEAD').status !== 0) throw new Error('the index holds staged changes; commit or unstage them first')

  if (asked.refresh) return refresh(bugs)

  const results = asked.search ? search(bugs, kinds) : verify(bugs, kinds)
  if (asked.out) fs.writeFileSync(asked.out, `${JSON.stringify(results, null, 1)}\n`)
  if (asked.search) return

  const count = (outcome) => results.filter((one) => one.outcome === outcome)
  const [caught, missed, unclear, stale] = ['caught', 'missed', 'unclear', 'stale'].map(count)
  const lines = [
    `Bug replay: ${results.length} bugs put back, ${caught.length} caught, ${missed.length} no longer caught, ${unclear.length} unclear, ${stale.length} out of date.`,
    ...missed.map((one) => `- ${one.id} stays green: ${one.detail}`),
    ...unclear.map((one) => `- ${one.id} is unclear: ${one.detail}`),
    ...stale.map((one) => `- ${one.id} is out of date: ${one.detail}`),
  ]
  console.log(`\n${lines.join('\n')}`)
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`)
  if (process.env.GITHUB_ACTIONS) for (const one of [...unclear, ...stale]) console.log(`::warning title=Bug replay::${one.id} ${one.outcome}: ${one.detail}`)
  if (missed.length > 0 || unclear.length > UNCLEAR_LIMIT || stale.length > results.length * STALE_LIMIT) process.exit(1)
}

main()
