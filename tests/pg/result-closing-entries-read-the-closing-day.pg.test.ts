/**
 * pg-real tests for 20261223101500_result_closing_entries_read_the_closing_day:
 * result_closing_entry_ids names the entries the body before it named, and for
 * a signed-in user it reads the entries of the year's closing day, not of the
 * whole year.
 *
 *   - The oracle: the previous body, taken from its own migration, beside the
 *     current one on generated years ending 29 February, 28 February and
 *     31 December: closings on the last day, the day before and earlier,
 *     against each equity account, with and without a balance account, result
 *     accounts alone, stornos, reversed, draft and cancelled entries, and
 *     years with a linked closing entry. As the database owner and as the
 *     company's own user.
 *   - The work: a year of a thousand entries with three on its last day. It is
 *     measured as the user, under row level security: the owner, who bypasses
 *     it, could get the index with the previous body too.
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

const PREVIOUS = join(process.cwd(), 'supabase/migrations/20261219153000_result_closing_on_28_february.sql')

type Body = 'result_closing_entry_ids' | 'result_closing_entry_ids_previous'
type Line = [account: string, debit: number, credit: number]

interface Entry {
  id: string
  number: number
  date: string
  status: string
  reverses: string | null
  lines: Line[]
}

let client: PoolClient
let user: string
let company: string

/** The previous body under another name, for this transaction only. */
function previousBody(): string {
  const sql = readFileSync(PREVIOUS, 'utf8')
  const body = sql.slice(sql.indexOf('CREATE OR REPLACE FUNCTION public.result_closing_entry_ids('), sql.lastIndexOf('$$;') + 3)
  return body.replace('FUNCTION public.result_closing_entry_ids(', 'FUNCTION public.result_closing_entry_ids_previous(')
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

/** `days` before an ISO date. */
function before(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() - days)
  return d.toISOString().slice(0, 10)
}

async function insertYear(start: string, end: string, entries: Entry[], closingEntryId: string | null = null): Promise<string> {
  const id = randomUUID()
  await client.query(
    `INSERT INTO public.fiscal_periods(id, user_id, company_id, name, period_start, period_end, closing_entry_id)
     VALUES($1, $2, $3, $4, $5, $6, $7)`, [id, user, company, `${start}..${end}`, start, end, closingEntryId])
  await client.query(
    `INSERT INTO public.journal_entries(id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series, entry_date,
       description, source_type, status, reverses_id)
     SELECT r.id, $1, $2, $3, r.number, 'A', r.date, 'Synthetic voucher',
       CASE WHEN r.reverses IS NULL THEN 'manual' ELSE 'storno' END, r.status, r.reverses
     FROM jsonb_to_recordset($4::jsonb) r(id uuid, number integer, date date, status text, reverses uuid)`,
    [user, company, id, JSON.stringify(entries)],
  )
  await client.query(
    `INSERT INTO public.journal_entry_lines(journal_entry_id, account_number, debit_amount, credit_amount, sort_order)
     SELECT r.id, l.line ->> 0, (l.line ->> 1)::numeric, (l.line ->> 2)::numeric, l.ord
     FROM jsonb_to_recordset($1::jsonb) r(id uuid, lines jsonb)
     CROSS JOIN LATERAL jsonb_array_elements(r.lines) WITH ORDINALITY l(line, ord)`,
    [JSON.stringify(entries)],
  )
  return id
}

/** Runs `fn` in the open transaction as the company's own user, under row level security. */
async function asUser<T>(fn: () => Promise<T>): Promise<T> {
  await client.query(`SELECT set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true)`,
    [JSON.stringify({ sub: user, role: 'authenticated' }), user])
  await client.query('SET LOCAL ROLE authenticated')
  const result = await fn()
  await client.query('RESET ROLE')
  return result
}

async function closings(body: Body, periodId: string): Promise<string[]> {
  const { rows } = await client.query<{ ids: string[] }>(`SELECT public.${body}($1, $2) AS ids`, [company, periodId])
  return rows[0].ids
}

beforeEach(async () => {
  ;({ userId: user, companyId: company } = await seedCompany())
  client = await getPool().connect()
  await client.query('BEGIN')
  await client.query('SET LOCAL session_replication_role = replica')
  await client.query(previousBody())
  await client.query('GRANT EXECUTE ON FUNCTION public.result_closing_entry_ids_previous(uuid, uuid) TO authenticated')
})
afterEach(async () => {
  await client.query('ROLLBACK').catch(() => {})
  // ANALYZE writes the row counts outside the transaction: count what is left.
  await client.query('ANALYZE public.journal_entries, public.journal_entry_lines').catch(() => {})
  client.release()
})

