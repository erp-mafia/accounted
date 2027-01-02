/**
 * pg-real tests for the one SQL home of what counts as a verifikat's underlag,
 * verifikat_ids_with_underlag (20270102113611), and the three lists that read
 * it: verifikat_without_documents, list_verifikat_missing_underlag and
 * transactions_without_documents.
 *
 *   - Each list answers as its body before did, when the rule was spelled out
 *     in all three: on random books that hold every way a verifikat can have
 *     an underlag or look as if it had, with the ledger's stored sums
 *     complete, half filled, missing and torn.
 *   - What a list handles does not grow with the verifikat times the supplier
 *     invoices, for a company the statistics do not know. The body before is
 *     measured too: the way of measuring sees the fault.
 *   - The everyday count reads the company's own verifikat and no imported
 *     one, and both of its large reads can be answered from an index alone.
 *
 * Everything happens in a transaction that is rolled back.
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import type { PlanNode } from './nested-plans'
import { getPool } from './setup'

const BEFORE = join(process.cwd(), 'supabase/migrations/20261230164918_empty_file_is_no_underlag.sql')
const LISTS = ['verifikat_without_documents', 'list_verifikat_missing_underlag', 'transactions_without_documents'] as const

type Measured = PlanNode & {
  'Relation Name'?: string
  'Index Name'?: string
  'Actual Rows': number
  'Actual Loops': number
  'Rows Removed by Filter'?: number
  'Rows Removed by Join Filter'?: number
}

let client: PoolClient
const [actor, company, neighbour, supplier] = Array.from({ length: 4 }, () => randomUUID())
const years: Record<number, string> = { 2024: randomUUID(), 2025: randomUUID(), 2026: randomUUID() }
const neighbourYear = randomUUID()

async function triggers(on: boolean) {
  await client.query(`SET LOCAL session_replication_role = ${on ? 'origin' : 'replica'}`)
}

/** Run `body` and take back what it did. */
async function scenario<T>(body: () => Promise<T>): Promise<T> {
  await client.query('SAVEPOINT scenario')
  try {
    return await body()
  } finally {
    // Released as well, so that one scenario can run inside another.
    await client.query('ROLLBACK TO SAVEPOINT scenario; RELEASE SAVEPOINT scenario')
  }
}

beforeAll(async () => {
  client = await getPool().connect()
  await client.query('BEGIN')
  const sql = readFileSync(BEFORE, 'utf8')
  for (const list of LISTS) {
    const from = sql.indexOf(`CREATE OR REPLACE FUNCTION public.${list}(`)
    await client.query(sql.slice(from, sql.indexOf('\n$$;', from) + 4).replace(`FUNCTION public.${list}(`, `FUNCTION public.${list}_before(`))
  }
  await triggers(false)
  await client.query(`INSERT INTO auth.users(id, email, instance_id) VALUES($1, $2, '00000000-0000-0000-0000-000000000000')`, [actor, `${actor}@test.invalid`])
  for (const [id, name] of [[company, 'Underlag AB'], [neighbour, 'Granne AB']]) {
    await client.query(`INSERT INTO public.companies(id, name, entity_type, created_by) VALUES($1, $2, 'aktiebolag', $3)`, [id, name, actor])
  }
  for (const [id, owner, year] of [...Object.entries(years).map(([year, id]) => [id, company, year]), [neighbourYear, neighbour, '2026']]) {
    await client.query(`INSERT INTO public.fiscal_periods(id, company_id, user_id, name, period_start, period_end) VALUES($1, $2, $3, $4, $5, $6)`,
      [id, owner, actor, year, `${year}-01-01`, `${year}-12-31`])
  }
  await triggers(true)
})

afterAll(async () => {
  await client?.query('ROLLBACK').catch(() => {})
  // ANALYZE writes the row counts outside the transaction: count what is left.
  await client?.query('ANALYZE public.journal_entries, public.document_attachments, public.supplier_invoices, public.invoices').catch(() => {})
  client?.release()
})

/**
 * 300 verifikat, one in six the neighbour's, and links to them drawn at
 * random: documents (current or not, struck, empty, of unknown size), waivers,
 * supplier invoices with and without a document on a verifikat, their
 * registrations, payments and partial payments, customer invoices of every
 * status and their payments, trips booked and not, and bank transactions. The
 * neighbour's links are drawn the same way, among its own verifikat.
 */
