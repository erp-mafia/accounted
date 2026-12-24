/**
 * pg-real coverage for 20261224030000_bank_reconciliation_reads_long_lists_together.sql:
 * the bank reconciliation of a company whose bank rows settle very many
 * verifikat through transaction_voucher_links (one payout row covers a
 * hundred of them).
 *
 *   - the two functions it restates, and every read built on them, answer
 *     what their previous bodies answered: over windows, accounts and
 *     callers, with the ledger summaries built, built without sums, and not
 *     built;
 *   - a verifikat its bank rows settle is not read again on its own, so the
 *     number of reads does not follow the number of them;
 *   - a long list of verifikat gives the lines its short slices give;
 *   - nobody reads another company's lines through the new functions.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { PoolClient } from 'pg'
import { beforeAll, describe, expect, it } from 'vitest'
import { getPool, withUserContext } from './setup'
import {
  insertAuthUser,
  insertCashAccount,
  insertCompany,
  insertCompanyMember,
  insertFiscalPeriod,
  insertPostedJournalEntry,
} from './fixtures'

/** Verifikat the payouts settle in full, a hundred to a row: more than a long list (500) by themselves. */
const SETTLED = 900
/** Verifikat no bank row has: a long list by themselves too. */
const OPEN = 600

interface Books {
  userId: string
  companyId: string
  cash: Record<'1930' | '1940' | '1932', string>
}

/**
 * The books every case reads: three years, the first of them closed, on 1930,
 * 1940 and the currency account 1932. Each verifikat is described by its
 * shape and number, and posted the way the fixtures post one (draft, lines,
 * posted), in one statement each.
 */