describe('result_closing_entry_ids reads the closing day', () => {
  it('names the entries of the previous body on generated years', async () => {
    // Broken years for a century (24 of them end on 29 February), then calendar years.
    const years = [
      ...Array.from({ length: 100 }, (_, i): [string, string] => [`${2030 + i}-03-01`, before(`${2031 + i}-03-01`, 1)]),
      ...Array.from({ length: 20 }, (_, i): [string, string] => [`${2140 + i}-01-01`, `${2140 + i}-12-31`]),
    ]
    const seen: Record<string, number> = {}
    const count = (key: string) => { seen[key] = (seen[key] ?? 0) + 1 }

    for (const [round, [start, end]] of years.entries()) {
      const r = random(1000 + round)
      const entries: Entry[] = []
      for (let number = 1; number <= 24; number++) {
        const equity = r.pick(['2099', '2099', '2019', '2069'])
        entries.push({
          id: randomUUID(),
          number,
          date: r.pick([end, end, before(end, 1), before(end, 1), before(end, 2), start]),
          status: r.pick(['posted', 'posted', 'posted', 'posted', 'reversed', 'draft', 'cancelled']),
          reverses: number > 1 && r.chance(0.15) ? r.pick(entries).id : null,
          lines: r.pick<Line[]>([
            [['3001', 500, 0], ['5010', 0, 200], [equity, 0, 300]],
            [['5010', 0, 200], [equity, 200, 0]],
            [['8999', 300, 0], [equity, 0, 300]],
            [['3001', 500, 0], [equity, 0, 450], ['1930', 0, 50]],
            [['3740', 0, 1], ['8999', 1, 0]],
            [['2098', 300, 0], [equity, 0, 300]],
            [['1930', 100, 0], ['3001', 0, 100]],
          ]),
        })
      }
      const linked = r.chance(0.4) ? r.pick(entries).id : null
      const periodId = await insertYear(start, end, entries, linked)

      const expected = await closings('result_closing_entry_ids_previous', periodId)
      expect(await closings('result_closing_entry_ids', periodId), `${start}..${end}, owner`).toEqual(expected)
      const [userExpected, userNow] = await asUser(async () => [
        await closings('result_closing_entry_ids_previous', periodId), await closings('result_closing_entry_ids', periodId)])
      expect(userNow, `${start}..${end}, user`).toEqual(expected)
      expect(userExpected).toEqual(expected)

      for (const entry of entries.filter((e) => expected.includes(e.id))) {
        count(entry.id === linked ? 'linked' : entry.date === end ? 'last day' : `day before, year ending ${end.slice(5)}`)
      }
    }

    // The years held the cases the two bodies could differ on, and nothing but
    // a year ending 29 February has a closing on the day before.
    expect(Object.keys(seen).sort()).toEqual(['day before, year ending 02-29', 'last day', 'linked'])
    for (const [key, n] of Object.entries(seen)) expect(n, key).toBeGreaterThan(20)
  }, 60_000)

  it("reads the closing day's entries and not the year's, for the user who asks", async () => {
    const others = 1000
    const sale = (number: number, date: string): Entry =>
      ({ id: randomUUID(), number, date, status: 'posted', reverses: null, lines: [['1930', 100, 0], ['3001', 0, 100]] })
    const closing: Entry = { ...sale(others + 3, '2027-12-31'), lines: [['3001', 100_200, 0], ['2099', 0, 100_200]] }
    const periodId = await insertYear('2027-01-01', '2027-12-31', [
      ...Array.from({ length: others }, (_, i) => sale(i + 1, before('2027-12-30', i % 364))),
      sale(others + 1, '2027-12-31'), sale(others + 2, '2027-12-31'), closing,
    ])
    // The rest of the journal is a hundred companies with ten entries each,
    // whatever other tests left there. With years that small on average, a
    // list of days whose length the planner cannot see (an array unnested)
    // loses the index too.
    await client.query('DELETE FROM public.journal_entries WHERE company_id <> $1', [company])
    await client.query(
      `INSERT INTO public.journal_entries(user_id, company_id, fiscal_period_id, voucher_number, voucher_series, entry_date,
         description, source_type, status)
       SELECT $1, c.company, c.period, n, 'A', date '2027-01-01' + 30 * n, 'Synthetic voucher', 'manual', 'posted'
       FROM (SELECT gen_random_uuid() AS company, gen_random_uuid() AS period FROM generate_series(1, 100)) c
       CROSS JOIN generate_series(1, 10) n`, [user])
    await client.query('ANALYZE public.journal_entries, public.journal_entry_lines')
    // Nested loops only: a test ledger is small enough for the planner to read
    // it all for a hash join, whatever the condition can use.
    for (const setting of ['enable_hashjoin = off', 'enable_mergejoin = off', 'enable_material = off', 'enable_memoize = off',
      'auto_explain.log_min_duration = 0', 'auto_explain.log_nested_statements = on', 'auto_explain.log_analyze = on',
      'auto_explain.log_format = json', 'auto_explain.log_level = notice']) {
      await client.query(`SET LOCAL ${setting}`)
    }

    // Rows read from journal_entries by the statement itself; the policies'
    // own lookups sit in SubPlans and are the same for both bodies.
    type Measured = PlanNode & { 'Actual Rows'?: number; 'Actual Loops'?: number; 'Rows Removed by Filter'?: number }
    const read = (node: Measured): number =>
      ['SubPlan', 'InitPlan'].includes(node['Parent Relationship'] ?? '') ? 0
        : (node['Relation Name'] === 'journal_entries'
          ? ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0)) * (node['Actual Loops'] ?? 0) : 0)
          + (node.Plans ?? []).reduce((sum, child) => sum + read(child as Measured), 0)
    const rowsRead = async (body: Body) => {
      const notices: string[] = []
      const onNotice = (notice: { message?: string }) => { if (notice.message?.includes('{')) notices.push(notice.message) }
      client.on('notice', onNotice)
      try {
        expect(await asUser(() => closings(body, periodId))).toEqual([closing.id])
      } finally {
        client.off('notice', onNotice)
      }
      return Math.max(...notices.map((n) => read((JSON.parse(n.slice(n.indexOf('{'))) as { Plan: Measured }).Plan)))
    }

    // The previous body is measured too: the way of measuring sees the fault.
    expect(await rowsRead('result_closing_entry_ids_previous')).toBeGreaterThan(others)
    expect(await rowsRead('result_closing_entry_ids')).toBeLessThan(20)
  })
})
