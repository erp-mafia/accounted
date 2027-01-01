/**
 * pg-real tests for 20261215043100_sie_append_plan_counts_copies_reversed_by_storno:
 * an imported voucher the company has reversed itself still counts as booked
 * for an append of the same program, so the append never books it again.
 *   - by source number: the same content is present, other content a conflict;
 *     a posted copy still decides on its own, and once the voucher is booked
 *     again the storno answers for the old copy only;
 *   - by date and lines: the source system's own reversal, dated as the
 *     company's storno or as the voucher it reversed, is a possible duplicate
 *     of that storno, and a voucher without a number like the reversed copy a
 *     possible duplicate of it;
 *   - a copy reversed by the undo of its own batch counts for nothing, nor does
 *     that undo's storno, also while the undo is paused: an undone append can
 *     be made again. A copy the company reversed before the undo still counts;
 *   - another program's file reads none of it, and may take a number once the
 *     verifikat that had it is reversed or undone (20270101113655).
 *
 * Everything runs in one transaction that is rolled back.
 */
import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { getPool } from '@/tests/pg/setup'

let client: PoolClient
let company: string
let actor: string
let period: string
let worker: string
let base: string
let accounts: Record<'1930' | '3001', string>

const FISCAL_YEAR = { start: '2026-01-01', end: '2026-12-31' }
const PREVIEW = '00000000-0000-0000-0000-000000000000'

/** A prepared entry: 1930 debit, 3001 credit, or the other way round when `reversed`. */
function entry(o: { ordinal: number; batch: string; sourceSeries?: string | null; sourceNumber?: number | null;
  sourceId?: string; date?: string; amount?: number; reversed?: boolean }) {
  const amount = o.amount ?? 100
  const [bank, sales] = o.reversed ? [0, amount] : [amount, 0]
  return {
    sourceId: o.sourceId ?? `${o.sourceSeries ?? ''}${o.sourceNumber ?? ''}`, sourceOrdinal: o.ordinal, sieImportId: o.batch,
    series: o.sourceSeries ?? 'B', date: o.date ?? '2026-03-04', description: 'Synthetic voucher',
    sourceSeries: o.sourceSeries ?? null, sourceNumber: o.sourceNumber ?? null, sourceType: 'import',
    lines: [
      { account_number: '1930', account_id: accounts['1930'], debit_amount: bank, credit_amount: amount - bank, currency: 'SEK',
        line_description: null, sort_order: 0, dimensions: {} },
      { account_number: '3001', account_id: accounts['3001'], debit_amount: sales, credit_amount: amount - sales, currency: 'SEK',
        line_description: null, sort_order: 1, dimensions: {} },
    ],
  }
}

function inputManifest(kind: 'import' | 'append') {
  return {
    input: { filename: `${kind}.se`, options: kind === 'append' ? { onExistingPeriod: 'append' } : {},
      mappings: [], fiscalYear: FISCAL_YEAR },
    file_storage_path: `${kind}.se`,
  }
}

async function asServiceRole() {
  await client.query(`SELECT set_config('request.jwt.claims','{"role":"service_role"}',true)`)
  await client.query(`SELECT set_config('request.jwt.claim.role','service_role',true)`)
  await client.query('SET LOCAL ROLE service_role')
}

async function claim(id: string): Promise<number> {
  const { rows } = await client.query('SELECT j.* FROM public.claim_sie_import_job($1,$2) j', [worker, id])
  expect(rows[0].id).toBe(id)
  return rows[0].job_attempt
}

