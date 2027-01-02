/**
 * pg-real tests for import_sie_chunk, which looks each voucher of a chunk up
 * instead of reading the whole year for every chunk.
 *
 *   - The answer is the one the body before gave, for every way a voucher can
 *     meet a verifikat the company already has: the same place in the import
 *     or the same source number, in the same or another year, company, program
 *     or status, with the same or other content.
 *   - What its reads of the books cost does not grow with the year, whatever
 *     other companies the database holds. Counted is every row a step of their
 *     plans returns, or looks at and drops. The body before is measured too:
 *     the way of measuring sees the fault.
 *
 * Both run on a year whose company the statistics do not know, as a company
 * that has just started its first import is. Everything happens in a
 * transaction that is rolled back.
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import type { PlanNode } from './nested-plans'
import { getPool } from './setup'

const BEFORE = join(process.cwd(), 'supabase/migrations/20261102100600_sie_import_holds_skipped_numbers.sql')
const BOOKED = 3000
const CHUNK = 100

type Measured = PlanNode & {
  'Actual Rows': number
  'Actual Loops': number
  'Rows Removed by Filter'?: number
  'Rows Removed by Join Filter'?: number
}

/** The rows the plan's steps return, or look at and drop. */
function rowsHandled(node: Measured): number {
  const own = (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0) + (node['Rows Removed by Join Filter'] ?? 0)) * node['Actual Loops']
  return (node.Plans ?? []).reduce((sum, child) => sum + rowsHandled(child as Measured), own)
}

type Writer = 'import_sie_chunk' | 'import_sie_chunk_before'

let client: PoolClient
const [actor, company, period, otherPeriod, otherCompany, otherCompanyPeriod, worker] = Array.from({ length: 7 }, () => randomUUID())
const accounts = { '1930': randomUUID(), '3001': randomUUID() }
/** Finished imports that own the verifikat the company has: by the same program, and by another. */
const sameProgram = randomUUID()
const otherProgram = randomUUID()
const otherCompanyImport = randomUUID()

interface Voucher { ordinal: number; series: string | null; number: number | null; amount?: number }

/** One voucher of a chunk, as the application prepares it. */
function entry(v: Voucher, batch: string) {
  const amount = v.amount ?? 100
  return {
    sourceId: `${v.series ?? ''}${v.number ?? ''}#${v.ordinal}`, sourceOrdinal: v.ordinal, sieImportId: batch, series: 'A',
    date: '2026-03-04', description: 'Synthetic voucher', sourceSeries: v.series, sourceNumber: v.number, sourceType: 'import',
    lines: [
      { account_number: '1930', account_id: accounts['1930'], debit_amount: amount, credit_amount: 0, currency: 'SEK', line_description: null, sort_order: 0, dimensions: {} },
      { account_number: '3001', account_id: accounts['3001'], debit_amount: 0, credit_amount: amount, currency: 'SEK', line_description: null, sort_order: 1, dimensions: {} },
    ],
  }
}

interface Booked { series: string | null; number: number | null; batch: string | null; ordinal?: number; content?: ReturnType<typeof entry>; status?: string; type?: string; company?: string; period?: string }

let voucherNumber = 1_000_000
/** A verifikat the books already have, written with triggers off. */
async function book(b: Booked) {
  await client.query(
    `INSERT INTO public.journal_entries(user_id, company_id, fiscal_period_id, voucher_number, voucher_series, entry_date, description,
       source_type, status, import_batch_id, source_ordinal, source_content_hash, source_voucher_series, source_voucher_number)
     VALUES($1, $2, $3, $4, 'A', '2026-02-02', 'Booked before', $5, $6, $7, $8,
       CASE WHEN $7::uuid IS NULL THEN NULL
         ELSE encode(extensions.digest((coalesce($9::jsonb, '{}') - 'sieImportId' - 'sourceOrdinal' - 'numberGap')::text, 'sha256'), 'hex') END, $10, $11)`,
    [actor, b.company ?? company, b.period ?? period, ++voucherNumber, b.type ?? 'import', b.status ?? 'posted', b.batch,
      b.batch ? (b.ordinal ?? 700_000 + voucherNumber) : null, b.content ? JSON.stringify(b.content) : null, b.series, b.number])
}

async function triggers(on: boolean) {
  await client.query(`SET LOCAL session_replication_role = ${on ? 'origin' : 'replica'}`)
}