async function randomBooks(seed: number) {
  await triggers(false)
  await client.query('SELECT setseed($1)', [seed])
  await client.query(`
    CREATE TEMP TABLE book ON COMMIT DROP AS
      SELECT gen_random_uuid() AS id, n, CASE WHEN n % 6 = 0 THEN '${neighbour}'::uuid ELSE '${company}'::uuid END AS company,
        CASE WHEN n % 6 = 0 THEN 2026 ELSE 2024 + floor(random() * 3)::int END AS year,
        (ARRAY['posted','posted','posted','posted','posted','posted','posted','reversed','draft','cancelled'])[1 + floor(random() * 10)::int] AS status,
        (ARRAY['manual','bank_transaction','supplier_invoice_registered','supplier_invoice_paid','supplier_invoice_cash_payment','import','import','import',
          'webshop_order','inbox_item','pos_daily_sales','spend_item','storno','opening_balance','invoice_created','salary_payment'])[1 + floor(random() * 16)::int] AS type
      FROM generate_series(1, 300) n;
    INSERT INTO public.journal_entries(id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series, entry_date, description, source_type, status)
      SELECT id, '${actor}', company,
        CASE WHEN company = '${neighbour}' THEN '${neighbourYear}' WHEN year = 2024 THEN '${years[2024]}' WHEN year = 2025 THEN '${years[2025]}' ELSE '${years[2026]}' END::uuid,
        n, (ARRAY['A','A','B'])[1 + floor(random() * 3)::int],
        -- Some books hold a verifikat dated outside its year.
        make_date(CASE WHEN random() < 0.05 THEN 2024 + floor(random() * 3)::int ELSE year END, 1 + floor(random() * 12)::int, 1 + floor(random() * 27)::int),
        'Verifikat ' || n, type, status
      FROM book;
    INSERT INTO public.journal_entry_lines(journal_entry_id, account_number, debit_amount, credit_amount, currency, sort_order)
      SELECT b.id, l.account, CASE WHEN l.debit THEN l.amount ELSE 0 END, CASE WHEN l.debit THEN 0 ELSE l.amount END, 'SEK', l.k
      FROM book b CROSS JOIN LATERAL (
        SELECT k, (ARRAY['1930','1930','2440','2641','2645','2614','2624','2634','2615','2625','2635','4010','5410','3001'])[1 + floor(random() * 14)::int] AS account,
          random() < 0.5 AS debit, round((random() * (ARRAY[10, 300, 5000])[1 + floor(random() * 3)::int])::numeric, 2) AS amount
        FROM generate_series(1, b.n % 6) k) l;

    CREATE TEMP TABLE numbered ON COMMIT DROP AS SELECT id, company, row_number() OVER (PARTITION BY company ORDER BY random()) AS nr, count(*) OVER (PARTITION BY company) AS of FROM book;
    CREATE FUNCTION pg_temp.verifikat(p_company uuid) RETURNS uuid LANGUAGE sql VOLATILE AS
      'SELECT p.id FROM numbered p JOIN (SELECT 1 + floor(random() * (SELECT max(of) FROM numbered WHERE company = $1))::int AS nr OFFSET 0) r ON r.nr = p.nr WHERE p.company = $1';
    CREATE FUNCTION pg_temp.owner(g int) RETURNS uuid LANGUAGE sql AS 'SELECT CASE WHEN $1 % 6 = 0 THEN ''${neighbour}''::uuid ELSE ''${company}''::uuid END';

    INSERT INTO public.document_attachments(user_id, company_id, storage_path, file_name, sha256_hash, journal_entry_id, is_current_version, file_size_bytes, link_struck_at, link_struck_by, link_struck_reason)
      SELECT '${actor}', d.company, 'underlag/' || gen_random_uuid(), 'kvitto.pdf', md5(random()::text), d.verifikat, random() < 0.8, (ARRAY[0, 1000, 2000, NULL])[1 + floor(random() * 4)::int],
        CASE WHEN d.struck THEN now() END, CASE WHEN d.struck THEN '${actor}'::uuid END, CASE WHEN d.struck THEN 'Fel verifikat' END
      FROM (SELECT v.*, v.verifikat IS NOT NULL AND random() < 0.15 AS struck
            FROM (SELECT pg_temp.owner(g) AS company, CASE WHEN random() < 0.85 THEN pg_temp.verifikat(pg_temp.owner(g)) END AS verifikat FROM generate_series(1, 75) g OFFSET 0) v OFFSET 0) d;
    INSERT INTO public.journal_entry_no_doc_required(journal_entry_id, company_id, user_id)
      SELECT DISTINCT ON (verifikat) verifikat, company, '${actor}' FROM (SELECT pg_temp.owner(g) AS company, pg_temp.verifikat(pg_temp.owner(g)) AS verifikat FROM generate_series(1, 25) g) w;

    CREATE TEMP TABLE file ON COMMIT DROP AS SELECT id, company_id AS company, row_number() OVER (PARTITION BY company_id ORDER BY random()) AS nr, count(*) OVER (PARTITION BY company_id) AS of FROM public.document_attachments;
    INSERT INTO public.supplier_invoices(user_id, company_id, supplier_id, arrival_number, invoice_date, due_date, registration_journal_entry_id, payment_journal_entry_id, document_id)
      SELECT '${actor}', s.company, '${supplier}', s.g, '2026-01-01', '2026-02-01',
        CASE WHEN random() < 0.7 THEN pg_temp.verifikat(s.company) END, CASE WHEN random() < 0.5 THEN pg_temp.verifikat(s.company) END, CASE WHEN s.draw < 0.4 THEN f.id END
      FROM (SELECT g, pg_temp.owner(g) AS company, random() AS draw, random() AS which FROM generate_series(1, 50) g OFFSET 0) s
        LEFT JOIN file f ON f.company = s.company AND f.nr = 1 + floor(s.which * f.of)::int;
    INSERT INTO public.supplier_invoice_payments(supplier_invoice_id, payment_date, amount, user_id, company_id, journal_entry_id)
      SELECT id, '2026-02-01', 10, '${actor}', company_id, CASE WHEN random() < 0.8 THEN pg_temp.verifikat(company_id) END FROM public.supplier_invoices WHERE supplier_id = '${supplier}' AND random() < 0.6;
    INSERT INTO public.invoices(user_id, company_id, invoice_date, due_date, invoice_number, status, journal_entry_id)
      SELECT '${actor}', company, '2026-01-01', '2026-02-01', 'F' || g, CASE WHEN status = 'draft' AND verifikat IS NOT NULL THEN 'cancelled' ELSE status END, verifikat
      FROM (SELECT DISTINCT ON (verifikat, CASE WHEN verifikat IS NULL THEN g END) *
            FROM (SELECT g, pg_temp.owner(g) AS company, (ARRAY['draft','cancelled','sent','paid','overdue','credited'])[1 + floor(random() * 6)::int] AS status,
                    CASE WHEN random() < 0.6 THEN pg_temp.verifikat(pg_temp.owner(g)) END AS verifikat FROM generate_series(1, 50) g) i) i;
    INSERT INTO public.invoice_payments(user_id, company_id, invoice_id, payment_date, amount, journal_entry_id)
      SELECT '${actor}', company_id, id, '2026-02-01', 10, CASE WHEN random() < 0.8 THEN pg_temp.verifikat(company_id) END FROM public.invoices WHERE random() < 0.6;
    INSERT INTO public.mileage_trips(company_id, user_id, trip_date, distance_km, from_location, to_location, purpose, status, journal_entry_id)
      SELECT pg_temp.owner(g), '${actor}', '2026-01-05', 10, 'Lund', 'Malmö', 'Kundbesök', CASE WHEN random() < 0.6 THEN 'booked' ELSE 'draft' END,
        CASE WHEN random() < 0.8 THEN pg_temp.verifikat(pg_temp.owner(g)) END FROM generate_series(1, 20) g;
    INSERT INTO public.transactions(user_id, company_id, date, description, amount, currency, journal_entry_id)
      SELECT '${actor}', '${company}', make_date(2024 + floor(random() * 3)::int, 1 + floor(random() * 12)::int, 5), 'Köp ' || g, -g, 'SEK',
        CASE WHEN random() < 0.8 THEN pg_temp.verifikat('${company}') END FROM generate_series(1, 100) g;
  `)
  await triggers(true)
}