/** Prepare, write and complete a started job with one chunk of `payload`. */
async function runJob(id: string, payload: unknown[], manifest: Record<string, unknown>) {
  const attempt = await claim(id)
  await client.query('SELECT public.save_sie_import_chunk($1,$2,$3,$4,$5,$6,$7)',
    [company, id, worker, attempt, 'vouchers', 0, JSON.stringify(payload)])
  await client.query('SELECT public.seal_sie_import_preparation($1,$2,$3,$4,$5,$6)',
    [company, id, worker, attempt, JSON.stringify(manifest), 1])
  await client.query('SELECT public.import_sie_chunk($1,$2,$3,$4,$5,$6)', [company, id, worker, attempt, 'vouchers', 0])
  await client.query('SELECT public.complete_sie_import_job($1,$2,$3,$4,$5,$6)', [company, id, worker, attempt,
    JSON.stringify({ success: true, warnings: [] }), JSON.stringify({ sourceSystem: 'Fortnox' })])
}

/** An append of `payload` to the year's import, written as the job writes it. */
async function append(hash: string, payload: (batch: string) => unknown[]): Promise<string> {
  const manifest = { ...inputManifest('append'), source_program: 'Fortnox' }
  const job = (await client.query(`SELECT j.* FROM public.start_sie_append_job($1,$2,$3,'append.se',$4,$5,$6) j`,
    [company, actor, period, hash, JSON.stringify(manifest), base])).rows[0]
  await runJob(job.id, payload(job.id), manifest)
  return job.id as string
}

/** The undo of a batch, every chunk of it. */
async function undo(batch: string) {
  await client.query('SELECT public.request_sie_import_undo($1,$2,$3)', [company, batch, actor])
  const attempt = await claim(batch)
  let done = false
  for (let i = 0; i < 5 && !done; i++) {
    done = (await client.query('SELECT public.undo_sie_import_chunk($1,$2,$3,$4) AS r', [company, batch, worker, attempt])).rows[0].r.done
  }
  expect(done).toBe(true)
}

/**
 * The company's own storno of a booked verifikat, as reverseEntry writes it:
 * a posted storno on the original's date (or `date`) with the lines turned,
 * and the original reversed by it. Booked in series S. Returns the storno's
 * voucher.
 */
async function stornoByCompany(series: string, number: number, date?: string): Promise<string> {
  await client.query('RESET ROLE')
  const { rows: [original] } = await client.query(
    `SELECT id, entry_date FROM public.journal_entries WHERE company_id = $1 AND fiscal_period_id = $2
       AND voucher_series = $3 AND voucher_number = $4`, [company, period, series, number])
  const { rows: [{ next }] } = await client.query(
    `SELECT coalesce(max(voucher_number), 0) + 1 AS next FROM public.journal_entries
      WHERE company_id = $1 AND fiscal_period_id = $2 AND voucher_series = 'S'`, [company, period])
  const storno = randomUUID()
  await client.query(`INSERT INTO public.journal_entries(id, user_id, company_id, fiscal_period_id, voucher_series,
      voucher_number, entry_date, description, source_type, reverses_id, status)
    VALUES($1, $2, $3, $4, 'S', $5, $6, 'Storno: Synthetic voucher', 'storno', $7, 'draft')`,
  [storno, actor, company, period, next, date ?? original.entry_date, original.id])
  await client.query(`INSERT INTO public.journal_entry_lines(journal_entry_id, account_number, account_id, debit_amount,
      credit_amount, currency, sort_order)
    SELECT $1, account_number, account_id, credit_amount, debit_amount, currency, sort_order
      FROM public.journal_entry_lines WHERE journal_entry_id = $2`, [storno, original.id])
  await client.query(`UPDATE public.journal_entries SET status = 'posted' WHERE id = $1`, [storno])
  await client.query(`UPDATE public.journal_entries SET status = 'reversed', reversed_by_id = $1 WHERE id = $2`,
    [storno, original.id])
  await asServiceRole()
  return `S${next}`
}

async function plan(program: string | null, entries: unknown[]) {
  const { rows } = await client.query('SELECT public.sie_append_plan($1,$2,$3,$4) AS p',
    [company, period, program, JSON.stringify(entries)])
  return (rows[0].p as Array<{ sourceOrdinal: number; verdict: string; voucher: string | null }>)
    .map((row) => [row.sourceOrdinal, row.verdict, row.voucher])
}