/** The worker's role: the job functions let nobody else in. */
async function asWorker<T>(body: () => Promise<T>): Promise<T> {
  await client.query('SET LOCAL ROLE service_role')
  const result = await body()
  await client.query('RESET ROLE')
  return result
}

/** What a write answers: the refusal, or how many entries and which, by place. One booked before keeps its id, a new one gets another every time. */
interface Answer { said: string; entries: Array<{ id?: string; sourceOrdinal: number }> }

/** A job of the year with one sealed chunk, ready to be written. */
async function preparedJob(vouchers: Voucher[], append: boolean): Promise<{ id: string; write: (fn: Writer) => Promise<Answer> }> {
  const manifest = {
    input: { filename: 'x.se', options: append ? { onExistingPeriod: 'append' } : {}, mappings: [], fiscalYear: { start: '2026-01-01', end: '2026-12-31' } },
    file_storage_path: 'x.se', ...(append ? { source_program: 'Fortnox' } : {}),
  }
  const hash = randomUUID().replaceAll('-', '').repeat(2)
  const { id, attempt } = await asWorker(async () => {
    const { rows: [job] } = append
      ? await client.query(`SELECT j.id FROM public.start_sie_append_job($1, $2, $3, 'x.se', $4, $5, $6) j`, [company, actor, period, hash, JSON.stringify(manifest), sameProgram])
      : await client.query(`SELECT j.id FROM public.start_sie_import_job($1, $2, $3, 'x.se', $4, $5) j`, [company, actor, period, hash, JSON.stringify(manifest)])
    const { rows: [claimed] } = await client.query('SELECT j.job_attempt FROM public.claim_sie_import_job($1, $2) j', [worker, job.id])
    await client.query(`SELECT public.save_sie_import_chunk($1, $2, $3, $4, 'vouchers', 0, $5)`,
      [company, job.id, worker, claimed.job_attempt, JSON.stringify(vouchers.map((v) => entry(v, job.id)))])
    await client.query('SELECT public.seal_sie_import_preparation($1, $2, $3, $4, $5, 1)', [company, job.id, worker, claimed.job_attempt, JSON.stringify(manifest)])
    return { id: job.id as string, attempt: claimed.job_attempt as number }
  })
  return {
    id,
    write: async (fn) => {
      // What is rolled back to the savepoint is the role as well.
      await client.query('SAVEPOINT write')
      try {
        const { rows } = await client.query<{ id: string }>('SELECT id FROM public.journal_entries WHERE import_batch_id = $1', [id])
        const bookedBefore = new Set(rows.map((row) => row.id))
        const { rows: [{ r }] } = await asWorker(() => client.query<{ r: { inserted_entries: Answer['entries'] } }>(
          `SELECT public.${fn}($1, $2, $3, $4, 'vouchers', 0) AS r`, [company, id, worker, attempt]))
        const entries = r.inserted_entries
          .map((e) => (e.id && bookedBefore.has(e.id) ? e : { ...e, id: undefined }))
          .sort((a, b) => a.sourceOrdinal - b.sourceOrdinal)
        return { said: `${entries.length} written`, entries }
      } catch (error) {
        return { said: (error as Error).message, entries: [] }
      } finally {
        await client.query('ROLLBACK TO SAVEPOINT write')
      }
    },
  }
}

/** Run `body` and take back what it did. */
async function scenario<T>(body: () => Promise<T>): Promise<T> {
  await client.query('SAVEPOINT scenario')
  try {
    return await body()
  } finally {
    await client.query('ROLLBACK TO SAVEPOINT scenario')
  }
}

