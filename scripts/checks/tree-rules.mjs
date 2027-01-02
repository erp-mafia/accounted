#!/usr/bin/env node
/**
 * Guard: rules that no single line can answer.
 *
 * The other guards look at a line or a file. The mistakes here need two files
 * to be seen: a rule one file writes and no other file asks, a download route
 * a screen opens in a new tab. Each file in scripts/checks/tree-rules/ is one
 * such rule and one default export:
 *
 *   rule     kebab-case name, the same as the file name
 *   says     the rule, one sentence
 *   why      the failures that made it a rule
 *   fix      what to write instead
 *   wants    (file) => whether the rule reads this file
 *   load     (file, text, ast) => what the rule needs to know of it, or null;
 *            ast() is the parsed source, parsed once for all rules
 *   find     (Map of file to what load gave) => [{ file, what, line?, note? }]
 *   allowed  { 'file what': reason } for a finding that is right as it is;
 *            an entry that matches nothing is told of
 *   named    true when `what` is a name of its own, such as an export's
 *
 * `what` names the thing found and holds no line number, so moving code does
 * not make a finding new. What predates a rule is listed in
 * tree-rules-baseline.json and may only shrink; a listed thing that moves to
 * another file is still the listed one (againstBaseline).
 *
 * Every tracked file is read and parsed once, on a thread beside the other
 * guards (startTreeRules).
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import ts from 'typescript'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const RULE_DIR = path.join(HERE, 'tree-rules')
const TREE_RULES_BASELINE = path.join(HERE, 'tree-rules-baseline.json')
const REQUIRED = ['rule', 'says', 'why', 'fix', 'wants', 'load', 'find']

/** Rejects a rule file that could not teach the reader anything. */
export function validateTreeRule(rule, fileName) {
  for (const field of REQUIRED) if (!rule?.[field]) throw new Error(`tree rule ${fileName}: missing ${field}`)
  if (`${rule.rule}.mjs` !== fileName) throw new Error(`tree rule ${fileName}: rule is named ${rule.rule}`)
  return rule
}

export async function loadTreeRules(dir = RULE_DIR) {
  const files = fs.readdirSync(dir).filter((file) => file.endsWith('.mjs')).sort()
  return Promise.all(files.map(async (file) => validateTreeRule((await import(pathToFileURL(path.join(dir, file)).href)).default, file)))
}

/** The files of the repo, tracked or new, forward slashes, relative to root. */
export function repoFiles(root) {
  const listed = execFileSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    encoding: 'utf8',
    maxBuffer: 1 << 28,
  })
  return [...new Set(listed.split('\0'))].filter((file) => file && fs.existsSync(path.join(root, file))).sort()
}

/** What each of `rules` needs to know of one file: { rule name: facts }. */
export function loadFile(rules, file, text) {
  let source
  const ast = () => (source ??= ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true))
  const facts = {}
  for (const rule of rules) {
    if (!rule.wants(file)) continue
    const known = rule.load(file, text, ast)
    if (known) facts[rule.rule] = known
  }
  return facts
}

/** The findings of every rule: { rule name: [{ file, what, line?, note? }] }. `idle` collects the `allowed` entries that match nothing. */
export function findAll(rules, loaded, idle = []) {
  const found = {}
  for (const rule of rules) {
    const facts = new Map()
    for (const [file, all] of loaded) if (all[rule.rule]) facts.set(file, all[rule.rule])
    const all = rule.find(facts)
    const allowed = Object.keys(rule.allowed ?? {})
    idle.push(...allowed.filter((entry) => !all.some((one) => key(one) === entry)).map((entry) => `${rule.rule}: ${entry}`))
    found[rule.rule] = all
      .filter((one) => !allowed.includes(key(one)))
      .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : (a.line ?? 0) - (b.line ?? 0)))
  }
  return found
}

export function readTree(root, rules) {
  const loaded = new Map()
  for (const file of repoFiles(root)) {
    if (!rules.some((rule) => rule.wants(file))) continue
    loaded.set(file, loadFile(rules, file, fs.readFileSync(path.join(root, file), 'utf8')))
  }
  return loaded
}

const key = (one) => `${one.file} ${one.what}`

/**
 * What is new against the listed `file what` entries, and which entries are
 * gone. A gone entry moved when the same `what` turns up in another file and
 * is a name of its own, or its old file is gone. Any other was put right, and
 * makes no room for the same mistake somewhere else.
 *
 * @param {{ rule: string, named?: boolean }} rule
 * @param {{ file: string, what: string }[]} findings
 * @param {string[]} [listed]
 * @param {(file: string) => boolean} [exists]
 */
export function againstBaseline(rule, findings, listed = [], exists = () => true) {
  const now = new Set(findings.map(key))
  const before = new Set(listed)
  const gone = listed.filter((one) => !now.has(one))
  const free = new Map()
  for (const one of gone) {
    const space = one.indexOf(' ')
    const what = one.slice(space + 1)
    if (rule.named || !exists(one.slice(0, space))) free.set(what, (free.get(what) ?? 0) + 1)
  }
  const added = []
  for (const one of findings) {
    if (before.has(key(one))) continue
    if (free.get(one.what)) free.set(one.what, free.get(one.what) - 1)
    else added.push(one)
  }
  return { added, gone }
}

/**
 * The baseline with what is gone taken off it. It never grows: only a rule it
 * does not know yet has today's findings listed, which is how a rule starts.
 */
export function lowerBaseline(rules, found, baseline, exists) {
  return Object.fromEntries(
    rules.map((rule) => {
      const findings = found[rule.rule]
      if (!baseline[rule.rule]) return [rule.rule, findings.map(key)]
      const added = new Set(againstBaseline(rule, findings, baseline[rule.rule], exists).added)
      return [rule.rule, findings.filter((one) => !added.has(one)).map(key)]
    }),
  )
}

export function writeTreeRulesBaseline(baseline) {
  fs.writeFileSync(TREE_RULES_BASELINE, `${JSON.stringify(baseline, null, 2)}\n`)
}

export function readTreeRulesBaseline() {
  return fs.existsSync(TREE_RULES_BASELINE) ? JSON.parse(fs.readFileSync(TREE_RULES_BASELINE, 'utf8')) : {}
}

/** The findings of every rule and the idle `allowed` entries, { found, idle }, worked out on a thread beside the caller. */
export function startTreeRules(root) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(fileURLToPath(import.meta.url), { workerData: { treeRules: { root } } })
    worker.once('message', resolve)
    worker.once('error', reject)
  })
}

if (!isMainThread && workerData?.treeRules) {
  const { root } = workerData.treeRules
  const rules = await loadTreeRules()
  const idle = []
  parentPort.postMessage({ found: findAll(rules, readTree(root, rules), idle), idle })
}