/** What the ledger has stored of the verifikat's sums: what a list may read them from. */
const SUMS: Record<string, string[]> = {
  complete: [],
  'half filled': [`UPDATE public.ledger_account_entries SET debit = NULL, credit = NULL WHERE company_id = '${company}' AND random() < 0.4`],
  'not filled': [`UPDATE public.ledger_account_entries SET debit = NULL, credit = NULL WHERE company_id = '${company}'`],
  'torn, and not ready': [
    `DELETE FROM public.ledger_account_entries WHERE company_id = '${company}' AND random() < 0.3`,
    `DELETE FROM public.ledger_account_days_companies WHERE company_id = '${company}'`,
  ],
}

describe('the lists of missing underlag answer as the bodies before did', () => {
  const windows: Array<[string | null, string | null]> = [[null, null], ['2025-01-01', '2025-12-31'], ['2025-06-15', null], [null, '2024-12-31'], ['2026-02-01', '2026-02-28']]
  const calls: Array<{ list: (typeof LISTS)[number]; args: unknown[] }> = []
  for (const imported of [false, true, null]) {
    for (const [since, until] of windows) {
      for (const [min, limit, offset] of [[0, 20, 0], [50, 100, 0], [700, 5, 3]]) {
        calls.push({ list: 'verifikat_without_documents', args: [company, since, min, limit, offset, until, imported] })
      }
      calls.push({ list: 'list_verifikat_missing_underlag', args: [company, null, null, since, until, null, null, null, ['entry_date.desc', 'voucher_series.desc', 'voucher_number.desc'], 1000, 0, imported] })
      calls.push({ list: 'transactions_without_documents', args: [company, since, 100, 0, imported] })
    }
    calls.push({ list: 'list_verifikat_missing_underlag', args: [company, years[2025], 'A', null, null, '%1%', 'A', 7, ['display_amount.desc', 'id.asc'], 5, 2, imported] })
  }

  it.each(Object.keys(SUMS).map((sums, i) => [sums, (i + 1) / 10] as const))('on random books, stored sums %s', async (sums, seed) => {
    await scenario(async () => {
      await randomBooks(seed)
      await client.query('SELECT public.build_ledger_account_days($1)', [company])
      await triggers(false)
      for (const sql of SUMS[sums]) await client.query(sql)
      await triggers(true)
      let listed = 0
      for (const { list, args } of calls) {
        const places = args.map((_, i) => `$${i + 1}`).join(', ')
        const { rows: [{ before, now }] } = await client.query(`SELECT public.${list}_before(${places}) AS before, public.${list}(${places}) AS now`, args)
        expect({ list, args, answer: now }).toEqual({ list, args, answer: before })
        expect(now.ok).toBe(true)
        listed += now.total_count
      }
      // The books are not ones where everything, or nothing, has an underlag.
      expect(listed).toBeGreaterThan(1000)
    })
  })
})