beforeAll(async () => {
  client = await getPool().connect()
  await client.query('BEGIN')
  await client.query(`SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true), set_config('request.jwt.claim.role', 'service_role', true)`)
  const sql = readFileSync(BEFORE, 'utf8')
  const from = sql.indexOf('CREATE OR REPLACE FUNCTION public.import_sie_chunk(')
  await client.query(sql.slice(from, sql.indexOf('\n$$;', from) + 4).replace('FUNCTION public.import_sie_chunk(', 'FUNCTION public.import_sie_chunk_before('))

  await triggers(false)
  await client.query(`INSERT INTO auth.users(id, email, instance_id) VALUES($1, $2, '00000000-0000-0000-0000-000000000000')`, [actor, `${actor}@test.invalid`])
  for (const [id, name] of [[company, 'Chunk AB'], [otherCompany, 'Other AB']]) {
    await client.query(`INSERT INTO public.companies(id, name, entity_type, created_by) VALUES($1, $2, 'aktiebolag', $3)`, [id, name, actor])
    await client.query(`INSERT INTO public.company_members(company_id, user_id, role) VALUES($1, $2, 'owner')`, [id, actor])
  }
  for (const [id, owner, year] of [[period, company, 2026], [otherPeriod, company, 2025], [otherCompanyPeriod, otherCompany, 2026]]) {
    await client.query(`INSERT INTO public.fiscal_periods(id, company_id, user_id, name, period_start, period_end) VALUES($1, $2, $3, $4, $5, $6)`,
      [id, owner, actor, String(year), `${year}-01-01`, `${year}-12-31`])
  }
  for (const [number, id] of Object.entries(accounts)) {
    await client.query(`INSERT INTO public.chart_of_accounts(id, company_id, user_id, account_number, account_name, account_type, account_class, normal_balance)
      VALUES($1, $2, $3, $4, 'Konto', $5, $6, $7)`, [id, company, actor, number, number === '1930' ? 'asset' : 'revenue', Number(number[0]), number === '1930' ? 'debit' : 'credit'])
  }
  for (const [id, owner, ownerPeriod, program] of [[sameProgram, company, period, 'Fortnox'], [otherProgram, company, period, 'Visma'], [otherCompanyImport, otherCompany, otherCompanyPeriod, 'Fortnox']]) {
    await client.query(`INSERT INTO public.sie_imports(id, user_id, company_id, fiscal_period_id, filename, file_hash, sie_type, status, job_state, job_phase, migration_documentation)
      VALUES($1, $2, $3, $4, 'before.se', $6, 4, 'completed', 'completed', 'finalize', jsonb_build_object('sourceSystem', $5::text))`,
      [id, actor, owner, ownerPeriod, program, id.replaceAll('-', '').repeat(2)])
  }
  await triggers(true)
})

afterAll(async () => {
  await client?.query('ROLLBACK').catch(() => {})
  // ANALYZE writes the row count outside the transaction: count what is left.
  await client?.query('ANALYZE public.journal_entries').catch(() => {})
  client?.release()
})

describe('import_sie_chunk answers as the body before did', () => {
  const chunk: Voucher[] = [{ ordinal: 0, series: 'A', number: 1 }, { ordinal: 1, series: 'A', number: 2 }, { ordinal: 2, series: null, number: null }]
  const conflict = /^SIE conflicting voucher A2#1$/
  const written = /^3 written$/

  const cases: Array<{ name: string; books: (job: string) => Booked[]; first: RegExp; append: RegExp }> = [
    { name: 'nothing is booked', books: () => [], first: written, append: written },
    { name: 'the number belongs to an import of the same program', books: () => [{ series: 'A', number: 2, batch: sameProgram }], first: conflict, append: conflict },
    { name: 'the number belongs to an import of another program', books: () => [{ series: 'A', number: 2, batch: otherProgram }], first: conflict, append: /journal_import_source_owned_idx/ },
    { name: 'the number belongs to a verifikat from before imports had a batch', books: () => [{ series: 'A', number: 2, batch: null }], first: conflict, append: written },
    { name: 'the verifikat with the number is reversed', books: () => [{ series: 'A', number: 2, batch: sameProgram, status: 'reversed' }], first: written, append: written },
    { name: 'the verifikat with the number was not imported', books: () => [{ series: 'A', number: 2, batch: null, type: 'manual' }], first: written, append: written },
    { name: 'the number is taken in another year', books: () => [{ series: 'A', number: 2, batch: sameProgram, period: otherPeriod }], first: written, append: written },
    { name: 'the number is taken in another company', books: () => [{ series: 'A', number: 2, batch: otherCompanyImport, company: otherCompany, period: otherCompanyPeriod }], first: written, append: written },
    { name: 'another series has the number', books: () => [{ series: 'B', number: 2, batch: sameProgram }], first: written, append: written },
    { name: 'the place in the import is booked with the same content',
      books: (job) => [{ series: 'A', number: 2, batch: job, ordinal: 1, content: entry(chunk[1], job) }], first: written, append: written },
    { name: 'the place in the import is booked with other content',
      books: (job) => [{ series: 'A', number: 2, batch: job, ordinal: 1, content: entry({ ...chunk[1], amount: 101 }, job) }], first: conflict, append: conflict },
    { name: 'the place in the import is booked under another number', books: (job) => [{ series: 'A', number: 77, batch: job, ordinal: 1 }], first: conflict, append: conflict },
    { name: 'another place in the import has the number', books: (job) => [{ series: 'A', number: 2, batch: job, ordinal: 55 }], first: conflict, append: conflict },
  ]

  for (const kind of ['first', 'append'] as const) {
    it.each(cases)(`${kind === 'first' ? 'an import' : 'an append'}: $name`, async (c) => {
      await scenario(async () => {
        const job = await preparedJob(chunk, kind === 'append')
        await triggers(false)
        for (const b of c.books(job.id)) await book(b)
        await triggers(true)
        const [before, now] = [await job.write('import_sie_chunk_before'), await job.write('import_sie_chunk')]
        expect(before.said).toMatch(c[kind])
        expect(now).toEqual(before)
      })
    })
  }
})

