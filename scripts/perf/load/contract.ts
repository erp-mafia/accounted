/**
 * The contract lock for the API load test (README.md in this folder): what
 * every planned request answers, so a change made for speed that changes an
 * answer, even for one user, is caught.
 *
 *   npx tsx scripts/perf/load/contract.ts record [--file <path>]
 *   npx tsx scripts/perf/load/contract.ts verify [--file <path>] [--only a,b]
 *
 * For every request in the plan it sends four variants: as planned (the
 * owner), the same request as the other user, the same request without
 * credentials, and (once per endpoint) the plan's malformed requests. It keeps
 * the status, the headers that carry meaning (KEY_HEADERS, and the names and
 * flags of any cookie set, never a value) and the body, with JSON parsed and
 * the JSON inside an MCP tool result parsed too.
 *
 * `record` sends everything twice and marks as volatile only the JSON paths
 * whose value differed between the two passes (request ids, timestamps, the
 * session cookie state, counters a request itself moves): verify ignores
 * those values and compares everything else exactly. Record once, on the
 * code before the change, and never record again to make a failure go away:
 * a failing verify means the change altered an answer.
 *
 * Answers that depend on today's date are stable within a day: record and
 * verify on the same day (CI does both in one job).
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { parseArgs } from 'node:util'
import type { LoadSecrets } from './prepare'
import type { Plan, PlannedRequest, User } from './plan'
import { CONTRACT_FILE, PLAN_FILE, readJson, readLocalStack, SECRETS_FILE } from './stack'

const KEY_HEADERS = [
  'content-type',
  'cache-control',
  'www-authenticate',
  'allow',
  'retry-after',
  'location',
  'content-disposition',
  'x-active-company-id',
  'x-accounted-active-company',
  'x-session-timeout-reason',
] as const

type Variant = 'owner' | 'other' | 'anonymous' | 'bad'

interface Probe {
  key: string
  endpoint: string
  variant: Variant
  request: PlannedRequest
}

interface Snapshot {
  status: number
  headers: Record<string, string>
  cookies: string[]
  body: unknown
}

interface ContractFile {
  recordedAt: string
  /** JSON paths (with array indexes as *) whose values change between identical requests, per probe key. */
  volatile: Record<string, string[]>
  snapshots: Record<string, Snapshot>
}

const VOLATILE = '<volatile>'

function probesOf(plan: Plan): Probe[] {
  const other = (u: User): User => (u === 'a' ? 'b' : 'a')
  const out: Probe[] = []
  for (const e of plan.endpoints) {
    e.requests.forEach((r, i) => {
      out.push({ key: `${e.name}#${i}#owner`, endpoint: e.name, variant: 'owner', request: r })
      out.push({ key: `${e.name}#${i}#other`, endpoint: e.name, variant: 'other', request: { ...r, user: other(r.user) } })
      out.push({ key: `${e.name}#${i}#anonymous`, endpoint: e.name, variant: 'anonymous', request: r })
    })
    e.badInput.forEach((r, i) => out.push({ key: `${e.name}#bad${i}#bad`, endpoint: e.name, variant: 'bad', request: r }))
  }
  return out
}

/** JSON values parsed all the way down: a string that holds a JSON object or array is parsed too (MCP tool results). */
function deepParse(value: unknown): unknown {
  if (typeof value === 'string') {
    const t = value.trim()
    if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
      try {
        return deepParse(JSON.parse(t))
      } catch {
        return value
      }
    }
    return value
  }
  if (Array.isArray(value)) return value.map(deepParse)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, deepParse(v)]))
  }
  return value
}

/** Every leaf as path -> value, arrays as their index. */
function leaves(value: unknown, path = '$', out = new Map<string, unknown>()): Map<string, unknown> {
  if (Array.isArray(value)) {
    out.set(`${path}.length`, value.length)
    value.forEach((v, i) => leaves(v, `${path}[${i}]`, out))
  } else if (value && typeof value === 'object') {
    out.set(`${path}.keys`, Object.keys(value as object).sort().join(','))
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) leaves(v, `${path}.${k}`, out)
  } else {
    out.set(path, value)
  }
  return out
}

function maskVolatile(value: unknown, volatile: Set<string>, path = '$'): unknown {
  if (volatile.has(path)) return VOLATILE
  if (Array.isArray(value)) return value.map((v, i) => maskVolatile(v, volatile, `${path}[${i}]`))
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, maskVolatile(v, volatile, `${path}.${k}`)]),
    )
  }
  return value
}

function cookieShape(setCookie: string): string {
  const [pair, ...attrs] = setCookie.split(';').map((s) => s.trim())
  const name = pair.split('=')[0]
  // Chunked session cookies (.0/.1) vary in count with the token's length.
  const stable = name.replace(/\.\d+$/, '.N')
  const flags = attrs
    .map((a) => a.split('=')[0].toLowerCase())
    .filter((a) => a !== 'expires' && a !== 'max-age')
    .sort()
  return `${stable};${flags.join(';')}`
}

async function signIn(base: string, email: string, password: string): Promise<string> {
  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  })
  if (res.status !== 200) throw new Error(`login ${email}: ${res.status} ${await res.text()}`)
  return res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ')
}

