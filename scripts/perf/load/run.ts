/**
 * Runs the k6 load test (load.k6.js) against the local stack's production
 * server and keeps the summary (README.md in this folder):
 *
 *   npx tsx scripts/perf/load/run.ts --label baseline-1 [--phases solo,mixed] [--only a,b]
 *       [--solo-rate 10 --solo-seconds 60] [--mixed-rate 30 --mixed-seconds 300]
 *
 * Refuses any base URL that is not on this machine: the load test never runs
 * against production or anything that writes, charges or emails. The summary
 * goes to .local/load/results/<label>.json.
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { LOAD_DIR, PLAN_FILE, readLocalStack, SECRETS_FILE } from './stack'

const { values } = parseArgs({
  options: {
    label: { type: 'string' },
    phases: { type: 'string', default: 'solo,mixed' },
    only: { type: 'string' },
    'solo-rate': { type: 'string', default: '10' },
    'solo-seconds': { type: 'string', default: '60' },
    'mixed-rate': { type: 'string', default: '30' },
    'mixed-seconds': { type: 'string', default: '300' },
    'mixed-floor': { type: 'string', default: '0.01' },
    base: { type: 'string' },
  },
})

if (!values.label || !/^[a-z0-9._-]+$/i.test(values.label)) throw new Error('--label <name> is required (letters, digits, . _ -)')
const stack = readLocalStack()
const base = values.base ?? stack.appUrl
const host = new URL(base).hostname
if (!['localhost', '127.0.0.1', '::1'].includes(host)) throw new Error(`refusing to load-test ${base}: local stack only`)

const resultsDir = path.join(LOAD_DIR, 'results')
fs.mkdirSync(resultsDir, { recursive: true })
const out = path.join(resultsDir, `${values.label}.json`)
if (fs.existsSync(out)) throw new Error(`${out} exists: pick another label`)

const env: Record<string, string> = {
  PLAN: path.resolve(PLAN_FILE),
  SECRETS: path.resolve(SECRETS_FILE),
  BASE: base,
  PHASES: values.phases as string,
  SOLO_RATE: values['solo-rate'] as string,
  SOLO_SECONDS: values['solo-seconds'] as string,
  MIXED_RATE: values['mixed-rate'] as string,
  MIXED_SECONDS: values['mixed-seconds'] as string,
  MIXED_FLOOR: values['mixed-floor'] as string,
  OUT: path.resolve(out),
}
if (values.only) env.ONLY = values.only
const args = ['run', '--quiet', '--no-usage-report', ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]), path.join(__dirname, 'load.k6.js')]
const res = spawnSync('k6', args, { stdio: 'inherit' })
if (res.status !== 0) process.exit(res.status ?? 1)
console.log(`summary: ${out}`)