async function seed(): Promise<Books> {
  const userId = await insertAuthUser()
  const companyId = await insertCompany({ createdBy: userId })
  await insertCompanyMember({ companyId, userId, role: 'owner' })
  for (const year of ['2024', '2025', '2026']) {
    await insertFiscalPeriod({ userId, companyId, name: year, periodStart: `${year}-01-01`, periodEnd: `${year}-12-31` })
  }
  const cash = {
    '1930': await insertCashAccount({ companyId, ledgerAccount: '1930', isPrimary: true }),
    '1940': await insertCashAccount({ companyId, ledgerAccount: '1940' }),
    '1932': await insertCashAccount({ companyId, ledgerAccount: '1932', currency: 'EUR' }),
  }

  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    await client.query(
      `INSERT INTO public.chart_of_accounts
         (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
       SELECT $1, $2, a, 'Konto ' || a, left(a, 1)::int,
              CASE left(a, 1) WHEN '1' THEN 'asset' ELSE 'revenue' END, CASE left(a, 1) WHEN '1' THEN 'debit' ELSE 'credit' END
       FROM unnest(ARRAY['1930', '1940', '1932', '3001']) a
       ON CONFLICT DO NOTHING`,
      [userId, companyId],
    )
    await client.query(
      `CREATE TEMP TABLE plan ON COMMIT DROP AS
       SELECT gen_random_uuid() AS id, s.shape, g AS n, s.account, s.source_type,
              CASE s.shape
                WHEN 'ib' THEN '2025-01-01'::date
                WHEN 'moved' THEN '2024-03-01'::date + g
                ELSE '2024-01-01'::date + (g * 37) % 1000
              END AS d,
              (100.25 + g % 250) * CASE WHEN g % 3 = 0 THEN -1 ELSE 1 END AS amount,
              CASE s.shape WHEN 'two_lines' THEN 40 WHEN 'half_account_id' THEN 40 WHEN 'undone' THEN -300 END AS second,
              NULL::uuid AS reverses, NULL::uuid AS corrects
       FROM (VALUES
         ('settled', ${SETTLED}, '1930', 'manual'),
         ('open', ${OPEN}, '1930', 'manual'),
         ('part', 20, '1930', 'manual'),
         ('split', 20, '1930', 'manual'),
         ('two_lines', 20, '1930', 'manual'),
         ('transfer', 20, '1930', 'manual'),
         ('unassigned', 20, '1930', 'manual'),
         ('clearing', 20, '1930', 'manual'),
         ('pointed', 20, '1930', 'manual'),
         ('no_account_id', 20, '1930', 'manual'),
         ('half_account_id', 5, '1930', 'manual'),
         ('short', 5, '1930', 'manual'),
         ('undone', 5, '1930', 'manual'),
         ('other_leg', 5, '1930', 'manual'),
         ('nets_to_zero', 5, '1930', 'manual'),
         ('draft', 5, '1930', 'manual'),
         ('ib', 4, '1930', 'opening_balance'),
         ('ib_midyear', 5, '1930', 'opening_balance'),
         ('reversed', 20, '1930', 'manual'),
         ('moved', 20, '1930', 'manual'),
         ('savings', 40, '1940', 'manual'),
         ('currency', 40, '1932', 'manual')
       ) AS s(shape, count, account, source_type), generate_series(1, s.count) g`,
    )
    // A reversed verifikat's storno, and for one whose own year took no write
    // the pair in the open year: storno and corrected verifikat on one day,
    // which cancel on the account in every second one.
    await client.query(
      `INSERT INTO plan (id, shape, n, account, source_type, d, amount, reverses, corrects)
       SELECT gen_random_uuid(), 'storno', n, account, 'storno', CASE shape WHEN 'moved' THEN '2026-05-01'::date + n ELSE d + 1 END, -amount, id, NULL
       FROM plan WHERE shape IN ('reversed', 'moved')
       UNION ALL
       SELECT gen_random_uuid(), 'corrected', n, account, 'correction', '2026-05-01'::date + n, amount + CASE WHEN n % 2 = 0 THEN 0 ELSE 5 END, NULL, id
       FROM plan WHERE shape = 'moved'`,
    )
    await client.query(
      `INSERT INTO public.journal_entries
         (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series, entry_date, description, source_type, status, reverses_id, correction_of_id)
       SELECT p.id, $1, $2, fp.id, row_number() OVER (PARTITION BY fp.id ORDER BY p.d, p.id), 'A', p.d, p.shape || ' ' || p.n, p.source_type, 'draft', p.reverses, p.corrects
       FROM plan p JOIN public.fiscal_periods fp ON fp.company_id = $2 AND p.d BETWEEN fp.period_start AND fp.period_end`,
      [userId, companyId],
    )
    // Every line carries its account's id but the ones that say they do not:
    // the column is nullable, and a line without it is still on the account.
    // Some have a second line on 1930 (part of the amount, or against it),
    // one its counter line there, and one a line on the other bank account.
    await client.query(
      `INSERT INTO public.journal_entry_lines
         (journal_entry_id, account_number, account_id, debit_amount, credit_amount, currency, amount_in_currency, sort_order)
       SELECT l.id, l.account, CASE WHEN l.shape <> 'no_account_id' AND (l.shape <> 'half_account_id' OR l.sort_order <> 1) THEN c.id END,
              greatest(l.amount, 0), greatest(-l.amount, 0),
              CASE l.account WHEN '1932' THEN 'EUR' ELSE 'SEK' END, CASE l.account WHEN '1932' THEN round(abs(l.amount) / 10, 2) END, l.sort_order
       FROM (
         SELECT p.id, p.shape, p.account, p.amount - coalesce(p.second, 0) AS amount, 0 AS sort_order FROM plan p
         UNION ALL
         SELECT p.id, p.shape, p.account, p.second, 1 FROM plan p WHERE p.second IS NOT NULL
         UNION ALL
         SELECT p.id, p.shape, '1940', p.amount, 1 FROM plan p WHERE p.shape = 'other_leg'
         UNION ALL
         SELECT p.id, p.shape, CASE p.shape WHEN 'transfer' THEN '1940' WHEN 'nets_to_zero' THEN p.account ELSE '3001' END,
                CASE p.shape WHEN 'other_leg' THEN -2 ELSE -1 END * p.amount, 2
         FROM plan p
       ) l
       LEFT JOIN public.chart_of_accounts c ON c.company_id = $1 AND c.account_number = l.account`,
      [companyId],
    )
    await client.query(
      `UPDATE public.journal_entries SET status = 'posted' WHERE id IN (SELECT p.id FROM plan p WHERE p.shape <> 'draft')`,
    )
    await client.query(
      `UPDATE public.journal_entries o SET status = 'reversed', reversed_by_id = s.id
       FROM plan s JOIN plan p ON p.id = s.reverses AND p.shape = 'reversed'
       WHERE o.id = p.id`,
    )
    // The bank rows: a payout for every hundred settled verifikat; one or two
    // rows for each of the other shapes, linked (role) or pointing (no role),
    // on the account, on another one, or on none; and rows nothing books. A
    // krona short, links that undo each other and a link from the other bank
    // account settle nothing here.
    await client.query(
      `CREATE TEMP TABLE bank ON COMMIT DROP AS
       SELECT gen_random_uuid() AS id, 'settled' AS shape, (p.n - 1) / 100 AS n, max(p.d) AS d, sum(p.amount) AS amount, '1930' AS cash, NULL::uuid AS entry, 'bank_line' AS role
       FROM plan p WHERE p.shape = 'settled' GROUP BY (p.n - 1) / 100
       UNION ALL
       SELECT gen_random_uuid(), p.shape, p.n, p.d, round(p.amount * s.share, 2), s.cash, p.id, s.role
       FROM plan p JOIN (VALUES
         ('part', 0.6, '1930', 'bank_line'),
         ('split', 0.4, '1930', 'bank_line'),
         ('split', 0.6, '1930', 'bank_line'),
         ('two_lines', 1, '1930', 'bank_line'),
         ('short', 0.99, '1930', 'bank_line'),
         ('undone', 1, '1930', 'bank_line'),
         ('undone', -1, '1930', 'bank_line'),
         ('other_leg', 1, '1940', 'bank_line'),
         ('transfer', -1, '1940', 'bank_line'),
         ('unassigned', 1, NULL, 'bank_line'),
         ('clearing', 1, '1930', 'clearing'),
         ('pointed', 1, '1930', NULL),
         ('currency', 0.1, '1932', NULL)
       ) AS s(shape, share, cash, role) USING (shape)
       WHERE p.shape <> 'currency' OR p.n <= 20
       UNION ALL
       SELECT gen_random_uuid(), 'no_verifikat', g, '2024-01-01'::date + (g * 37) % 1000, 10.5 + g, a, NULL, NULL
       FROM generate_series(1, 30) g, unnest(ARRAY['1930', '1940', '1932']) a`,
    )
    await client.query(
      `INSERT INTO public.transactions
         (id, user_id, company_id, date, description, amount, currency, cash_account_id, journal_entry_id, is_ignored, category)
       SELECT b.id, $1, $2, b.d, b.shape || ' ' || b.n, b.amount, coalesce(ca.currency, 'SEK'), ca.id,
              CASE WHEN b.role IS NULL THEN b.entry END, b.shape = 'no_verifikat' AND b.n % 10 = 0, 'uncategorized'
       FROM bank b LEFT JOIN public.cash_accounts ca ON ca.company_id = $2 AND ca.ledger_account = b.cash`,
      [userId, companyId],
    )
    await client.query(
      `INSERT INTO public.transaction_voucher_links (user_id, company_id, transaction_id, journal_entry_id, allocated_amount, role)
       SELECT $1, $2, b.id, p.id, CASE b.shape WHEN 'settled' THEN p.amount ELSE b.amount END, b.role
       FROM bank b
       JOIN plan p ON CASE b.shape WHEN 'settled' THEN p.shape = 'settled' AND (p.n - 1) / 100 = b.n ELSE p.id = b.entry END
       WHERE b.role IS NOT NULL`,
      [userId, companyId],
    )
    await client.query(
      `UPDATE public.fiscal_periods SET is_closed = true, closed_at = now(), locked_at = now() WHERE company_id = $1 AND name = '2024'`,
      [companyId],
    )
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
  // The planner sizes every read by what it knows of the company: nothing,
  // until the tables are analyzed after an import.
  await getPool().query(
    `ANALYZE public.journal_entries, public.journal_entry_lines, public.ledger_account_entries, public.ledger_account_days,
             public.transactions, public.transaction_voucher_links, public.cash_accounts, public.chart_of_accounts`,
  )
  return { userId, companyId, cash }
}

