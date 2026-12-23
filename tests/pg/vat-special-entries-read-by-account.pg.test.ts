/**
 * pg-real tests for 20261223102500_vat_special_entries_read_by_account:
 * vat_declaration_special_entries names the verifikat the body before it
 * named, and finds their days in the rows of their own accounts.
 *
 *   - The oracle: the previous body, taken from its own migration, beside the
 *     current one on a generated ledger of three years: reverse-charge
 *     purchases, momsredovisningar of all three shapes, reverse-charge VAT on
 *     its own, movements between any two or three of the accounts; about half
 *     with a storno, dated before or after its original and often in another
 *     year, whose original is reversed or still posted; some marked as no
 *     momsredovisning; the first year closed. Every month, quarter and year,
 *     as the database owner and as the company's own user.
 *   - The work: pages read from ledger_account_days, as the user, in a company
 *     whose other accounts move every day of three years.
 *
 * The rows are written with triggers off, in a transaction that is rolled back.
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { VAT_ACCOUNTS, VAT_SETTLEMENT_NET_ACCOUNTS } from '@/lib/reports/vat-declaration'
import { seedCompany } from './fixtures'
import type { PlanNode } from './nested-plans'
import { getPool } from './setup'

const PREVIOUS = join(process.cwd(), 'supabase/migrations/20261130120000_vat_moms_clearing_shape.sql')
const YEARS = [2024, 2025, 2026]

type Body = 'vat_declaration_special_entries' | 'vat_declaration_special_entries_previous'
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
/** The company's period per year. */
let periods: Record<string, string>

/** The previous body under another name, for this transaction only. */
function previousBody(): string {
  const sql = readFileSync(PREVIOUS, 'utf8')
  const body = sql.slice(sql.indexOf('CREATE OR REPLACE FUNCTION public.vat_declaration_special_entries('), sql.lastIndexOf('$$;') + 3)
  return body.replace('FUNCTION public.vat_declaration_special_entries(', 'FUNCTION public.vat_declaration_special_entries_previous(')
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
  const below = (n: number) => Math.floor(next() * n)
  return { below, chance: (p: number) => next() < p, pick: <T>(of: readonly T[]): T => of[below(of.length)] }
}

const day = (year: number, month: number, date: number) => new Date(Date.UTC(year, month, date)).toISOString().slice(0, 10)

/** Runs `fn` in the open transaction as the company's own user, under row level security. */
async function asUser<T>(fn: () => Promise<T>): Promise<T> {
  await client.query(`SELECT set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true)`,
    [JSON.stringify({ sub: user, role: 'authenticated' }), user])
  await client.query('SET LOCAL ROLE authenticated')
  const result = await fn()
  await client.query('RESET ROLE')
  return result
}

/** The special entries of a period as sorted "id reason" strings, with the account lists the app passes. */
async function special(body: Body, start: string, end: string): Promise<string[]> {
  const { rows } = await client.query<{ entry: string }>(
    `SELECT s.journal_entry_id || ' ' || s.reason AS entry FROM public.${body}($1, $2, $3, $4, $5, $4, $5) s ORDER BY 1`,
    [company, start, end, VAT_ACCOUNTS, VAT_SETTLEMENT_NET_ACCOUNTS])
  return rows.map((r) => r.entry)
}

beforeEach(async () => {
  const seeded = await seedCompany()
  user = seeded.userId
  company = seeded.companyId
  client = await getPool().connect()
  await client.query('BEGIN')
  await client.query('SET LOCAL session_replication_role = replica')
  await client.query(previousBody())
  await client.query(`GRANT EXECUTE ON FUNCTION public.vat_declaration_special_entries_previous(uuid, date, date, text[], text[], text[], text[])
    TO authenticated`)
  periods = { 2024: randomUUID(), 2025: randomUUID(), 2026: seeded.fiscalPeriodId }
  await client.query(
    `INSERT INTO public.fiscal_periods(id, user_id, company_id, name, period_start, period_end, is_closed)
     SELECT p.id, $1, $2, p.year, (p.year || '-01-01')::date, (p.year || '-12-31')::date, p.year = '2024'
     FROM unnest($3::uuid[], $4::text[]) p(id, year)`,
    [user, company, [periods[2024], periods[2025]], ['2024', '2025']])
})
afterEach(async () => {
  await client.query('ROLLBACK').catch(() => {})
  // ANALYZE writes the row count outside the transaction: count what is left.
  await client.query('ANALYZE public.ledger_account_days').catch(() => {})
  client.release()
})

