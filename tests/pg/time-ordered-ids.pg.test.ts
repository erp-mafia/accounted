/**
 * pg-real tests for time-ordered ids (20270102133548): uuid_generate_v7() makes
 * version 7 ids in the order they are asked for, and the three tables every
 * verifikat writes take their ids from it. Rows written together then lie side
 * by side in every index on such an id, instead of one page each.
 *
 * Everything that writes happens in a transaction that is rolled back.
 */
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { getClient, getPool } from './setup'

const TABLES = ['audit_log', 'journal_entries', 'journal_entry_lines']

describe('uuid_generate_v7', () => {
  it('makes version 7 ids that start with the time, each after the one before', async () => {
    const before = Date.now()
    const { rows } = await getPool().query<{ id: string; now_ms: string }>(
      `SELECT public.uuid_generate_v7() AS id, extract(epoch FROM clock_timestamp()) * 1000 AS now_ms FROM generate_series(1, 5000)`)
    const ids = rows.map((r) => r.id)
    for (const { id, now_ms } of rows) {
      // RFC 9562: 48 bits of Unix milliseconds, version 7, variant 10.
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
      expect(Math.abs(Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16) - Number(now_ms))).toBeLessThan(5)
    }
    expect([...ids].sort()).toEqual(ids)
    // The database's clock, not a fixed start: within a day of this machine's.
    expect(Math.abs(Number(rows[0]!.now_ms) - before)).toBeLessThan(86_400_000)
    // The end is random: no two share it, and all four variants come up.
    expect(new Set(ids.map((id) => id.slice(19))).size).toBe(ids.length)
    expect(new Set(ids.map((id) => id[19]))).toEqual(new Set(['8', '9', 'a', 'b']))
  })
})

describe('the tables every verifikat writes', () => {
  let client: PoolClient
  const [actor, company, period] = [randomUUID(), randomUUID(), randomUUID()]
  const COUNT = 200

  beforeAll(async () => {
    client = await getClient()
    await client.query('BEGIN')
    await client.query('INSERT INTO auth.users(id, email) VALUES($1, $2)', [actor, `ids-${actor}@test.invalid`])
    await client.query(`INSERT INTO public.companies(id, name, entity_type, created_by) VALUES($1, 'Ordnade id AB', 'aktiebolag', $2)`, [company, actor])
    await client.query(`INSERT INTO public.company_members(company_id, user_id, role) VALUES($1, $2, 'owner')`, [company, actor])
    await client.query(
      `INSERT INTO public.fiscal_periods(id, company_id, user_id, name, period_start, period_end) VALUES($1, $2, $3, '2026', '2026-01-01', '2026-12-31')`,
      [period, company, actor])
  })
  afterAll(async () => {
    await client.query('ROLLBACK')
    client.release()
  })

  it('take their ids from it', async () => {
    const { rows } = await getPool().query<{ table: string; id_default: string }>(
      `SELECT c.relname AS table, pg_get_expr(d.adbin, d.adrelid) AS id_default
         FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'id'
         JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
        WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY ($1) ORDER BY 1`, [TABLES])
    expect(rows.map((r) => [r.table, r.id_default.replace(/^public\./, '')])).toEqual(TABLES.map((t) => [t, 'uuid_generate_v7()']))
  })

  it('may be written by the API roles, which make the ids', async () => {
    const { rows } = await getPool().query<{ role: string; may: boolean }>(
      `SELECT role, has_function_privilege(role, 'public.uuid_generate_v7()', 'EXECUTE') AS may FROM unnest(ARRAY['authenticated', 'service_role']) AS role`)
    expect(rows.every((r) => r.may)).toBe(true)
  })

  it('give verifikat, lines and audit rows ids in the order they are written', async () => {
    await client.query(
      `INSERT INTO public.journal_entries(user_id, company_id, fiscal_period_id, voucher_series, voucher_number, entry_date, description, source_type, status)
         SELECT $1, $2, $3, 'A', 0, '2026-03-01', 'Verifikat ' || n, 'manual', 'draft' FROM generate_series(1, $4::int) n`,
      [actor, company, period, COUNT])
    await client.query(
      `INSERT INTO public.journal_entry_lines(journal_entry_id, account_number, debit_amount, credit_amount, sort_order)
         SELECT e.id, l.account, l.debit, l.credit, l.n FROM public.journal_entries e
         CROSS JOIN (VALUES (1, '5410', 100, 0), (2, '1930', 0, 100)) l(n, account, debit, credit)
         WHERE e.company_id = $1 ORDER BY e.id, l.n`, [company])
    const { rows: [order] } = await client.query(
      `WITH entries AS (
         SELECT row_number() OVER (ORDER BY e.id) AS by_id, split_part(e.description, ' ', 2)::int AS written FROM public.journal_entries e WHERE e.company_id = $1
       ), lines AS (
         SELECT row_number() OVER (ORDER BY l.id) AS by_id, row_number() OVER (ORDER BY l.journal_entry_id, l.sort_order) AS written
         FROM public.journal_entry_lines l JOIN public.journal_entries e ON e.id = l.journal_entry_id WHERE e.company_id = $1
       ), audit AS (
         SELECT row_number() OVER (ORDER BY a.id) AS by_id, row_number() OVER (ORDER BY a.record_id) AS written
         FROM public.audit_log a WHERE a.company_id = $1 AND a.table_name = 'journal_entries'
       )
       SELECT (SELECT array[count(*), count(*) FILTER (WHERE by_id <> written)]::int[] FROM entries) AS entries,
              (SELECT array[count(*), count(*) FILTER (WHERE by_id <> written)]::int[] FROM lines) AS lines,
              (SELECT array[count(*), count(*) FILTER (WHERE by_id <> written)]::int[] FROM audit) AS audit`, [company])
    // [rows, rows out of place]
    expect(order).toEqual({ entries: [COUNT, 0], lines: [2 * COUNT, 0], audit: [COUNT, 0] })
  })
})