describe('import_sie_chunk', () => {
  // What else the database holds decides what the planner expects of a company
  // it does not know: with few companies, one verifikat in all of its books.
  it.each([
    ['many small companies', 300, 3, 'manual'],
    ['few companies with imported books', 30, 100, 'import'],
    ['one other company', 1, 100, 'import'],
  ])('reads the books for a chunk at a cost that does not grow with the year, in a database with %s', async (_name, companies, each, type) => {
    await scenario(async () => {
      await triggers(false)
      await client.query('DELETE FROM public.journal_entries')
      await client.query(
        `INSERT INTO public.journal_entries(user_id, company_id, fiscal_period_id, voucher_number, voucher_series, entry_date, description, source_type, status,
           import_batch_id, source_ordinal, source_content_hash, source_voucher_series, source_voucher_number)
         SELECT $1, c.company, c.period, n, 'A', '2026-03-01', 'Synthetic voucher', $4, 'posted',
           CASE WHEN $4 = 'import' THEN c.batch END, CASE WHEN $4 = 'import' THEN n - 1 END, CASE WHEN $4 = 'import' THEN repeat('0', 64) END,
           CASE WHEN $4 = 'import' THEN 'A' END, CASE WHEN $4 = 'import' THEN n END
         FROM (SELECT gen_random_uuid() AS company, gen_random_uuid() AS period, gen_random_uuid() AS batch FROM generate_series(1, $2::integer)) c
           CROSS JOIN generate_series(1, $3::integer) n`, [actor, companies, each, type])
      await client.query('ANALYZE public.journal_entries')
      await triggers(true)
      const job = await preparedJob(Array.from({ length: CHUNK }, (_, i) => ({ ordinal: BOOKED + i, series: 'A', number: BOOKED + 1 + i })), false)
      await triggers(false)
      await client.query(
        `INSERT INTO public.journal_entries(user_id, company_id, fiscal_period_id, voucher_number, voucher_series, entry_date, description, source_type, status,
           import_batch_id, source_ordinal, source_content_hash, source_voucher_series, source_voucher_number)
         SELECT $1, $2, $3, 500000 + n, 'A', '2026-03-01', 'Synthetic voucher', 'import', 'posted', $4, n - 1, repeat('0', 64), 'A', n FROM generate_series(1, ${BOOKED}) n`,
        [actor, company, period, job.id])
      await triggers(true)

      for (const setting of ['auto_explain.log_min_duration = 0', 'auto_explain.log_nested_statements = on',
        'auto_explain.log_analyze = on', 'auto_explain.log_format = json', 'auto_explain.log_level = notice']) await client.query(`SET LOCAL ${setting}`)
      /** Rows handled by the function's own reads of the books: the conflict check, the vouchers not written, those written. */
      const measure = async (fn: Writer) => {
        const costs: number[] = []
        const onNotice = ({ message = '' }: { message?: string }) => {
          if (!message.includes('{') || !message.includes('v_chunk.payload')) return
          const { Plan, 'Query Text': text } = JSON.parse(message.slice(message.indexOf('{'))) as { Plan: Measured; 'Query Text': string }
          if (text.includes('jsonb_array_elements(v_chunk.payload)') && text.includes('public.journal_entries')) costs.push(rowsHandled(Plan))
        }
        client.on('notice', onNotice)
        expect((await job.write(fn)).said).toBe(`${CHUNK} written`)
        client.off('notice', onNotice)
        expect(costs).toHaveLength(3)
        return costs
      }
      expect(Math.max(...await measure('import_sie_chunk_before'))).toBeGreaterThan(BOOKED * CHUNK)
      for (const cost of await measure('import_sie_chunk')) expect(cost).toBeLessThan(BOOKED)
    })
  })
})