// ---------------------------------------------------------------------------
// The previous bodies
// ---------------------------------------------------------------------------

/** The two bodies the migration restates, in the migrations that held them. */
const PREVIOUS: Record<string, string> = {
  bank_account_candidate_lines: '20261124150000_bank_candidates_skip_moved_correction.sql',
  get_unexplained_bank_legs: '20261023094100_bank_reconciliation_facts.sql',
}

/** The reads built on them: taken as they are now, here on the previous bodies. Called ones first. */
const BUILT_ON_THEM = [
  'bank_account_unlinked_lines',
  'get_unlinked_gl_lines',
  'get_account_gl_lines_for_matching',
  'get_unexplained_bank_legs_json',
  'get_bank_reconciliation_facts',
  'get_bank_reconciliation_items',
]

function previousBody(name: string): string {
  const source = readFileSync(join(__dirname, '../../supabase/migrations', PREVIOUS[name]), 'utf8')
  const start = source.search(new RegExp(`CREATE (?:OR REPLACE )?FUNCTION public\\.${name}\\(`))
  const end = source.indexOf('\n$$;', start)
  if (start < 0 || end < 0) throw new Error(`${name} not found in its previous migration`)
  return source.slice(start, end + 4)
}

/** Installs the previous bodies, and the reads built on them, as pg_temp.previous_* for this session. */
async function installPrevious(client: PoolClient): Promise<void> {
  const names = [...Object.keys(PREVIOUS), ...BUILT_ON_THEM]
  const install = async (name: string, definition: string) => {
    const renamed = names.reduce((sql, n) => sql.replaceAll(`public.${n}(`, `pg_temp.previous_${n}(`), definition)
    // Its own name, and for a read built on the two at least one of theirs.
    expect(renamed.match(/pg_temp\.previous_/g)?.length ?? 0, name).toBeGreaterThanOrEqual(name in PREVIOUS ? 1 : 2)
    await client.query(renamed)
  }
  for (const name of Object.keys(PREVIOUS)) await install(name, previousBody(name))
  for (const name of BUILT_ON_THEM) {
    const { rows } = await client.query<{ definition: string }>(
      `SELECT pg_get_functiondef(p.oid) AS definition FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = $1`,
      [name],
    )
    expect(rows, name).toHaveLength(1)
    await install(name, rows[0].definition)
  }
}