async function snapshot(base: string, probe: Probe, secrets: LoadSecrets, cookies: Record<User, string>): Promise<Snapshot> {
  const r = probe.request
  const headers: Record<string, string> = { accept: 'application/json, text/event-stream' }
  if (probe.variant !== 'anonymous') {
    if (r.auth === 'key') headers.authorization = `Bearer ${secrets[r.user].apiKey}`
    else headers.cookie = cookies[r.user]
  }
  let body: string | undefined
  if (r.body !== undefined) {
    headers['content-type'] = 'application/json'
    body = typeof r.body === 'string' ? r.body : JSON.stringify(r.body)
  }
  const res = await fetch(base + r.path, { method: r.method, headers, body, redirect: 'manual' })
  const text = await res.text()
  let parsed: unknown = text
  if ((res.headers.get('content-type') ?? '').includes('json')) {
    try {
      parsed = deepParse(JSON.parse(text))
    } catch {
      parsed = text
    }
  }
  const keyHeaders: Record<string, string> = {}
  for (const h of KEY_HEADERS) {
    const v = res.headers.get(h)
    if (v !== null) keyHeaders[h] = v
  }
  return { status: res.status, headers: keyHeaders, cookies: res.headers.getSetCookie().map(cookieShape).sort(), body: parsed }
}

async function pool<T, R>(items: T[], size: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (next < items.length) {
        const i = next++
        out[i] = await fn(items[i], i)
      }
    }),
  )
  return out
}

async function takeAll(base: string, probes: Probe[], secrets: LoadSecrets): Promise<Snapshot[]> {
  const cookies = {
    a: await signIn(base, secrets.a.email, secrets.a.password),
    b: await signIn(base, secrets.b.email, secrets.b.password),
  }
  let done = 0
  return pool(probes, 4, async (p) => {
    const s = await snapshot(base, p, secrets, cookies)
    if (++done % 500 === 0) console.log(`  ${done} of ${probes.length}`)
    return s
  })
}

/** Object keys sorted, arrays as they are: key order carries no meaning in JSON, array order does. */
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as object)
        .sort()
        .map((k) => [k, sortKeys((value as Record<string, unknown>)[k])]),
    )
  }
  return value
}

function comparable(s: Snapshot, volatile: string[]): unknown {
  const set = new Set(volatile)
  return sortKeys({ status: s.status, headers: maskVolatile(s.headers, set, '$headers'), cookies: s.cookies, body: maskVolatile(s.body, set) })
}

function firstDifference(a: unknown, b: unknown): string {
  const la = leaves(a)
  const lb = leaves(b)
  for (const [k, v] of la) {
    if (!lb.has(k)) return `${k}: missing now (was ${JSON.stringify(v)?.slice(0, 120)})`
    if (JSON.stringify(lb.get(k)) !== JSON.stringify(v)) {
      return `${k}: ${JSON.stringify(v)?.slice(0, 120)} -> ${JSON.stringify(lb.get(k))?.slice(0, 120)}`
    }
  }
  for (const k of lb.keys()) if (!la.has(k)) return `${k}: new (${JSON.stringify(lb.get(k))?.slice(0, 120)})`
  return 'no leaf differs'
}

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { file: { type: 'string', default: CONTRACT_FILE }, only: { type: 'string' } },
  })
  const mode = positionals[0]
  if (mode !== 'record' && mode !== 'verify') throw new Error('usage: contract.ts record|verify [--file <path>] [--only a,b]')
  const stack = readLocalStack()
  const secrets = readJson<LoadSecrets>(SECRETS_FILE)
  const plan = readJson<Plan>(PLAN_FILE)
  const only = values.only ? new Set(values.only.split(',')) : null
  const probes = probesOf(plan).filter((p) => !only || only.has(p.endpoint))
  const file = values.file as string

  if (mode === 'record') {
    if (fs.existsSync(file)) throw new Error(`${file} exists: the contract is recorded once. Delete it only together with the code change it was recorded for.`)
    console.log(`recording ${probes.length} probes, twice`)
    const first = await takeAll(stack.appUrl, probes, secrets)
    const second = await takeAll(stack.appUrl, probes, secrets)
    const contract: ContractFile = { recordedAt: new Date().toISOString(), volatile: {}, snapshots: {} }
    probes.forEach((p, i) => {
      const a = leaves({ ...first[i], headers: undefined, cookies: undefined })
      const b = leaves({ ...second[i], headers: undefined, cookies: undefined })
      const vol = new Set<string>()
      for (const [k, v] of a) if (!b.has(k) || JSON.stringify(b.get(k)) !== JSON.stringify(v)) vol.add(k.replace(/^\$\.body/, '$').replace(/\.(length|keys)$/, ''))
      for (const [k, v] of Object.entries(first[i].headers)) if (second[i].headers[k] !== v) vol.add(`$headers.${k}`)
      if (first[i].status !== second[i].status) throw new Error(`${p.key}: status changed between two identical requests (${first[i].status}, ${second[i].status})`)
      contract.volatile[p.key] = [...vol]
      contract.snapshots[p.key] = second[i]
    })
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, zlib.gzipSync(JSON.stringify(contract)), { mode: 0o600 })
    const volatileProbes = Object.values(contract.volatile).filter((v) => v.length > 0).length
    console.log(`recorded ${probes.length} probes to ${file}; ${volatileProbes} have volatile values`)
    return
  }

  const contract = JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString('utf8')) as ContractFile
  const now = await takeAll(stack.appUrl, probes, secrets)
  const failures: string[] = []
  probes.forEach((p, i) => {
    const was = contract.snapshots[p.key]
    if (!was) {
      failures.push(`${p.key}: not in the recorded contract`)
      return
    }
    const vol = contract.volatile[p.key] ?? []
    const a = comparable(was, vol)
    const b = comparable(now[i], vol)
    if (JSON.stringify(a) !== JSON.stringify(b)) failures.push(`${p.key}: ${firstDifference(a, b)}`)
  })
  if (failures.length > 0) {
    console.error(`contract broken: ${failures.length} of ${probes.length} probes answer differently`)
    for (const f of failures.slice(0, 40)) console.error(`  ${f}`)
    process.exit(1)
  }
  console.log(`contract holds: ${probes.length} probes answer as recorded`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
