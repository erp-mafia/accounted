/**
 * The API load test (README.md in this folder). k6, fixed arrival rate,
 * against a production build (`next start`) on the local stack, never against
 * production: run.ts refuses any base URL that is not on this machine.
 *
 *   k6 run -e PLAN=.local/load/plan.json -e SECRETS=.local/load/secrets.json \
 *          -e BASE=http://localhost:64508 [-e ONLY=mcp.query_journal,...] \
 *          [-e SOLO_RATE=10 -e SOLO_SECONDS=60] [-e MIXED_RATE=30 -e MIXED_SECONDS=300] \
 *          [-e PHASES=solo,mixed] scripts/perf/load/load.k6.js
 *
 * Phases:
 *   solo   each endpoint alone, one after the other, at SOLO_RATE requests a
 *          second for SOLO_SECONDS
 *   mixed  every endpoint at once for MIXED_SECONDS, MIXED_RATE requests a
 *          second in all, shared by production's weekly volume with a floor
 *          (MIXED_FLOOR, a share) so every endpoint gets samples
 *
 * Each endpoint cycles through its own planned requests in order (the
 * scenario's iteration number picks the next), so a cache keyed on the
 * request cannot win by repetition, and two runs send the same sequence.
 *
 * An error is a response that is not 2xx, a failed connection or timeout, or a
 * JSON-RPC answer with an error or a tool result marked isError: every planned
 * request answers 2xx without an error when the plan is written.
 */
import http from 'k6/http'
import exec from 'k6/execution'
import { Rate, Trend } from 'k6/metrics'

const plan = JSON.parse(open(__ENV.PLAN))
const secrets = JSON.parse(open(__ENV.SECRETS))
const BASE = __ENV.BASE
const only = __ENV.ONLY ? new Set(__ENV.ONLY.split(',')) : null
const phases = new Set((__ENV.PHASES || 'solo,mixed').split(','))
const SOLO_RATE = Number(__ENV.SOLO_RATE || 4)
const SOLO_SECONDS = Number(__ENV.SOLO_SECONDS || 90)
const MIXED_RATE = Number(__ENV.MIXED_RATE || 12)
const MIXED_SECONDS = Number(__ENV.MIXED_SECONDS || 300)
const MIXED_FLOOR = Number(__ENV.MIXED_FLOOR || 0.02)
// Between solo scenarios: what one left queued drains before the next starts.
const GAP_SECONDS = 15

const endpoints = plan.endpoints.filter((e) => !only || only.has(e.name))
const byName = Object.fromEntries(endpoints.map((e) => [e.name, e]))

const latency = new Trend('endpoint_ms', true)
const errors = new Rate('endpoint_errors')

/** Each endpoint's share of the mixed rate: production's weekly volume, at least the floor. */
function mixedShares() {
  const total = endpoints.reduce((s, e) => s + e.prodWeekly, 0)
  const raw = endpoints.map((e) => Math.max(e.prodWeekly / total, MIXED_FLOOR))
  const sum = raw.reduce((s, v) => s + v, 0)
  return Object.fromEntries(endpoints.map((e, i) => [e.name, raw[i] / sum]))
}

function buildScenarios() {
  const scenarios = {}
  const thresholds = {}
  let start = 0
  const add = (phase, endpoint, rate, seconds, startAt) => {
    const id = `${phase}__${endpoint.name.replace(/[^a-zA-Z0-9_]/g, '_')}`
    // k6 counts a rate below one a second in timeUnit: keep at least one per 10 s.
    const perTenSeconds = Math.max(1, Math.round(rate * 10))
    scenarios[id] = {
      executor: 'constant-arrival-rate',
      rate: perTenSeconds,
      timeUnit: '10s',
      duration: `${seconds}s`,
      startTime: `${startAt}s`,
      preAllocatedVUs: Math.max(2, Math.ceil(rate * 2)),
      maxVUs: Math.max(20, Math.ceil(rate * 20)),
      exec: 'hit',
      env: { ENDPOINT: endpoint.name },
      tags: { phase, endpoint: endpoint.name },
      gracefulStop: '30s',
    }
    // A threshold per tag set makes k6 keep the submetric for the summary.
    thresholds[`endpoint_ms{phase:${phase},endpoint:${endpoint.name}}`] = ['max>=0']
    thresholds[`endpoint_errors{phase:${phase},endpoint:${endpoint.name}}`] = ['rate>=0']
  }
  if (phases.has('solo')) {
    for (const e of endpoints) {
      add('solo', e, e.soloRate || SOLO_RATE, SOLO_SECONDS, start)
      start += SOLO_SECONDS + GAP_SECONDS
    }
  }
  if (phases.has('mixed')) {
    const shares = mixedShares()
    for (const e of endpoints) add('mixed', e, MIXED_RATE * shares[e.name], MIXED_SECONDS, start)
    thresholds['endpoint_ms{phase:mixed}'] = ['max>=0']
    thresholds['endpoint_errors{phase:mixed}'] = ['rate>=0']
  }
  return { scenarios, thresholds }
}

const built = buildScenarios()