interface Read {
  account: '1930' | '1940' | '1932'
  from: string | null
  to: string | null
}

/**
 * Every read, for one account and window, as one object; `previous` runs
 * them on the previous bodies. The lines functions are asked about every
 * verifikat of the company, its drafts and one of another company included.
 */
async function answers(client: PoolClient, b: Books, ids: string[], read: Read, previous: boolean): Promise<Record<string, unknown>> {
  const fn = (name: string) => (previous ? `pg_temp.previous_${name}` : `public.${name}`)
  const lines = (call: string) => `(SELECT jsonb_agg(to_jsonb(x) ORDER BY x.line_id) FROM ${call} x)`
  const legs = `$1, $2, coalesce($3::date, '2024-01-01'), coalesce($4::date, '2026-12-31')`
  const account = `$1, $2, $5, $6::uuid, true, $3::date, $4::date`
  const { rows } = await client.query<{ answer: Record<string, unknown> }>(
    `SELECT jsonb_build_object(
       'open lines', ${lines(`${fn('bank_account_candidate_lines')}($1, $2, $3::date, $4::date, false, $7::uuid[])`)},
       'all lines', ${lines(`${fn('bank_account_candidate_lines')}($1, $2, $3::date, $4::date, true, $7::uuid[])`)},
       'matching', ${lines(`${fn('get_account_gl_lines_for_matching')}($1, $2, $3::date, $4::date, false)`)},
       'matching with matched', ${lines(`${fn('get_account_gl_lines_for_matching')}($1, $2, $3::date, $4::date, true)`)},
       'unlinked', ${lines(`${fn('get_unlinked_gl_lines')}($1, $2, $3::date, $4::date)`)},
       'legs', (SELECT jsonb_agg(to_jsonb(x)) FROM ${fn('get_unexplained_bank_legs')}(${legs}, '{}') x),
       'legs with searched rows', (SELECT jsonb_agg(to_jsonb(x)) FROM ${fn('get_unexplained_bank_legs')}(${legs},
         ARRAY(SELECT t.id FROM public.transactions t WHERE t.company_id = $1 AND t.journal_entry_id IS NOT NULL)) x),
       'legs on every bank account', (SELECT jsonb_agg(to_jsonb(x)) FROM ${fn('get_unexplained_bank_legs')}(${legs.replace('$2', 'NULL')}, '{}') x),
       'legs as json', ${fn('get_unexplained_bank_legs_json')}(${legs}, '{}'),
       'facts', ${fn('get_bank_reconciliation_facts')}(${account}),
       'items', ${fn('get_bank_reconciliation_items')}(${account}, true, true, 0, 2000, false)
     ) AS answer`,
    [b.companyId, read.account, read.from, read.to, read.account === '1932' ? 'EUR' : 'SEK', b.cash[read.account], ids],
  )
  // The one list without an order of its own: the app reads the years as a set.
  const items = rows[0].answer.items as { fiscal_year_starts: string[] }
  items.fiscal_year_starts.sort()
  return rows[0].answer
}