/** The plans of every statement `body` runs, the ones inside functions too, made for the books as they are now. */
async function plansOf(body: () => Promise<unknown>): Promise<Array<{ text: string; plan: Measured }>> {
  await client.query('DISCARD PLANS')
  for (const setting of ['auto_explain.log_min_duration = 0', 'auto_explain.log_nested_statements = on',
    'auto_explain.log_analyze = on', 'auto_explain.log_format = json', 'auto_explain.log_level = notice']) await client.query(`SET LOCAL ${setting}`)
  const plans: Array<{ text: string; plan: Measured }> = []
  const onNotice = ({ message = '' }: { message?: string }) => {
    if (!message.includes('{')) return
    const { Plan, 'Query Text': text } = JSON.parse(message.slice(message.indexOf('{'))) as { Plan: Measured; 'Query Text': string }
    plans.push({ text, plan: Plan })
  }
  client.on('notice', onNotice)
  await body()
  client.off('notice', onNotice)
  await client.query('SET LOCAL auto_explain.log_min_duration = -1')
  return plans
}

const nodes = (node: Measured): Measured[] => [node, ...(node.Plans ?? []).flatMap((child) => nodes(child as Measured))]
/** The rows the plans' steps return, or look at and drop: all of them, or those that read one table. */
const rowsHandled = (plans: Array<{ plan: Measured }>, table?: string) => plans.flatMap(({ plan }) => nodes(plan))
  .filter((node) => !table || node['Relation Name'] === table)
  .reduce((sum, node) => sum + (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0) + (node['Rows Removed by Join Filter'] ?? 0)) * node['Actual Loops'], 0)