beforeAll(async () => {
  client = await getPool().connect()
  await client.query('BEGIN')
})
afterAll(async () => {
  if (client) {
    await client.query('ROLLBACK')
    client.release()
  }
})
beforeEach(async () => {
  await client.query('SAVEPOINT scenario')
  ;[company, actor, period, worker] = Array.from({ length: 4 }, () => randomUUID())
  await client.query(`INSERT INTO auth.users(id,email,instance_id) VALUES($1,$2,'00000000-0000-0000-0000-000000000000')`,
    [actor, `sie-append-reversed-${actor}@test.invalid`])
  await client.query(`INSERT INTO companies(id,name,entity_type,created_by) VALUES($1,'Synthetic Reversal AB','aktiebolag',$2)`, [company, actor])
  await client.query(`INSERT INTO company_members(company_id,user_id,role) VALUES($1,$2,'owner')`, [company, actor])
  await client.query(`INSERT INTO fiscal_periods(id,company_id,user_id,name,period_start,period_end)
    VALUES($1,$2,$3,'2026','2026-01-01','2026-12-31')`, [period, company, actor])
  accounts = { '1930': randomUUID(), '3001': randomUUID() }
  for (const [i, number] of (['1930', '3001'] as const).entries()) {
    await client.query(`INSERT INTO chart_of_accounts(id,company_id,user_id,account_number,account_name,account_type,account_class,normal_balance)
      VALUES($1,$2,$3,$4,'Synthetic account',$5,$6,$7)`,
      [accounts[number], company, actor, number, i ? 'revenue' : 'asset', i ? 3 : 1, i ? 'credit' : 'debit'])
  }
  await asServiceRole()
  // The year's import (Fortnox): A1 on 2026-03-04 and A2 on 2026-03-05, booked as A1 and A2.
  const manifest = inputManifest('import')
  base = (await client.query(`SELECT (public.start_sie_import_job($1,$2,$3,'import.se',$4,$5)).id`,
    [company, actor, period, 'a'.repeat(64), JSON.stringify(manifest)])).rows[0].id
  await runJob(base, [
    entry({ ordinal: 0, batch: base, sourceSeries: 'A', sourceNumber: 1 }),
    entry({ ordinal: 1, batch: base, sourceSeries: 'A', sourceNumber: 2, date: '2026-03-05', amount: 200 }),
  ], manifest)
})
afterEach(async () => {
  await client.query('RESET ROLE')
  await client.query('ROLLBACK TO SAVEPOINT scenario')
})