type Caller = { role: 'authenticated'; userId: string } | { role: 'service_role' }

/** Runs `read` inside the open transaction as PostgREST would for this caller, and goes back to the superuser. */
async function as<T>(client: PoolClient, caller: Caller, read: () => Promise<T>): Promise<T> {
  await client.query('SAVEPOINT caller')
  try {
    const sub = caller.role === 'authenticated' ? caller.userId : ''
    await client.query(
      `SELECT set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true), set_config('request.jwt.claim.role', $3, true)`,
      [JSON.stringify(sub ? { sub, role: caller.role } : { role: caller.role }), sub, caller.role],
    )
    await client.query(`SET LOCAL ROLE ${caller.role}`)
    return await read()
  } finally {
    await client.query('ROLLBACK TO SAVEPOINT caller')
  }
}

async function inTransaction<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    return await run(client)
  } finally {
    await client.query('ROLLBACK').catch(() => {})
    client.release()
  }
}

/** The shapes among these lines, with how many verifikat of each. */
function shapes(lines: Array<{ journal_entry_id: string; entry_description: string }>): Record<string, number> {
  const seen = new Map(lines.map((line) => [line.journal_entry_id, line.entry_description.split(' ')[0]]))
  const counts: Record<string, number> = {}
  for (const shape of seen.values()) counts[shape] = (counts[shape] ?? 0) + 1
  return counts
}

