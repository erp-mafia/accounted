/**
 * pg-real tests for 20261220181500_sie_append_plan_reads_the_year_once: the
 * plan gives exactly the verdicts the body before it gave, and reads the
 * year's entries a bounded number of times however the planner joins them.
 *
 *   - The oracle: the previous body, taken from its own migration, beside the
 *     current one on generated years: posted, reversed, draft and cancelled
 *     copies, the same source number booked again, numbers and series that are
 *     missing, stornos on the same or another date, undo receipts of the right
 *     and of another batch, receipts that name nothing, other programs, other
 *     entries on the same dates. The previous body is planned without nested
 *     loops here: its verdicts do not depend on how it is joined, its time
 *     does. With them, forty years of one company took it a minute whenever
 *     the tables, as earlier test files left them, led the planner there,
 *     while the current body took a second.
 *   - The index: in the same years a voucher names the verifikat that has its
 *     number (numberHeld, 20270101113655) just where
 *     journal_import_source_owned_idx would refuse it.
 *   - The work: a year whose import was replaced, planned with nested loops
 *     only and without the index on the posted source number, reads each entry
 *     a handful of times and not once per reversed copy.
 *
 * The rows are written with triggers off, in a transaction that is rolled back.
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { seedCompany } from './fixtures'
import type { PlanNode } from './nested-plans'
import { getPool } from './setup'

const PREVIOUS = join(process.cwd(), 'supabase/migrations/20261215043100_sie_append_plan_counts_copies_reversed_by_storno.sql')
const ROUNDS = 40

let client: PoolClient
let user: string
let company: string
let period: string

/** The previous body under another name, for this transaction only. */
function previousBody(): string {
  const sql = readFileSync(PREVIOUS, 'utf8')
  const body = sql.slice(sql.indexOf('CREATE OR REPLACE FUNCTION public.sie_append_plan('), sql.lastIndexOf('$$;') + 3)
  return body.replace('FUNCTION public.sie_append_plan(', 'FUNCTION public.sie_append_plan_previous(')
}

/** A repeatable random source (mulberry32). */
function random(seed: number) {
  let a = seed
  const next = () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return { chance: (p: number) => next() < p, pick: <T>(of: readonly T[]): T => of[Math.floor(next() * of.length)] }
}

interface Row {
  id: string
  number: number
  series: string
  date: string
  status: string
  sourceType: string
  batch: string | null
  ordinal: number | null
  sourceSeries: string | null
  sourceNumber: number | null
  reversedBy: string | null
  /** The prepared entry the row was booked from: its lines and its content hash. */
  entry: ReturnType<typeof prepared>
}

function prepared(ordinal: number, series: string | null, number: number | string | null, date: string, amount: number, turned = false) {
  const [debit, credit] = turned ? ['3001', '1930'] : ['1930', '3001']
  return {
    sourceId: `${series ?? ''}${number ?? ''}`, sourceOrdinal: ordinal, sieImportId: '00000000-0000-0000-0000-000000000000',
    series: series ?? 'B', date, description: 'Synthetic voucher', sourceSeries: series, sourceNumber: number, sourceType: 'import',
    lines: amount === 0 ? [] : [
      { account_number: debit, debit_amount: amount, credit_amount: 0, sort_order: 0 },
      { account_number: credit, debit_amount: 0, credit_amount: amount, sort_order: 1 },
    ],
  }
}