describe('sie_append_plan: a voucher the company reversed itself is not booked again', () => {
  it('reads the reversed copy as present when the file holds the same voucher, as a conflict when it changed it', async () => {
    await stornoByCompany('A', 1)
    await stornoByCompany('A', 2)
    expect(await plan('Fortnox', [
      entry({ ordinal: 0, batch: PREVIEW, sourceSeries: 'A', sourceNumber: 1 }),
      entry({ ordinal: 1, batch: PREVIEW, sourceSeries: 'A', sourceNumber: 2, date: '2026-03-05', amount: 250 }),
    ])).toEqual([[0, 'present', 'A1'], [1, 'conflict', 'A2']])
  })

  it('holds the source system\'s own reversal, dated as the storno, as a possible duplicate of the storno', async () => {
    const storno = await stornoByCompany('A', 1)
    expect(await plan('Fortnox', [
      entry({ ordinal: 0, batch: PREVIEW, sourceSeries: 'A', sourceNumber: 1 }),
      // The source's reversal of A1, under a number of its own.
      entry({ ordinal: 1, batch: PREVIEW, sourceSeries: 'A', sourceNumber: 9, reversed: true }),
      // A 4I voucher without a number, the same date and lines as the reversed A1.
      entry({ ordinal: 2, batch: PREVIEW, sourceId: 'B#5' }),
    ])).toEqual([[0, 'present', 'A1'], [1, 'possible_duplicate', storno], [2, 'possible_duplicate', 'A1']])
  })

  it('holds the source system\'s reversal dated as the voucher when the storno carries another date', async () => {
    const storno = await stornoByCompany('A', 1, '2026-03-20')
    expect(await plan('Fortnox', [
      entry({ ordinal: 0, batch: PREVIEW, sourceSeries: 'A', sourceNumber: 1 }),
      // Dated like A1, as a source system dates its annulment of A1.
      entry({ ordinal: 1, batch: PREVIEW, sourceSeries: 'A', sourceNumber: 9, reversed: true }),
      // Dated like the storno.
      entry({ ordinal: 2, batch: PREVIEW, sourceSeries: 'A', sourceNumber: 10, date: '2026-03-20', reversed: true }),
      // Neither date: booked.
      entry({ ordinal: 3, batch: PREVIEW, sourceSeries: 'A', sourceNumber: 11, date: '2026-03-25', reversed: true }),
    ])).toEqual([[0, 'present', 'A1'], [1, 'possible_duplicate', storno], [2, 'possible_duplicate', storno], [3, 'new', null]])
  })

  it('lets a posted copy decide when the year holds one beside the reversed copy', async () => {
    await stornoByCompany('A', 1)
    // An append that booked a changed A1 after the storno, as A3.
    await append('b'.repeat(64), (batch) => [entry({ ordinal: 0, batch, sourceSeries: 'A', sourceNumber: 1, amount: 150 })])
    expect(await plan('Fortnox', [
      entry({ ordinal: 0, batch: PREVIEW, sourceSeries: 'A', sourceNumber: 1 }),
    ])).toEqual([[0, 'conflict', 'A3']])
    expect(await plan('Fortnox', [
      entry({ ordinal: 0, batch: PREVIEW, sourceSeries: 'A', sourceNumber: 1, amount: 150 }),
    ])).toEqual([[0, 'present', 'A3']])
  })

  it('lets the storno answer for the old copy only once the voucher is booked again', async () => {
    await stornoByCompany('A', 1)
    // Booked again after the storno, as A3, as a re-run's new import books it.
    await append('b'.repeat(64), (batch) => [entry({ ordinal: 0, batch, sourceSeries: 'A', sourceNumber: 1 })])
    expect(await plan('Fortnox', [
      entry({ ordinal: 0, batch: PREVIEW, sourceSeries: 'A', sourceNumber: 1 }),
      // The source system's reversal of A1 now reverses the copy that stands.
      entry({ ordinal: 1, batch: PREVIEW, sourceSeries: 'A', sourceNumber: 9, reversed: true }),
    ])).toEqual([[0, 'present', 'A3'], [1, 'new', null]])
  })

  it('reads none of it for another program\'s file', async () => {
    await stornoByCompany('A', 1)
    expect(await plan('Pleo', [
      entry({ ordinal: 0, batch: PREVIEW, sourceSeries: 'A', sourceNumber: 1 }),
      entry({ ordinal: 1, batch: PREVIEW, sourceSeries: 'A', sourceNumber: 9, reversed: true }),
    ])).toEqual([[0, 'new', null], [1, 'new', null]])
  })
})

describe('sie_append_plan: who has a number, for another program\'s file', () => {
  it('is the posted verifikat, of the year\'s import or an append, and nobody once it is reversed', async () => {
    const holders = async () => {
      const { rows } = await client.query('SELECT public.sie_append_plan($1,$2,$3,$4) AS p', [company, period, 'Pleo', JSON.stringify([
        entry({ ordinal: 0, batch: PREVIEW, sourceSeries: 'A', sourceNumber: 1, date: '2026-04-01' }),
        entry({ ordinal: 1, batch: PREVIEW, sourceSeries: 'A', sourceNumber: 7, date: '2026-04-01' }),
      ])])
      return (rows[0].p as Array<{ numberHeld?: { voucher: string; importId: string; append: boolean } }>)
        .map(({ numberHeld: held }) => held ? [held.voucher, held.importId, held.append] : null)
    }
    const appended = await append('b'.repeat(64), (batch) => [
      entry({ ordinal: 0, batch, sourceSeries: 'A', sourceNumber: 7, date: '2026-03-09', amount: 700 }),
    ])
    expect(await holders()).toEqual([['A1', base, false], ['A3', appended, true]])
    await stornoByCompany('A', 1)
    await undo(appended)
    expect(await holders()).toEqual([null, null])
  })
})