describe('the bank reconciliation of a company with very many linked verifikat', () => {
  let b: Books
  let stranger: { userId: string; companyId: string; entry: string }
  /** Every verifikat of the company, and the stranger's. */
  let ids: string[]

  beforeAll(async () => {
    b = await seed()
    const userId = await insertAuthUser()
    const companyId = await insertCompany({ createdBy: userId })
    await insertCompanyMember({ companyId, userId, role: 'owner' })
    const fiscalPeriodId = await insertFiscalPeriod({ userId, companyId })
    const entry = await insertPostedJournalEntry({ userId, companyId, fiscalPeriodId, entryDate: '2026-03-01' })
    stranger = { userId, companyId, entry }
    const { rows } = await getPool().query<{ id: string }>('SELECT id FROM public.journal_entries WHERE company_id = $1 ORDER BY id', [b.companyId])
    ids = [...rows.map((r) => r.id), entry]
  }, 120_000)

  it('answers every read as before, for every caller', async () => {
    await inTransaction(async (client) => {
      await installPrevious(client)
      const owner: Caller = { role: 'authenticated', userId: b.userId }
      const whole: Read = { account: '1930', from: null, to: null }
      const compare = async (label: string, caller: Caller, read: Read) => {
        const now = await as(client, caller, () => answers(client, b, ids, read, false))
        const before = await as(client, caller, () => answers(client, b, ids, read, true))
        for (const name of Object.keys(before)) {
          expect(now[name], `${label} ${read.account} ${read.from}..${read.to}: ${name}`).toEqual(before[name])
        }
        return now
      }

      // What is still open on 1930, out of everything the books hold.
      const open = await compare('owner', owner, whole)
      expect(shapes(open['matching'] as never)).toEqual({
        open: OPEN, no_account_id: 20, part: 20, transfer: 20, moved: 20, corrected: 10, ib_midyear: 5,
        half_account_id: 5, short: 5, undone: 5, other_leg: 5, nets_to_zero: 5,
      })
      expect(shapes(open['unlinked'] as never)).toEqual(shapes(open['matching'] as never))
      expect((open['matching with matched'] as unknown[]).length).toBeGreaterThan(SETTLED + OPEN)
      expect((open['legs'] as unknown[]).length).toBeGreaterThan(OPEN)

      for (const account of ['1930', '1940', '1932'] as const) {
        await compare('owner', owner, { account, from: '2026-01-01', to: '2026-12-31' })
        await compare('owner, closed year', owner, { account, from: '2024-01-01', to: '2024-12-31' })
        await compare('service role', { role: 'service_role' }, { account, from: '2025-03-15', to: null })
      }
      const nothing = await compare('stranger', { role: 'authenticated', userId: stranger.userId }, whole)
      expect([nothing['open lines'], nothing['all lines'], nothing['matching'], nothing['legs']]).toEqual([null, null, null, null])

      // Sums the fill has not reached yet are NULL: nothing is known to be
      // settled by them. Until the company is listed as filled they are not
      // trusted at all, here the ones that would call every link in full.
      // And a company whose summaries are not built.
      await client.query('UPDATE public.ledger_account_entries SET debit = NULL, credit = NULL WHERE company_id = $1', [b.companyId])
      await compare('no sums', owner, whole)
      await client.query('DELETE FROM public.ledger_entry_sums_companies WHERE company_id = $1', [b.companyId])
      await client.query(
        `UPDATE public.ledger_account_entries a SET debit = l.amount, credit = 0
         FROM (SELECT k.journal_entry_id AS id, sum(k.allocated_amount) AS amount FROM public.transaction_voucher_links k WHERE k.company_id = $1 GROUP BY 1) l
         WHERE a.company_id = $1 AND a.journal_entry_id = l.id`,
        [b.companyId],
      )
      await compare('sums not filled', owner, whole)
      await client.query('DELETE FROM public.ledger_account_days_companies WHERE company_id = $1', [b.companyId])
      await compare('no summaries', owner, whole)
    })
  }, 240_000)

  it('does not read a settled verifikat again on its own', async () => {
    /** How many scans of the journal one call starts: one per lookup by id. */
    const scans = (sql: string) =>
      inTransaction(async (client) => {
        const started = async () => {
          const { rows } = await client.query<{ n: string }>(
            `SELECT sum(coalesce(seq_scan, 0) + coalesce(idx_scan, 0)) AS n FROM pg_stat_xact_user_tables
             WHERE relid IN ('public.journal_entries'::regclass, 'public.journal_entry_lines'::regclass)`,
          )
          return Number(rows[0].n)
        }
        const before = await started()
        const { rows } = await client.query<{ lines: number }>(`SELECT count(*)::int AS lines FROM ${sql} x`, [b.companyId])
        expect(rows[0].lines).toBeGreaterThan(OPEN)
        return (await started()) - before
      })

    // Read one at a time, either starts more than one for each of the 900.
    expect(await scans(`public.get_account_gl_lines_for_matching($1, '1930', NULL, NULL, false)`)).toBeLessThan(SETTLED / 2)
    expect(await scans(`public.get_unexplained_bank_legs($1, '1930', '2024-01-01', '2026-12-31', '{}')`)).toBeLessThan(SETTLED / 2)
  })

  it('reads a long list to the lines its short slices give', async () => {
    const lines = async (list: string[]) => {
      const { rows } = await getPool().query(
        `SELECT x.* FROM public.bank_account_lines_of_entries($1, '1930', $2::uuid[]) x ORDER BY x.line_id`,
        [b.companyId, list],
      )
      return rows as Array<{ line_id: string }>
    }
    // One verifikat asked for twice is answered twice, however it is read:
    // here also one with half of its lines found by the account's id.
    const { rows: half } = await getPool().query<{ id: string }>(
      `SELECT id FROM public.journal_entries WHERE company_id = $1 AND description = 'half_account_id 1'`,
      [b.companyId],
    )
    const asked = [...ids, ids[0], half[0].id]
    const slices: Array<{ line_id: string }> = []
    for (let i = 0; i < asked.length; i += 500) slices.push(...(await lines(asked.slice(i, i + 500))))
    const long = await lines(asked)
    expect(long).toEqual(slices.sort((x, y) => (x.line_id < y.line_id ? -1 : 1)))
    expect(long.length).toBeGreaterThan(SETTLED + OPEN)

    // The long one was read together, but for the verifikat with a line that
    // lacks its account id and the one asked for twice; a short one is not.
    const together = async (list: string[]) => {
      const { rows } = await getPool().query<{ id: string }>(
        `SELECT DISTINCT x.journal_entry_id AS id FROM public.bank_account_lines_read_together($1, '1930', $2::uuid[]) x`,
        [b.companyId, list],
      )
      return rows.map((r) => r.id)
    }
    expect((await together(asked)).length).toBeGreaterThan(SETTLED + OPEN)
    expect(await together(asked)).not.toContain(ids[0])
    expect(await together(asked.slice(0, 500))).toEqual([])
  })

  it('tells nobody about a company that is not theirs', async () => {
    const count = (userId: string, companyId: string, list: string[]) =>
      withUserContext(userId, async (client) => {
        const { rows } = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM public.bank_account_lines_of_entries($1, '1930', $2::uuid[])`,
          [companyId, list],
        )
        return rows[0].n
      })
    expect(await count(b.userId, b.companyId, ids)).toBeGreaterThan(SETTLED + OPEN)
    expect(await count(stranger.userId, b.companyId, ids)).toBe(0)
    expect(await count(stranger.userId, b.companyId, ids.slice(0, 100))).toBe(0)
    // A verifikat of another company is not on this one's account.
    expect(await count(b.userId, b.companyId, [stranger.entry])).toBe(0)
    expect(await count(stranger.userId, stranger.companyId, [stranger.entry])).toBeGreaterThan(0)

    const { rows } = await getPool().query<{ fn: string; roles: string[] | null }>(
      `SELECT p.proname AS fn, (SELECT array_agg(r ORDER BY r) FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) r
                                WHERE has_function_privilege(r, p.oid, 'EXECUTE')) AS roles
       FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
         AND p.proname IN ('bank_account_lines_of_entries', 'bank_account_lines_read_together') ORDER BY 1`,
    )
    expect(rows).toEqual([
      { fn: 'bank_account_lines_of_entries', roles: ['authenticated', 'service_role'] },
      { fn: 'bank_account_lines_read_together', roles: null },
    ])
  })

  it('plans the facts and the items for the company they are about', async () => {
    const { rows } = await getPool().query<{ fn: string; config: string[] }>(
      `SELECT p.proname AS fn, p.proconfig AS config FROM pg_proc p
       WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('get_bank_reconciliation_facts', 'get_bank_reconciliation_items')
       ORDER BY 1`,
    )
    expect(rows.map((r) => r.fn)).toEqual(['get_bank_reconciliation_facts', 'get_bank_reconciliation_items'])
    for (const { fn, config } of rows) expect(config, fn).toContain('plan_cache_mode=force_custom_plan')
  })
})