async function insertRows(periodId: string, rows: Row[]) {
  await client.query(
    `INSERT INTO public.journal_entries(id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series, entry_date,
       description, source_type, status, import_batch_id, source_ordinal, source_content_hash, source_voucher_series,
       source_voucher_number, reversed_by_id)
     SELECT r.id, $1, $2, $3, r.number, r.series, r.date, 'Synthetic voucher', r."sourceType", r.status, r.batch, r.ordinal,
       CASE WHEN r.batch IS NOT NULL THEN encode(extensions.digest(((r.entry - 'sieImportId' - 'sourceOrdinal' - 'numberGap')
         || jsonb_build_object('series', r.series))::text, 'sha256'), 'hex') END,
       r."sourceSeries", r."sourceNumber", r."reversedBy"
     FROM jsonb_to_recordset($4::jsonb) r(id uuid, number integer, series text, date date, status text, "sourceType" text, batch uuid,
       ordinal integer, "sourceSeries" text, "sourceNumber" integer, "reversedBy" uuid, entry jsonb)`,
    [user, company, periodId, JSON.stringify(rows)],
  )
  await client.query(
    `INSERT INTO public.journal_entry_lines(journal_entry_id, account_number, debit_amount, credit_amount, sort_order)
     SELECT r.id, l.account_number, l.debit_amount, l.credit_amount, l.sort_order
     FROM jsonb_to_recordset($1::jsonb) r(id uuid, entry jsonb)
     CROSS JOIN LATERAL jsonb_to_recordset(r.entry->'lines') l(account_number text, debit_amount numeric, credit_amount numeric, sort_order integer)`,
    [JSON.stringify(rows)],
  )
}

async function insertBatch(periodId: string, program: string | null): Promise<string> {
  const id = randomUUID()
  await client.query(
    `INSERT INTO public.sie_imports(id, user_id, company_id, fiscal_period_id, filename, file_hash, sie_type, status, migration_documentation)
     VALUES($1, $2, $3, $4, 'import.se', $5, 4, 'completed', $6)`,
    [id, user, company, periodId, id, JSON.stringify(program ? { sourceSystem: program } : {})],
  )
  return id
}

async function insertReceipt(batch: string, chunk: number, result: unknown) {
  await client.query(
    `INSERT INTO public.sie_import_chunks(import_id, company_id, user_id, phase, chunk_no, payload_hash, state, result, completed_at)
     VALUES($1, $2, $3, 'undo', $4, 'x', 'completed', $5, now())`,
    [batch, company, user, chunk, JSON.stringify(result)],
  )
}

interface Verdict { sourceOrdinal: number; verdict: string; entryId: string | null; voucher: string | null; alikeSources?: unknown; numberHeld?: { entryId: string } }

async function plan(fn: 'sie_append_plan' | 'sie_append_plan_previous', periodId: string, program: string | null, entries: unknown[]) {
  const { rows } = await client.query<{ plan: Verdict[] }>(
    `SELECT public.${fn}($1, $2, $3, $4) AS plan`, [company, periodId, program, JSON.stringify(entries)])
  return rows[0].plan
}

/** Without what is named beside them since 20261230181938 (sie-append-import.pg.test.ts): the verdicts are the ones to compare. */
const verdictsOf = (rows: Verdict[]) => rows.map(({ alikeSources: _named, numberHeld: _held, ...row }) => row)

beforeEach(async () => {
  ;({ userId: user, companyId: company, fiscalPeriodId: period } = await seedCompany())
  client = await getPool().connect()
  await client.query('BEGIN')
  await client.query('SET LOCAL session_replication_role = replica')
  await client.query(previousBody())
})
afterEach(async () => {
  await client.query('ROLLBACK').catch(() => {})
  client.release()
})

