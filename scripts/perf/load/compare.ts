/**
 * Compares load test summaries (run.ts) per endpoint (README.md in this folder).
 *
 *   npx tsx scripts/perf/load/compare.ts noise <run1.json> <run2.json> [--out noise.json]
 *       Two runs of the same code: each endpoint's noise floor is the relative
 *       gap between their p99 (and p95), per phase.
 *
 *   npx tsx scripts/perf/load/compare.ts ab <a1.json>,<a2.json> <b1.json>,<b2.json>
 *       Interleaved runs of two builds (ab.sh: A, B, A, B on the same host
 *       minutes): per endpoint the mean p99 and p95 of each side, the gap
 *       between the two A runs as the noise floor, and whether B is better
 *       (by more than 5 % and more than the floor), worse, or neither.
 *
 *   npx tsx scripts/perf/load/compare.ts check <before.json>[,<before2.json>] <after.json> --noise noise.json [--tolerance 1] [--min 0.25]
 *       Exits 1 when an endpoint's p99 or p95 got worse by more than its noise
 *       floor times the tolerance, and by more than --min, or its error count
 *       rose. With several before runs, each endpoint is compared with the
 *       worst of them: worse than every run of the old code, not than one slow
 *       run. Prints every row.
 *       The minimum is there because a floor measured from two runs can come
 *       out near zero by chance: with about 120 samples an endpoint's p95 is
 *       its sixth-worst request, and two runs of the same code differ by up to
 *       15 % in it on the CI runner.
 */
import fs from 'node:fs'
import { parseArgs } from 'node:util'

interface Row {
  endpoint: string
  n: number
  p50: number
  p95: number
  p99: number
  max: number
  errors: number
}
interface Summary {
  phases: Record<string, { rows: Row[]; all: Omit<Row, 'endpoint' | 'errors'> | null }>
}
/** Relative gap between two runs of the same code, per phase and endpoint ('(all)' for the whole phase). */
type Noise = Record<string, Record<string, { p95: number; p99: number }>>

const read = (f: string): Summary => JSON.parse(fs.readFileSync(f, 'utf8')) as Summary
const gap = (x: number, y: number): number => (Math.max(x, y) === 0 ? 0 : Math.abs(x - y) / Math.min(x, y))
const pct = (v: number): string => `${(v * 100).toFixed(1)}%`

function rowsOf(s: Summary, phase: string): Map<string, Row> {
  const p = s.phases[phase]
  const m = new Map<string, Row>((p?.rows ?? []).map((r) => [r.endpoint, r]))
  if (p?.all) m.set('(all)', { endpoint: '(all)', errors: 0, ...p.all })
  return m
}

/** Per phase and endpoint, the worst p50, p95, p99, max and errors of several runs. */
function worstOf(runs: Summary[]): Summary {
  const out: Summary = { phases: {} }
  for (const phase of Object.keys(runs[0].phases)) {
    const rows = new Map<string, Row>()
    for (const run of runs) {
      for (const r of run.phases[phase]?.rows ?? []) {
        const w = rows.get(r.endpoint)
        rows.set(r.endpoint, w ? { ...w, p50: Math.max(w.p50, r.p50), p95: Math.max(w.p95, r.p95), p99: Math.max(w.p99, r.p99), max: Math.max(w.max, r.max), errors: Math.max(w.errors, r.errors) } : { ...r })
      }
    }
    const alls = runs.map((run) => run.phases[phase]?.all).filter((x): x is NonNullable<typeof x> => Boolean(x))
    out.phases[phase] = {
      rows: [...rows.values()],
      all: alls.length === 0 ? null : alls.reduce((w, x) => ({ n: w.n, p50: Math.max(w.p50, x.p50), p95: Math.max(w.p95, x.p95), p99: Math.max(w.p99, x.p99), max: Math.max(w.max, x.max) })),
    }
  }
  return out
}

function noise(a: Summary, b: Summary): Noise {
  const out: Noise = {}
  for (const phase of Object.keys(a.phases)) {
    if (!b.phases[phase]) continue
    out[phase] = {}
    const ra = rowsOf(a, phase)
    const rb = rowsOf(b, phase)
    for (const [name, x] of ra) {
      const y = rb.get(name)
      if (y) out[phase][name] = { p95: gap(x.p95, y.p95), p99: gap(x.p99, y.p99) }
    }
  }
  return out
}