describe('what the lists read', () => {
  const IMPORTED = 3000
  const OWN = 20
  const INVOICES = 200

  /** Imported verifikat without underlag, a few own ones, and supplier invoices whose registration has a document: a company the statistics do not know. */
  async function unknownCompany() {
    await triggers(false)
    await client.query(`
      INSERT INTO public.journal_entries(user_id, company_id, fiscal_period_id, voucher_number, voucher_series, entry_date, description, source_type, status)
        SELECT '${actor}', gen_random_uuid(), gen_random_uuid(), n, 'A', '2026-03-01', 'Annat bolag', 'manual', 'posted' FROM generate_series(1, 300) c CROSS JOIN generate_series(1, 3) n;
      ANALYZE public.journal_entries, public.document_attachments, public.supplier_invoices, public.invoices;
      INSERT INTO public.journal_entries(user_id, company_id, fiscal_period_id, voucher_number, voucher_series, entry_date, description, source_type, status)
        SELECT '${actor}', '${company}', '${years[2026]}', n, 'A', '2026-03-01', 'Verifikat', CASE WHEN n <= ${IMPORTED} THEN 'import' ELSE 'manual' END, 'posted' FROM generate_series(1, ${IMPORTED + OWN}) n;
      INSERT INTO public.document_attachments(user_id, company_id, storage_path, file_name, sha256_hash, journal_entry_id, file_size_bytes)
        SELECT '${actor}', '${company}', 'underlag/' || id, 'faktura.pdf', md5(id::text), id, 1000 FROM public.journal_entries WHERE company_id = '${company}' AND voucher_number <= ${INVOICES};
      INSERT INTO public.supplier_invoices(user_id, company_id, supplier_id, arrival_number, invoice_date, due_date, registration_journal_entry_id)
        SELECT '${actor}', '${company}', '${supplier}', voucher_number, '2026-01-01', '2026-02-01', id FROM public.journal_entries WHERE company_id = '${company}' AND voucher_number <= ${INVOICES};
    `)
    await triggers(true)
  }

  it('does not grow with the verifikat times the supplier invoices', async () => {
    await scenario(async () => {
      await unknownCompany()
      const ask = (fn: string) => async () => {
        const { rows: [{ r }] } = await client.query(`SELECT public.${fn}($1, p_include_imported => true) AS r`, [company])
        expect(r.total_count).toBe(IMPORTED + OWN - INVOICES)
      }
      expect(rowsHandled(await plansOf(ask('verifikat_without_documents_before')))).toBeGreaterThan(IMPORTED * INVOICES)
      for (const list of ['verifikat_without_documents', 'list_verifikat_missing_underlag']) {
        expect(rowsHandled(await plansOf(ask(list)))).toBeLessThan(20 * IMPORTED)
      }
    })
  })

  it('reads the own verifikat for the everyday count, and no imported one', async () => {
    await scenario(async () => {
      await unknownCompany()
      const verifikatRead = async (fn: string) => rowsHandled(await plansOf(async () => {
        const { rows: [{ r }] } = await client.query(`SELECT public.${fn}($1, p_limit => 1) AS r`, [company])
        expect(r.total_count).toBe(OWN)
      }), 'journal_entries')
      // And the one verifikat of the page.
      expect(await verifikatRead('verifikat_without_documents')).toBe(OWN + 1)
      // The body before, on the indexes it had.
      await client.query('DROP INDEX public.idx_journal_entries_posted_own')
      expect(await verifikatRead('verifikat_without_documents_before')).toBeGreaterThan(IMPORTED)
    })
  })

  it('reads the amounts of most of a ledger from its stored sums, and of a few from their lines', async () => {
    await scenario(async () => {
      await unknownCompany()
      await triggers(false)
      await client.query(`
        INSERT INTO public.journal_entry_lines(journal_entry_id, account_number, debit_amount, credit_amount, currency, sort_order)
          SELECT e.id, l.account, l.debit, l.credit, 'SEK', 0 FROM public.journal_entries e
            CROSS JOIN (VALUES ('5410', 80, 0), ('2641', 20, 0), ('1930', 0, 100)) l(account, debit, credit) WHERE e.company_id = '${company}'`)
      await triggers(true)
      await client.query('SELECT public.build_ledger_account_days($1)', [company])
      const read = async (count: number) => {
        const plans = await plansOf(async () => {
          const { rows: [{ r }] } = await client.query('SELECT public.verifikat_without_documents($1, p_min_amount => 100, p_include_imported => true) AS r', [company])
          expect(r.total_count).toBe(count)
        })
        return {
          lines: rowsHandled(plans, 'journal_entry_lines'),
          sums: rowsHandled(plans, 'ledger_account_entries'),
          sumsBy: plans.flatMap(({ plan }) => nodes(plan)).filter((n) => n['Relation Name'] === 'ledger_account_entries').map((n) => n['Node Type']),
        }
      }
      const missing = IMPORTED + OWN - INVOICES
      // Page by page: the index has the sums by account, and following it comes back to a page for every account on it.
      expect(await read(missing)).toEqual({ lines: 0, sums: 3 * (IMPORTED + OWN), sumsBy: ['Bitmap Heap Scan'] })
      // A few of a ledger that holds many more verifikat, of types that need no underlag.
      await scenario(async () => {
        await client.query(`INSERT INTO public.voucher_sequences(user_id, company_id, fiscal_period_id, voucher_series, last_number)
          VALUES('${actor}', '${company}', '${years[2026]}', 'A', ${10 * missing})`)
        expect(await read(missing)).toEqual({ lines: 3 * missing, sums: 0, sumsBy: [] })
      })
      // Nearly all waived.
      await client.query(`INSERT INTO public.journal_entry_no_doc_required(journal_entry_id, company_id, user_id)
        SELECT id, company_id, '${actor}' FROM public.journal_entries WHERE company_id = '${company}' AND voucher_number > ${INVOICES + 300}`)
      expect(await read(300)).toEqual({ lines: 3 * 300, sums: 0, sumsBy: [] })
    })
  })

  it('asks for the underlag of no verifikat when none needs one', async () => {
    await scenario(async () => {
      const plans = await plansOf(() => client.query('SELECT public.verifikat_without_documents($1)', [company]))
      expect(plans.some(({ text }) => text.includes('needs_doc'))).toBe(true)
      expect(plans.some(({ text }) => text.includes('issued_invoices'))).toBe(false)
    })
  })

  it('can answer the everyday count from the two indexes alone', async () => {
    await scenario(async () => {
      await unknownCompany()
      // Nothing is vacuumed in a transaction, so the planner has no reason to
      // prefer an index-only scan. Left with no other, it takes one where the
      // index holds every column the read needs.
      for (const scan of ['seqscan', 'bitmapscan', 'indexscan']) await client.query(`SET LOCAL enable_${scan} = off`)
      const plans = await plansOf(() => client.query('SELECT public.verifikat_without_documents($1, p_limit => 1)', [company]))
      const scans = plans.flatMap(({ plan }) => nodes(plan)).filter((node) => node['Node Type'] === 'Index Only Scan').map((node) => node['Index Name'])
      expect(scans).toEqual(expect.arrayContaining(['idx_journal_entries_posted_own', 'idx_document_attachments_company_entry']))
    })
  })

  it('leaves the rule in its one home: no list reads what it is made of', async () => {
    // A branch from before it, restating a list with a change, would bring the copies back.
    const { rows } = await client.query<{ list: string; body: string }>(
      `SELECT proname AS list, prosrc AS body FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = ANY($1)`, [[...LISTS]])
    expect(rows.map((row) => row.list).sort()).toEqual([...LISTS].sort())
    for (const { list, body } of rows) {
      expect(body, list).toContain('NOT IN (SELECT b.id FROM public.verifikat_ids_with_underlag(')
      expect(body, list).not.toMatch(/document_attachments|no_doc_required|supplier_invoices|\binvoices\b|mileage_trips/)
    }
  })

  it('has both indexes valid, and lets no API role call the rule or the sums', async () => {
    const { rows } = await client.query<{ name: string; valid: boolean }>(
      `SELECT c.relname AS name, i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
       WHERE c.relname IN ('idx_journal_entries_posted_own', 'idx_document_attachments_company_entry') ORDER BY 1`)
    expect(rows).toEqual([{ name: 'idx_document_attachments_company_entry', valid: true }, { name: 'idx_journal_entries_posted_own', valid: true }])
    const { rows: roles } = await client.query<{ role: string; may: boolean }>(
      `SELECT role, has_function_privilege(role, fn, 'EXECUTE') AS may FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) AS role
         CROSS JOIN unnest(ARRAY['public.verifikat_ids_with_underlag(uuid)', 'public.verifikat_gross_from_stored_sums(uuid, date, date, text[])']) AS fn`)
    expect(roles).toHaveLength(6)
    expect(roles.filter((r) => r.may)).toEqual([])
  })
})