describe('vat_declaration_special_entries reads its accounts, not the ledger', () => {
  it('names the verifikat of the previous body in every period of a generated ledger', async () => {
    const r = random(20261223)
    const anyDay = () => day(2024, 0, 1 + r.below(1096))
    const accounts = ['2611', '2614', '2615', '2624', '2634', '2641', '2645', '2647', '2650', '1650', '1630', '3740', '3001', '4535', '1930']
    const entries: Entry[] = []
    const marked: string[] = []
    let number = 0
    for (let i = 0; i < 500; i++) {
      const amount = 100 + r.below(900)
      const [a, b, c] = [r.pick(accounts), r.pick(accounts), r.pick(accounts)]
      const lines = r.pick<Line[]>([
        [['4535', amount * 4, 0], ['1930', 0, amount * 4], ['2645', amount, 0], ['2614', 0, amount]],
        [['2614', amount, 0], ['2645', 0, amount]],
        [['2614', amount, 0], ['2611', 50, 0], ['2641', 0, amount + 49], ['3740', 0, 1]],
        [['2611', amount, 0], ['2641', 0, 40], ['2650', 0, amount - 40]],
        [['2611', amount, 0], ['2641', 0, 30], ['1630', 0, amount - 30]],
        [['2645', amount, 0], ['2614', 0, amount]],
        [[a, amount, 0], [b, 0, amount]],
        [[a, amount, 0], [b, 0, 60], [c, 0, amount - 60]],
      ])
      const entry: Entry = { id: randomUUID(), number: ++number, date: anyDay(), status: 'posted', reverses: null, lines }
      entries.push(entry)
      if (r.chance(0.08)) marked.push(entry.id)
      if (!r.chance(0.5)) continue
      entries.push({ id: randomUUID(), number: ++number, date: r.chance(0.3) ? entry.date : anyDay(), status: 'posted', reverses: entry.id,
        lines: lines.map(([account, debit, credit]): Line => [account, credit, debit]) })
      if (r.chance(0.7)) entry.status = 'reversed'
    }
    await client.query(
      `INSERT INTO public.journal_entries(id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series, entry_date,
         description, source_type, status, reverses_id)
       SELECT r.id, $1, $2, ($3::jsonb ->> left(r.date::text, 4))::uuid, r.number, 'A', r.date, 'Synthetic voucher',
         CASE WHEN r.reverses IS NULL THEN 'manual' ELSE 'storno' END, r.status, r.reverses
       FROM jsonb_to_recordset($4::jsonb) r(id uuid, number integer, date date, status text, reverses uuid)`,
      [user, company, JSON.stringify(periods), JSON.stringify(entries)])
    await client.query(
      `INSERT INTO public.journal_entry_lines(journal_entry_id, account_number, debit_amount, credit_amount, sort_order)
       SELECT r.id, l.line ->> 0, (l.line ->> 1)::numeric, (l.line ->> 2)::numeric, l.ord
       FROM jsonb_to_recordset($1::jsonb) r(id uuid, lines jsonb)
       CROSS JOIN LATERAL jsonb_array_elements(r.lines) WITH ORDINALITY l(line, ord)`,
      [JSON.stringify(entries)])
    await client.query(
      `INSERT INTO public.vat_momsredovisning_marks(company_id, journal_entry_id, action, actor)
       SELECT $1, m.id, 'not_momsredovisning', $2 FROM unnest($3::uuid[]) m(id)`, [company, user, marked])
    await client.query('SELECT public.build_ledger_account_days($1)', [company])

    const byId = new Map(entries.map((e) => [e.id, e]))
    // What the user is given, by kind of verifikat.
    const seen = { shaped: 0, storno: 0, 'storno of another year': 0, 'storno before its original': 0 }
    const windows = YEARS.flatMap((year) => [
      ...Array.from({ length: 12 }, (_, m) => [day(year, m, 1), day(year, m + 1, 0)]),
      ...[0, 3, 6, 9].map((m) => [day(year, m, 1), day(year, m + 3, 0)]),
      [day(year, 0, 1), day(year, 11, 31)],
    ])
    for (const [start, end] of [...windows, ['2025-07-15', '2026-02-14']]) {
      const both = async () => [
        await special('vat_declaration_special_entries_previous', start, end), await special('vat_declaration_special_entries', start, end)]
      const [ownerExpected, ownerNow] = await both()
      expect(ownerNow, `${start}..${end}, owner`).toEqual(ownerExpected)
      // Compared per role: the owner is also given other companies' cut-off reversals, which the callers pass by.
      const [expected, now] = await asUser(both)
      expect(now, `${start}..${end}, user`).toEqual(expected)

      for (const row of expected) {
        const entry = byId.get(row.split(' ')[0])
        const original = entry?.reverses ? byId.get(entry.reverses) : undefined
        seen.shaped += 1
        if (!entry || !original) continue
        seen.storno += 1
        if (original.date.slice(0, 4) !== entry.date.slice(0, 4)) seen['storno of another year'] += 1
        if (entry.date < original.date) seen['storno before its original'] += 1
      }
    }
    // The ledger held the cases: stornos, in another year than their original and before it too.
    for (const [key, n] of Object.entries(seen)) expect(n, key).toBeGreaterThan(50)
  }, 60_000)

  it('reads a few pages of the day sums, however many accounts move beside its own', async () => {
    // Twenty other accounts on every day of three years; each year closed by a zero-net momsredovisning.
    await client.query(
      `INSERT INTO public.ledger_account_days(company_id, fiscal_period_id, account_number, entry_date, debit, credit, net_debit, net_credit, line_count)
       SELECT $1::uuid, p.id, a.account, d::date, 100, 0, 100, 0, 1
       FROM public.fiscal_periods p
       CROSS JOIN LATERAL generate_series(p.period_start::timestamp, p.period_end::timestamp, interval '1 day') d
       CROSS JOIN (SELECT (5010 + n)::text AS account FROM generate_series(1, 20) n) a
       WHERE p.company_id = $1
       UNION ALL
       SELECT $1::uuid, p.id, a.account, p.period_end, a.debit, a.credit, a.debit, a.credit, 1
       FROM public.fiscal_periods p
       CROSS JOIN (VALUES ('2614', 100, 0), ('2645', 0, 100)) a(account, debit, credit)
       WHERE p.company_id = $1`, [company])
    // Alone in the table: the statistics the plans are made from are this
    // ledger's, whatever other tests left in the database.
    await client.query('DELETE FROM public.ledger_account_days WHERE company_id <> $1', [company])
    await client.query('ANALYZE public.ledger_account_days')
    for (const setting of ['enable_seqscan = off', 'auto_explain.log_min_duration = 0', 'auto_explain.log_nested_statements = on',
      'auto_explain.log_analyze = on', 'auto_explain.log_buffers = on', 'auto_explain.log_format = json', 'auto_explain.log_level = notice']) {
      await client.query(`SET LOCAL ${setting}`)
    }

    // Pages, not rows: the previous body looks for its accounts inside the
    // index, so it returns few rows after reading all of the company's part.
    type Measured = PlanNode & { 'Shared Hit Blocks'?: number; 'Shared Read Blocks'?: number }
    const pages = (node: Measured): number =>
      node['Relation Name'] === 'ledger_account_days' ? (node['Shared Hit Blocks'] ?? 0) + (node['Shared Read Blocks'] ?? 0)
        : (node.Plans ?? []).reduce((sum, child) => sum + pages(child as Measured), 0)
    const pagesRead = async (body: Body) => {
      const notices: string[] = []
      const onNotice = (notice: { message?: string }) => { if (notice.message?.includes('{')) notices.push(notice.message) }
      client.on('notice', onNotice)
      try {
        await asUser(() => special(body, '2026-12-01', '2026-12-31'))
      } finally {
        client.off('notice', onNotice)
      }
      return notices.reduce((sum, n) => sum + pages((JSON.parse(n.slice(n.indexOf('{'))) as { Plan: Measured }).Plan), 0)
    }

    const now = await pagesRead('vat_declaration_special_entries')
    expect(now).toBeGreaterThan(0)
    // The previous body is measured too: the way of measuring sees the fault.
    expect(await pagesRead('vat_declaration_special_entries_previous')).toBeGreaterThan(3 * now)
  })
})