describe('sie_append_plan: an undone append can be made again', () => {
  it('counts neither the copies the undo reversed nor the undo\'s stornos', async () => {
    const appended = await append('b'.repeat(64), (batch) => [
      entry({ ordinal: 0, batch, sourceSeries: 'A', sourceNumber: 7, date: '2026-03-09', amount: 700 }),
    ])
    await undo(appended)
    expect(await plan('Fortnox', [
      entry({ ordinal: 0, batch: PREVIEW, sourceSeries: 'A', sourceNumber: 7, date: '2026-03-09', amount: 700 }),
      // Without a number: the same date and lines as the reversed copy, and as the undo's storno.
      entry({ ordinal: 1, batch: PREVIEW, sourceId: 'B#5', date: '2026-03-09', amount: 700 }),
      entry({ ordinal: 2, batch: PREVIEW, sourceId: 'B#6', date: '2026-03-09', amount: 700, reversed: true }),
    ])).toEqual([[0, 'new', null], [1, 'new', null], [2, 'new', null]])
  })

  it('still counts a copy the company reversed before the undo', async () => {
    // A7 and A8, booked as A3 and A4; the company reverses A3, then the append is undone.
    const appended = await append('b'.repeat(64), (batch) => [
      entry({ ordinal: 0, batch, sourceSeries: 'A', sourceNumber: 7, date: '2026-03-09', amount: 700 }),
      entry({ ordinal: 1, batch, sourceSeries: 'A', sourceNumber: 8, date: '2026-03-10', amount: 800 }),
    ])
    await stornoByCompany('A', 3)
    await undo(appended)
    expect(await plan('Fortnox', [
      entry({ ordinal: 0, batch: PREVIEW, sourceSeries: 'A', sourceNumber: 7, date: '2026-03-09', amount: 700 }),
      entry({ ordinal: 1, batch: PREVIEW, sourceSeries: 'A', sourceNumber: 8, date: '2026-03-10', amount: 800 }),
    ])).toEqual([[0, 'present', 'A3'], [1, 'new', null]])
  })

  it('reads the copies an undo reversed as its own while the undo is paused', async () => {
    const appended = await append('b'.repeat(64), (batch) => [
      entry({ ordinal: 0, batch, sourceSeries: 'A', sourceNumber: 7, date: '2026-03-09', amount: 700 }),
      entry({ ordinal: 1, batch, sourceSeries: 'A', sourceNumber: 8, date: '2026-03-10', amount: 800 }),
    ])
    await client.query('SELECT public.request_sie_import_undo($1,$2,$3)', [company, appended, actor])
    const attempt = await claim(appended)
    // One chunk reverses both and records its receipt; the job then stalls with its phase still undo.
    await client.query('SELECT public.undo_sie_import_chunk($1,$2,$3,$4)', [company, appended, worker, attempt])
    await client.query('RESET ROLE')
    await client.query(`UPDATE public.sie_imports SET job_state = 'paused' WHERE id = $1`, [appended])
    await asServiceRole()
    expect(await plan('Fortnox', [
      entry({ ordinal: 0, batch: PREVIEW, sourceSeries: 'A', sourceNumber: 7, date: '2026-03-09', amount: 700 }),
      entry({ ordinal: 1, batch: PREVIEW, sourceSeries: 'A', sourceNumber: 8, date: '2026-03-10', amount: 800 }),
    ])).toEqual([[0, 'new', null], [1, 'new', null]])
  })
})