/** compare.ts ab: 0 when no endpoint is worse, 1 otherwise. */
function ab(as: Summary[], bs: Summary[]): number {
  const mean = (xs: number[]): number => xs.reduce((s, x) => s + x, 0) / xs.length
  let worse = 0
  for (const phase of Object.keys(as[0].phases)) {
    const aRows = as.map((r) => rowsOf(r, phase))
    const bRows = bs.map((r) => rowsOf(r, phase))
    console.log(`\n${phase}${' '.repeat(Math.max(1, 38 - phase.length))}   p99 A      B   change   noise   p95 A      B   verdict`)
    for (const name of aRows[0].keys()) {
      const a = aRows.map((m) => m.get(name)).filter((x): x is Row => Boolean(x))
      const b = bRows.map((m) => m.get(name)).filter((x): x is Row => Boolean(x))
      if (a.length === 0 || b.length === 0) continue
      const a99 = mean(a.map((r) => r.p99))
      const b99 = mean(b.map((r) => r.p99))
      const a95 = mean(a.map((r) => r.p95))
      const b95 = mean(b.map((r) => r.p95))
      const floor99 = a.length > 1 ? gap(a[0].p99, a[1].p99) : 0.1
      const floor95 = a.length > 1 ? gap(a[0].p95, a[1].p95) : 0.1
      const d99 = (b99 - a99) / a99
      const d95 = (b95 - a95) / a95
      const errs = b.some((r, i) => r.errors > (a[i]?.errors ?? 0))
      const better = -d99 > 0.05 && -d99 > floor99
      const isWorse = d99 > Math.max(0.05, floor99) || d95 > Math.max(0.05, floor95) || errs
      if (isWorse) worse += 1
      console.log(
        `  ${name.padEnd(38)} ${a99.toFixed(0).padStart(7)} ${b99.toFixed(0).padStart(6)} ${pct(d99).padStart(8)} ${pct(floor99).padStart(7)} ${a95.toFixed(0).padStart(7)} ${b95.toFixed(0).padStart(6)}   ${isWorse ? 'WORSE' : better ? 'better' : 'flat'}`,
      )
    }
  }
  return worse > 0 ? 1 : 0
}

function main(): void {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { out: { type: 'string' }, noise: { type: 'string' }, tolerance: { type: 'string', default: '1' }, min: { type: 'string', default: '0.25' } },
  })
  const [mode, fa, fb] = positionals
  if (!fa || !fb || (mode !== 'noise' && mode !== 'check' && mode !== 'ab')) throw new Error('usage: compare.ts noise|check|ab <a.json> <b.json>')
  if (mode === 'ab') {
    process.exit(ab(fa.split(',').map(read), fb.split(',').map(read)))
  }
  const befores = fa.split(',').map(read)
  const a = befores.length === 1 ? befores[0] : worstOf(befores)
  const b = read(fb)

  if (mode === 'noise') {
    const n = noise(a, b)
    for (const [phase, rows] of Object.entries(n)) {
      console.log(`\n${phase}: noise floor (relative gap between two runs of the same code)`)
      for (const [name, v] of Object.entries(rows)) console.log(`  ${name.padEnd(38)} p95 ${pct(v.p95).padStart(7)}  p99 ${pct(v.p99).padStart(7)}`)
    }
    if (values.out) fs.writeFileSync(values.out, JSON.stringify(n, null, 1) + '\n')
    return
  }

  if (!values.noise) throw new Error('check needs --noise <noise.json> from compare.ts noise')
  const floor = JSON.parse(fs.readFileSync(values.noise, 'utf8')) as Noise
  const tolerance = Number(values.tolerance)
  const minimum = Number(values.min)
  const regressions: string[] = []
  for (const phase of Object.keys(b.phases)) {
    const before = rowsOf(a, phase)
    const after = rowsOf(b, phase)
    console.log(`\n${phase}${' '.repeat(Math.max(1, 38 - phase.length))}   p99 before    after   change   noise    p95 change   noise`)
    for (const [name, y] of after) {
      const x = before.get(name)
      if (!x) continue
      const n = floor[phase]?.[name] ?? { p95: 0.1, p99: 0.1 }
      const floor99 = Math.max(n.p99 * tolerance, minimum)
      const floor95 = Math.max(n.p95 * tolerance, minimum)
      const d99 = (y.p99 - x.p99) / x.p99
      const d95 = (y.p95 - x.p95) / x.p95
      const why = [
        d99 > floor99 ? `p99 ${x.p99.toFixed(1)} -> ${y.p99.toFixed(1)} (${pct(d99)}, floor ${pct(floor99)})` : '',
        d95 > floor95 ? `p95 ${x.p95.toFixed(1)} -> ${y.p95.toFixed(1)} (${pct(d95)}, floor ${pct(floor95)})` : '',
        y.errors > x.errors ? `errors ${x.errors} -> ${y.errors}` : '',
      ].filter(Boolean)
      if (why.length > 0) regressions.push(`${phase} ${name}: ${why.join('; ')}`)
      console.log(
        `  ${name.padEnd(38)} ${x.p99.toFixed(1).padStart(9)} ${y.p99.toFixed(1).padStart(8)} ${pct(d99).padStart(8)} ${pct(floor99).padStart(7)}  ${pct(d95).padStart(8)} ${pct(floor95).padStart(7)}${why.length > 0 ? '  WORSE' : ''}`,
      )
    }
  }
  if (regressions.length > 0) {
    console.error(`\n${regressions.length} endpoint(s) got worse beyond the floor:`)
    for (const r of regressions) console.error(`  ${r}`)
    process.exit(1)
  }
  console.log('\nno endpoint got worse beyond its floor')
}

main()