describe('sie_append_plan reads the year once', () => {
  it('gives the verdicts of the previous body on generated years', async () => {
    await client.query('ALTER FUNCTION public.sie_append_plan_previous(uuid, uuid, text, jsonb) SET enable_nestloop = off')
    const seen: Record<string, number> = {}
    const count = (key: string) => { seen[key] = (seen[key] ?? 0) + 1 }

    for (let round = 0; round < ROUNDS; round++) {
      const r = random(1000 + round)
      const year = 2030 + round
      const { rows: [{ id: periodId }] } = await client.query<{ id: string }>(
        `INSERT INTO public.fiscal_periods(user_id, company_id, name, period_start, period_end)
         VALUES($1, $2, $3, $4, $5) RETURNING id`, [user, company, String(year), `${year}-01-01`, `${year}-12-31`])
      const dates = ['03-04', '03-05', '03-06', '04-01'].map((d) => `${year}-${d}`)
      const batches = [await insertBatch(periodId, 'Fortnox'), await insertBatch(periodId, 'Fortnox'),
        await insertBatch(periodId, 'Visma'), await insertBatch(periodId, null), await insertBatch(period, 'Fortnox')]
      const voucher = (ordinal: number) => {
        const number = r.chance(0.12) ? null : r.pick([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
        const series = r.pick([null, 'A', 'A', 'B'])
        // Mostly what the source voucher always holds, so copies agree; now and then changed.
        const usual = (number ?? 0) + (series === 'B' ? 5 : 0)
        return { number, series, entry: prepared(ordinal, series, number, r.chance(0.8) ? dates[usual % 4] : r.pick(dates),
          r.chance(0.8) ? 100 + (usual % 3) * 50 : r.pick([0, 100, 150, 200]), r.chance(0.15)) }
      }

      const rows: Row[] = []
      const receipts: Array<{ batch: string; entries: unknown[] }> = []
      const postedKeys = new Set<string>()
      let next = 1
      for (let i = 0; i < 70; i++) {
        const { number, series, entry } = voucher(i)
        const batch = r.chance(0.85) ? r.pick(batches) : null
        let status = r.pick(['posted', 'posted', 'reversed', 'reversed', 'reversed', 'draft', 'cancelled'])
        const sourceType = batch && r.chance(0.9) ? 'import' : 'manual'
        // One posted import copy of a source voucher per year is the database's own rule.
        const key = `${series}|${number}`
        if (status === 'posted' && sourceType === 'import' && series !== null && number !== null) {
          if (postedKeys.has(key)) status = 'reversed'
          else postedKeys.add(key)
        }
        const row: Row = { id: randomUUID(), number: next++, series: series ?? 'B', date: entry.date, status, sourceType, batch,
          ordinal: batch ? i : null, sourceSeries: batch ? series : null, sourceNumber: batch ? number : null, reversedBy: null, entry }
        rows.push(row)
        if (status !== 'reversed') continue
        if (r.chance(0.85)) {
          const turned = { ...entry, lines: entry.lines.map((l) => ({ ...l, debit_amount: l.credit_amount, credit_amount: l.debit_amount })) }
          const storno: Row = { id: randomUUID(), number: next++, series: 'S', date: r.chance(0.6) ? entry.date : r.pick(dates),
            status: r.chance(0.85) ? 'posted' : 'reversed', sourceType: r.chance(0.9) ? 'storno' : 'correction', batch: null,
            ordinal: null, sourceSeries: null, sourceNumber: null, reversedBy: null, entry: turned }
          row.reversedBy = storno.id
          rows.push(storno)
        }
        // The undo's receipt: of its own batch, or (which counts for nothing) of another.
        if (batch && r.chance(0.35)) receipts.push({ batch: r.chance(0.8) ? batch : r.pick(batches), entries: [{ reverses: row.id, id: row.reversedBy }] })
      }
      await insertRows(periodId, rows)
      for (const [i, receipt] of receipts.entries()) {
        await insertReceipt(receipt.batch, i, { entries: [...receipt.entries, ...(r.chance(0.3) ? [{ id: randomUUID() }] : [])] })
      }
      await insertReceipt(batches[0], 1000, { entries: 'none' })
      await insertReceipt(batches[1], 1000, {})

      const asked = Array.from({ length: 60 }, (_, i) => voucher(i).entry)
      asked.push(prepared(60, 'A', 'A-17', dates[0], 100), prepared(61, 'A', -3, dates[1], 150), prepared(62, null, '', dates[2], 200))

      for (const program of ['Fortnox', 'Visma', null, 'Bokio']) {
        const before = await plan('sie_append_plan_previous', periodId, program, asked)
        const now = await plan('sie_append_plan', periodId, program, asked)
        expect(verdictsOf(now), `year ${year}, program ${program}`).toEqual(before)
        // The index's predicate, for what an append would write: no copy of its own program answers, and it has lines.
        const taken = asked.map((entry, i) => ['present', 'conflict'].includes(before[i].verdict) || !entry.lines.length ? undefined
          : rows.find((row) => row.status === 'posted' && row.sourceType === 'import' && row.batch !== null && row.sourceSeries !== null
            && row.sourceNumber !== null && row.sourceSeries === entry.sourceSeries && row.sourceNumber === entry.sourceNumber)?.id)
        expect(now.map((v) => v.numberHeld?.entryId), `numbers of ${year}, program ${program}`).toEqual(taken)
        for (const id of taken) if (id) count('number taken')
        for (const v of before) {
          count(v.verdict)
          const booked = rows.find((row) => row.id === v.entryId)
          if (booked) count(`${v.verdict} ${booked.sourceType === 'storno' ? 'storno' : booked.status}`)
        }
      }
    }

    // The years really held the cases the two bodies could differ on.
    for (const key of ['new', 'present posted', 'present reversed', 'conflict posted', 'conflict reversed',
      'possible_duplicate posted', 'possible_duplicate reversed', 'possible_duplicate storno', 'number taken']) {
      expect(seen[key] ?? 0, key).toBeGreaterThan(20)
    }
  }, 60_000)

  it('reads each entry of a replaced year a handful of times, also when every join is a nested loop', async () => {
    const vouchers = 300
    const [undone, current] = [await insertBatch(period, 'Fortnox'), await insertBatch(period, 'Fortnox')]
    const rows: Row[] = []
    for (let n = 1; n <= vouchers; n++) {
      const entry = prepared(n, 'A', n, '2026-03-04', 100 + n)
      const base = { date: entry.date, sourceType: 'import', ordinal: n, sourceSeries: 'A', sourceNumber: n, entry }
      const storno = randomUUID()
      rows.push({ ...base, id: randomUUID(), number: 1000 + n, series: 'A', status: 'reversed', batch: undone, reversedBy: storno },
        { ...base, id: storno, number: n, series: 'S', status: 'posted', sourceType: 'storno', batch: null, ordinal: null,
          sourceSeries: null, sourceNumber: null, reversedBy: null },
        { ...base, id: randomUUID(), number: n, series: 'A', status: 'posted', batch: current, reversedBy: null })
    }
    await insertRows(period, rows)

    await client.query('DROP INDEX public.idx_journal_entries_posted_source_number')
    for (const setting of ['enable_hashjoin = off', 'enable_mergejoin = off', 'enable_material = off', 'enable_memoize = off',
      'plan_cache_mode = force_generic_plan', 'auto_explain.log_min_duration = 0', 'auto_explain.log_nested_statements = on',
      'auto_explain.log_analyze = on', 'auto_explain.log_format = json', 'auto_explain.log_level = notice']) {
      await client.query(`SET LOCAL ${setting}`)
    }
    // Times and not rows: one read of the table also meets what other test files left in it.
    type Measured = PlanNode & { 'Actual Loops'?: number }
    const reads = (node: Measured): number => (node['Relation Name'] === 'journal_entries' ? node['Actual Loops'] ?? 0 : 0)
      + (node.Plans ?? []).reduce((sum, child) => sum + reads(child as Measured), 0)
    const timesRead = async (fn: 'sie_append_plan' | 'sie_append_plan_previous') => {
      const notices: string[] = []
      const onNotice = (notice: { message?: string }) => { if (notice.message?.includes('{')) notices.push(notice.message) }
      client.on('notice', onNotice)
      try {
        expect(await plan(fn, period, 'Fortnox', [prepared(1, 'A', 1, '2026-03-04', 101)])).toMatchObject([{ verdict: 'present', voucher: 'A1' }])
      } finally {
        client.off('notice', onNotice)
      }
      return Math.max(...notices.map((n) => reads((JSON.parse(n.slice(n.indexOf('{'))) as { Plan: Measured }).Plan)))
    }

    // The previous body is measured too: the way of measuring sees the fault.
    expect(await timesRead('sie_append_plan_previous')).toBeGreaterThanOrEqual(vouchers)
    expect(await timesRead('sie_append_plan')).toBeLessThan(10)
  }, 60_000)
})