export const options = {
  scenarios: built.scenarios,
  thresholds: built.thresholds,
  summaryTrendStats: ['count', 'med', 'p(95)', 'p(99)', 'max'],
  discardResponseBodies: false,
  insecureSkipTLSVerify: false,
  noCookiesReset: true,
  setupTimeout: '120s',
}

/** Cookie header for a signed-in user, from the login route's Set-Cookie. */
function signIn(user) {
  const jar = http.cookieJar()
  jar.clear(BASE)
  const res = http.post(
    `${BASE}/api/auth/login`,
    JSON.stringify({ email: secrets[user].email, password: secrets[user].password }),
    { headers: { 'content-type': 'application/json' }, tags: { phase: 'setup' } },
  )
  if (res.status !== 200) throw new Error(`login as ${user} failed: ${res.status} ${res.body}`)
  // The first request after a login mints the session-timeout cookie; a
  // browser keeps it, so later requests do not mint it again. One request
  // through the jar gives the load test the cookies a browser holds.
  const warm = http.get(`${BASE}/api/auth/heartbeat`, { tags: { phase: 'setup' } })
  if (warm.status !== 200) throw new Error(`first request as ${user} failed: ${warm.status} ${warm.body}`)
  const cookies = jar.cookiesForURL(BASE)
  return Object.entries(cookies)
    .map(([name, values]) => `${name}=${values[0]}`)
    .join('; ')
}

export function setup() {
  return { cookie: { a: signIn('a'), b: signIn('b') } }
}

function isRpcError(res) {
  const type = res.headers['Content-Type'] || ''
  if (!type.includes('json') || !res.body) return false
  const body = res.body
  if (body.indexOf('"error"') === -1 && body.indexOf('"isError":true') === -1) return false
  try {
    const parsed = JSON.parse(body)
    return Boolean(parsed && (parsed.error || (parsed.result && parsed.result.isError)))
  } catch (_) {
    return false
  }
}

export function hit(data) {
  const endpoint = byName[__ENV.ENDPOINT]
  const req = endpoint.requests[exec.scenario.iterationInTest % endpoint.requests.length]
  const headers = { accept: 'application/json, text/event-stream' }
  if (req.auth === 'key') headers.authorization = `Bearer ${secrets[req.user].apiKey}`
  else headers.cookie = data.cookie[req.user]
  let body = null
  if (req.body !== undefined) {
    headers['content-type'] = 'application/json'
    body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body)
  }
  const res = http.request(req.method, BASE + req.path, body, { headers, timeout: '30s', tags: { endpoint: endpoint.name } })
  const failed = res.status < 200 || res.status >= 300 || (endpoint.name.startsWith('mcp.') && isRpcError(res))
  latency.add(res.timings.duration, { endpoint: endpoint.name })
  errors.add(failed, { endpoint: endpoint.name })
}

function row(metrics, phase, name) {
  const t = metrics[`endpoint_ms{phase:${phase},endpoint:${name}}`]
  const e = metrics[`endpoint_errors{phase:${phase},endpoint:${name}}`]
  if (!t) return null
  const v = t.values
  return {
    endpoint: name,
    n: v.count,
    p50: v.med,
    p95: v['p(95)'],
    p99: v['p(99)'],
    max: v.max,
    errors: e ? Math.round(e.values.rate * v.count) : 0,
  }
}

export function handleSummary(data) {
  const out = { startedAt: new Date(Date.now() - data.state.testRunDurationMs).toISOString(), base: BASE, phases: {} }
  for (const phase of ['solo', 'mixed']) {
    if (!phases.has(phase)) continue
    const rows = endpoints.map((e) => row(data.metrics, phase, e.name)).filter(Boolean)
    const all = data.metrics[`endpoint_ms{phase:${phase}}`]
    out.phases[phase] = {
      rows,
      all: all
        ? { n: all.values.count, p50: all.values.med, p95: all.values['p(95)'], p99: all.values['p(99)'], max: all.values.max }
        : null,
    }
  }
  const fmt = (n) => (n === undefined || n === null ? '-' : n.toFixed(1))
  let text = ''
  for (const [phase, p] of Object.entries(out.phases)) {
    text += `\n${phase}\n${'endpoint'.padEnd(38)}${'n'.padStart(7)}${'p50'.padStart(9)}${'p95'.padStart(9)}${'p99'.padStart(9)}${'max'.padStart(9)}${'err'.padStart(6)}\n`
    for (const r of p.rows) {
      text += `${r.endpoint.padEnd(38)}${String(r.n).padStart(7)}${fmt(r.p50).padStart(9)}${fmt(r.p95).padStart(9)}${fmt(r.p99).padStart(9)}${fmt(r.max).padStart(9)}${String(r.errors).padStart(6)}\n`
    }
    if (p.all) text += `${'(all together)'.padEnd(38)}${String(p.all.n).padStart(7)}${fmt(p.all.p50).padStart(9)}${fmt(p.all.p95).padStart(9)}${fmt(p.all.p99).padStart(9)}${fmt(p.all.max).padStart(9)}\n`
  }
  const file = __ENV.OUT || 'load-summary.json'
  return { stdout: text + '\n', [file]: JSON.stringify(out, null, 1) }
}
