/**
 * pg-real tests for 20261030131447_sie_append_import: topping up an imported
 * fiscal year with only the file's new vouchers, as its own batch (issue #108).
 *   - sie_append_plan: an identical voucher (same source series and number,
 *     same content) is present, a changed one is a conflict, a voucher with
 *     the same date and lines but no matching number is a possible
 *     duplicate; a source number from another program is not a match, but
 *     the verifikat that has it is named, just where the unique index refuses
 *     the voucher (20270101113655); a series mapped at booking does not make a
 *     voucher another one;
 *   - start_sie_append_job: admits an append of the year's completed import,
 *     an identical retry returns the same job, other input is refused, a
 *     running job and a locked year refuse;
 *   - the append's vouchers continue each series after the base import's;
 *   - import_sie_chunk refuses a same-program source-number collision for
 *     an append by the voucher's name, another program's only by the index;
 *   - the base cannot be undone or replaced while an append is live; the
 *     append undoes alone, leaving the base posted;
 *   - a non-member cannot read the plan.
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

function entry(o: { ordinal: number; batch: string; series?: string; sourceSeries?: string | null; sourceNumber?: number | null;
  sourceId?: string; date?: string; amount?: number; description?: string }) {
  const amount = o.amount ?? 100
  return {
    sourceId: o.sourceId ?? `${o.sourceSeries ?? ''}${o.sourceNumber ?? ''}`, sourceOrdinal: o.ordinal, sieImportId: o.batch,
    series: o.series ?? o.sourceSeries ?? 'B', date: o.date ?? '2026-03-04', description: o.description ?? 'Synthetic voucher',
    sourceSeries: o.sourceSeries ?? null, sourceNumber: o.sourceNumber ?? null, sourceType: 'import',
    lines: [
      { account_number: '1930', account_id: accounts['1930'], debit_amount: amount, credit_amount: 0, currency: 'SEK',
        line_description: null, sort_order: 0, dimensions: {} },
      { account_number: '3001', account_id: accounts['3001'], debit_amount: 0, credit_amount: amount, currency: 'SEK',
        line_description: null, sort_order: 1, dimensions: {} },
    ],
  }
}

function inputManifest(kind: 'import' | 'append', extra: Record<string, unknown> = {}) {
  return {
    input: { filename: `${kind}.se`, options: kind === 'append' ? { onExistingPeriod: 'append', ...extra } : {},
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
async function runJob(id: string, payload: unknown[], manifest: Record<string, unknown>, program: string) {
  const attempt = await claim(id)
  await client.query('SELECT public.save_sie_import_chunk($1,$2,$3,$4,$5,$6,$7)',
    [company, id, worker, attempt, 'vouchers', 0, JSON.stringify(payload)])
  await client.query('SELECT public.seal_sie_import_preparation($1,$2,$3,$4,$5,$6)',
    [company, id, worker, attempt, JSON.stringify(manifest), 1])
  const written = (await client.query('SELECT public.import_sie_chunk($1,$2,$3,$4,$5,$6) AS r',
    [company, id, worker, attempt, 'vouchers', 0])).rows[0].r
  await client.query('SELECT public.complete_sie_import_job($1,$2,$3,$4,$5,$6)', [company, id, worker, attempt,
    JSON.stringify({ success: true, warnings: [] }), JSON.stringify({ sourceSystem: program })])
  return written as { inserted_entries: Array<{ series: string; voucherNumber: number; sourceId: string }> }
}

/** The year's import (Fortnox): A1, A2, and source K1 booked in series A. */
async function importYear() {
  const manifest = inputManifest('import')
  base = (await client.query(`SELECT (public.start_sie_import_job($1,$2,$3,'import.se',$4,$5)).id`,
    [company, actor, period, 'a'.repeat(64), JSON.stringify(manifest)])).rows[0].id
  await runJob(base, [
    entry({ ordinal: 0, batch: base, sourceSeries: 'A', sourceNumber: 1 }),
    entry({ ordinal: 1, batch: base, sourceSeries: 'A', sourceNumber: 2, date: '2026-03-05', amount: 200 }),
    { ...entry({ ordinal: 2, batch: base, sourceSeries: 'K', sourceNumber: 1, date: '2026-03-06', amount: 300 }), series: 'A' },
  ], manifest, 'Fortnox')
}

interface PlanRow { sourceOrdinal: number; verdict: string; voucher: string | null; numberHeld?: Record<string, unknown> }

async function planRows(program: string | null, entries: unknown[]): Promise<PlanRow[]> {
  const { rows } = await client.query('SELECT public.sie_append_plan($1,$2,$3,$4) AS p',
    [company, period, program, JSON.stringify(entries)])
  return rows[0].p
}

const plan = async (program: string | null, entries: unknown[]) =>
  (await planRows(program, entries)).map((row) => [row.sourceOrdinal, row.verdict, row.voucher])

function startAppend(hash: string, extra: Record<string, unknown> = {}, program = 'Fortnox') {
  return client.query(`SELECT j.* FROM public.start_sie_append_job($1,$2,$3,'append.se',$4,$5,$6) j`,
    [company, actor, period, hash, JSON.stringify({ ...inputManifest('append', extra), source_program: program }), base])
}

async function refusal(sql: string, values: unknown[]): Promise<string> {
  await client.query('SAVEPOINT refusal')
  try {
    await client.query(sql, values)
    return 'no refusal'
  } catch (error) {
    return (error as Error).message
  } finally {
    await client.query('ROLLBACK TO SAVEPOINT refusal')
  }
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
    [actor, `sie-append-${actor}@test.invalid`])
  await client.query(`INSERT INTO companies(id,name,entity_type,created_by) VALUES($1,'Synthetic Append AB','aktiebolag',$2)`, [company, actor])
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
  await importYear()
})
afterEach(async () => {
  await client.query('RESET ROLE')
  await client.query('ROLLBACK TO SAVEPOINT scenario')
})

describe('sie_append_plan: one verdict per file voucher', () => {
  const preview = '00000000-0000-0000-0000-000000000000'

  it('skips identical vouchers, refuses a changed one, adds a new one and flags possible duplicates', async () => {
    expect(await plan('Fortnox', [
      entry({ ordinal: 0, batch: preview, sourceSeries: 'A', sourceNumber: 1 }),
      entry({ ordinal: 1, batch: preview, sourceSeries: 'A', sourceNumber: 2, date: '2026-03-05', amount: 250 }),
      // Booked in A by the base, planned in its own series K: still the same voucher.
      entry({ ordinal: 2, batch: preview, sourceSeries: 'K', sourceNumber: 1, date: '2026-03-06', amount: 300 }),
      entry({ ordinal: 3, batch: preview, sourceSeries: 'A', sourceNumber: 3, date: '2026-03-07', amount: 400 }),
      // A 4I voucher without a number, same date and lines as A1.
      entry({ ordinal: 4, batch: preview, sourceId: 'B#5' }),
    ])).toEqual([
      [0, 'present', 'A1'], [1, 'conflict', 'A2'], [2, 'present', 'A3'], [3, 'new', null], [4, 'possible_duplicate', 'A1'],
    ])
  })

  it('names the source vouchers a possible duplicate looks like, when every one has a number of its own', async () => {
    const alike = async (program: string) => {
      const { rows } = await client.query('SELECT public.sie_append_plan($1,$2,$3,$4) AS p', [company, period, program, JSON.stringify([
        entry({ ordinal: 0, batch: preview, sourceSeries: 'A', sourceNumber: 1 }),
        // The date and lines of A1 under a number the books do not hold.
        entry({ ordinal: 1, batch: preview, sourceSeries: 'B', sourceNumber: 7 }),
        entry({ ordinal: 2, batch: preview, sourceSeries: 'A', sourceNumber: 3, date: '2026-03-07', amount: 400 }),
      ])])
      return (rows[0].p as Array<Record<string, unknown>>).map((row) => [row.verdict, row.voucher, row.alikeSources])
    }
    const a1 = { series: 'A', number: 1 }
    expect(await alike('Fortnox')).toEqual([['present', 'A1', undefined], ['possible_duplicate', 'A1', [a1]], ['new', null, undefined]])
    // Another program's numbers say nothing of this file.
    expect(await alike('Pleo')).toEqual([['possible_duplicate', 'A1', undefined], ['possible_duplicate', 'A1', undefined], ['new', null, undefined]])

    const start = async (hash: string, vouchers: (batch: string) => unknown[]) => {
      const job = (await startAppend(hash)).rows[0]
      await runJob(job.id, vouchers(job.id), { ...inputManifest('append'), source_program: 'Fortnox' }, 'Fortnox')
    }
    await start('b'.repeat(64), (batch) => [entry({ ordinal: 0, batch, sourceSeries: 'C', sourceNumber: 4 })])
    expect((await alike('Fortnox'))[1]).toEqual(['possible_duplicate', 'A1', [a1, { series: 'C', number: 4 }]])
    // One without a source number among them may be this very voucher, so none are named.
    await start('d'.repeat(64), (batch) => [entry({ ordinal: 0, batch, sourceId: 'B#5' })])
    expect((await alike('Fortnox'))[1]).toEqual(['possible_duplicate', 'A1', undefined])
  })

  it('knows a ten-digit source number again, up to the largest the column holds', async () => {
    const job = (await startAppend('c'.repeat(64))).rows[0]
    const numbers = [2026000001, 2026000002, 2147483647]
    const booked = (ordinal: number, sourceNumber: number, amount: number) =>
      entry({ ordinal, batch: job.id, sourceSeries: 'A', sourceNumber, date: '2026-03-09', amount })
    await runJob(job.id, numbers.map((number, i) => booked(i, number, 500 + i)),
      { ...inputManifest('append'), source_program: 'Fortnox' }, 'Fortnox')
    // The writer refuses a changed one, so the plan must not call it new.
    expect(await plan('Fortnox', [
      booked(0, numbers[0], 500), booked(1, numbers[1], 777), booked(2, numbers[2], 778), booked(3, 2026000003, 779),
      // More than the column holds is no source number, and no error.
      booked(4, 2147483648, 780),
    ])).toEqual([[0, 'present', 'A4'], [1, 'conflict', 'A5'], [2, 'conflict', 'A6'], [3, 'new', null], [4, 'new', null]])
  })

  it('matches a source number only within the same program', async () => {
    expect(await plan('Pleo', [
      entry({ ordinal: 0, batch: preview, sourceSeries: 'A', sourceNumber: 2, date: '2026-03-20', amount: 999 }),
    ])).toEqual([[0, 'new', null]])
  })

  describe('a number that another program\'s file brought in', () => {
    const other = { batch: preview, date: '2026-03-20', amount: 999 }

    it('names the verifikat that has it and its import, whatever the voucher looks like', async () => {
      const holder = async (voucher: string) => ({
        entryId: (await client.query(`SELECT id FROM public.journal_entries WHERE company_id = $1 AND voucher_series || voucher_number = $2`, [company, voucher])).rows[0].id,
        voucher, importId: base, filename: 'import.se',
      })
      expect((await planRows('Pleo', [
        entry({ ordinal: 0, ...other, sourceSeries: 'A', sourceNumber: 2 }),
        // Booked in A by the base.
        entry({ ordinal: 1, ...other, sourceSeries: 'K', sourceNumber: 1 }),
        entry({ ordinal: 2, batch: preview, sourceSeries: 'A', sourceNumber: 1 }),
      ])).map((row) => [row.verdict, row.voucher, row.numberHeld])).toEqual([
        ['new', null, await holder('A2')], ['new', null, await holder('A3')], ['possible_duplicate', 'A1', await holder('A1')],
      ])
    })

    it('names nobody for a voucher that is not written under the number, or is matched by it', async () => {
      const named = async (program: string, entries: unknown[]) => (await planRows(program, entries)).map((row) => row.numberHeld)
      expect(await named('Pleo', [
        entry({ ordinal: 0, ...other, sourceSeries: 'A', sourceNumber: 3 }), entry({ ordinal: 1, ...other, sourceNumber: 2 }),
        { ...entry({ ordinal: 2, ...other, sourceSeries: 'A', sourceNumber: 2 }), lines: [] },
        { ...entry({ ordinal: 3, ...other, sourceSeries: 'A', sourceNumber: 2 }), sourceType: 'opening_balance' },
      ])).toEqual([undefined, undefined, undefined, undefined])
      expect(await named('Fortnox', [
        entry({ ordinal: 0, ...other, sourceSeries: 'A', sourceNumber: 2 }), entry({ ordinal: 1, batch: preview, sourceSeries: 'A', sourceNumber: 1 }),
      ])).toEqual([undefined, undefined])
    })

    it('agrees with the index: the writer refuses the vouchers it names, and no others', async () => {
      /** The index that refuses the voucher in an append, or null when it is booked. */
      const refusedBy = async (voucher: (batch: string) => unknown): Promise<string | null> => {
        await client.query('SAVEPOINT written')
        try {
          const job = (await startAppend('b'.repeat(64), {}, 'Pleo')).rows[0]
          await runJob(job.id, [voucher(job.id)], { ...inputManifest('append'), source_program: 'Pleo' }, 'Pleo')
          return null
        } catch (error) {
          return (error as { constraint?: string }).constraint ?? (error as Error).message
        } finally {
          await client.query('ROLLBACK TO SAVEPOINT written')
        }
      }
      const answers = []
      for (const [sourceSeries, sourceNumber] of [['A', 2], ['K', 1], ['A', 3], [null, 2]] as Array<[string | null, number]>) {
        const voucher = (batch: string) => entry({ ordinal: 0, ...other, batch, sourceSeries, sourceNumber })
        const [{ numberHeld }] = await planRows('Pleo', [voucher(preview)])
        answers.push([numberHeld !== undefined, await refusedBy(voucher)])
      }
      const INDEX = 'journal_import_source_owned_idx'
      expect(answers).toEqual([[true, INDEX], [true, INDEX], [false, null], [false, null]])
    })

    // An append that was started without knowing: its first vouchers are booked, and the next has the number of A2.
    it('names nobody while another import is unfinished: that is answered first, and an identical retry gets its job', async () => {
      const job = (await startAppend('b'.repeat(64), {}, 'Pleo')).rows[0]
      const attempt = await claim(job.id)
      const vouchers = (batch: string) => [
        entry({ ordinal: 0, ...other, batch, sourceSeries: 'P', sourceNumber: 1 }), entry({ ordinal: 1, ...other, batch, amount: 998, sourceSeries: 'A', sourceNumber: 2 }),
      ]
      const answered = async (batch: string) => (await planRows('Pleo', vouchers(batch))).map((row) => [row.verdict, row.numberHeld?.voucher])
      // The job's own preparation is told.
      expect(await answered(job.id)).toEqual([['new', undefined], ['new', 'A2']])

      for (const [chunk, voucher] of vouchers(job.id).entries()) {
        await client.query('SELECT public.save_sie_import_chunk($1,$2,$3,$4,$5,$6,$7)', [company, job.id, worker, attempt, 'vouchers', chunk, JSON.stringify([voucher])])
      }
      await client.query('SELECT public.seal_sie_import_preparation($1,$2,$3,$4,$5,$6)', [company, job.id, worker, attempt,
        JSON.stringify({ ...inputManifest('append'), source_program: 'Pleo' }), 2])
      await client.query('SELECT public.import_sie_chunk($1,$2,$3,$4,$5,$6)', [company, job.id, worker, attempt, 'vouchers', 0])
      expect(await answered(preview)).toEqual([['possible_duplicate', undefined], ['new', undefined]])
      expect((await startAppend('b'.repeat(64), {}, 'Pleo')).rows[0].id).toBe(job.id)
    })
  })

  // An append leaves out a voucher that moves no balance on an account without a target, and asks for it without lines
  // (changedLeftOutVouchers): booked, it has changed since.
  it('answers a voucher asked for without lines: a conflict when its number is booked, else new', async () => {
    const bare = (ordinal: number, sourceNumber: number | null) => ({ ...entry({ ordinal, batch: preview, sourceSeries: 'A', sourceNumber }), lines: [] })
    expect(await plan('Fortnox', [bare(0, 1), bare(1, 3), bare(2, null)])).toEqual([[0, 'conflict', 'A1'], [1, 'new', null], [2, 'new', null]])
  })

  it('refuses a caller that is not a member of the company', async () => {
    await client.query('RESET ROLE')
    const stranger = randomUUID()
    await client.query(`SELECT set_config('request.jwt.claims',$1,true)`, [JSON.stringify({ role: 'authenticated', sub: stranger })])
    await client.query(`SELECT set_config('request.jwt.claim.sub',$1,true)`, [stranger])
    await client.query('SET LOCAL ROLE authenticated')
    expect(await refusal('SELECT public.sie_append_plan($1,$2,$3,$4)', [company, period, 'Fortnox', '[]']))
      .toMatch(/not a member/)
  })
})

describe('start_sie_append_job and the append batch', () => {
  it('continues each series after the base import and records its base', async () => {
    const job = (await startAppend('b'.repeat(64))).rows[0]
    expect(job).toMatchObject({ base_import_id: base, job_state: 'queued', supersedes_import_id: null })
    expect(job.manifest).toMatchObject({ source_program: 'Fortnox', prior_activity: true })
    const written = await runJob(job.id, [
      entry({ ordinal: 3, batch: job.id, sourceSeries: 'A', sourceNumber: 3, date: '2026-03-07', amount: 400 }),
      entry({ ordinal: 4, batch: job.id, sourceSeries: 'C', sourceNumber: 1, date: '2026-03-08', amount: 50 }),
    ], { ...inputManifest('append'), source_program: 'Fortnox' }, 'Fortnox')
    expect(written.inserted_entries.map((e) => [e.sourceId, e.series, e.voucherNumber])).toEqual([['A3', 'A', 4], ['C1', 'C', 1]])
  })

  it('returns the same job for an identical retry and refuses other input for the same file', async () => {
    const first = (await startAppend('b'.repeat(64))).rows[0]
    const again = (await startAppend('b'.repeat(64))).rows[0]
    expect(again.id).toBe(first.id)
    expect(await refusal(`SELECT public.start_sie_append_job($1,$2,$3,'append.se',$4,$5,$6)`,
      [company, actor, period, 'b'.repeat(64), JSON.stringify({ ...inputManifest('append', { includePossibleDuplicates: true }),
        source_program: 'Fortnox' }), base])).toMatch(/different mapping or options/)
    const { rows } = await client.query('SELECT count(*)::int AS n FROM public.sie_imports WHERE base_import_id = $1', [base])
    expect(rows[0].n).toBe(1)
  })

  it('refuses a second file while an append is running', async () => {
    await startAppend('b'.repeat(64))
    expect(await refusal(`SELECT public.start_sie_append_job($1,$2,$3,'other.se',$4,$5,$6)`,
      [company, actor, period, 'c'.repeat(64), JSON.stringify({ ...inputManifest('append'), source_program: 'Fortnox' }), base]))
      .toMatch(/unfinished/)
  })

  it('refuses a locked or closed year', async () => {
    await client.query('RESET ROLE')
    await client.query('UPDATE public.fiscal_periods SET locked_at = now() WHERE id = $1', [period])
    await asServiceRole()
    expect(await refusal(`SELECT public.start_sie_append_job($1,$2,$3,'append.se',$4,$5,$6)`,
      [company, actor, period, 'b'.repeat(64), JSON.stringify({ ...inputManifest('append'), source_program: 'Fortnox' }), base]))
      .toMatch(/locked or closed/)
  })

  it('refuses an append whose base is itself an append, or is not the year\'s', async () => {
    expect(await refusal(`SELECT public.start_sie_append_job($1,$2,$3,'append.se',$4,$5,$6)`,
      [company, actor, period, 'b'.repeat(64), JSON.stringify({ ...inputManifest('append'), source_program: 'Fortnox' }), randomUUID()]))
      .toMatch(/completed base import/)
  })

  it('the writer refuses a same-program collision with a booked source number', async () => {
    const job = (await startAppend('b'.repeat(64))).rows[0]
    const attempt = await claim(job.id)
    await client.query('SELECT public.save_sie_import_chunk($1,$2,$3,$4,$5,$6,$7)', [company, job.id, worker, attempt,
      'vouchers', 0, JSON.stringify([entry({ ordinal: 0, batch: job.id, sourceSeries: 'A', sourceNumber: 1 })])])
    await client.query('SELECT public.seal_sie_import_preparation($1,$2,$3,$4,$5,$6)', [company, job.id, worker, attempt,
      JSON.stringify({ ...inputManifest('append'), source_program: 'Fortnox' }), 1])
    expect(await refusal('SELECT public.import_sie_chunk($1,$2,$3,$4,$5,$6)', [company, job.id, worker, attempt, 'vouchers', 0]))
      .toMatch(/conflicting voucher A1/)
  })
})

describe('undo: an append undoes alone; its base waits for it', () => {
  async function appendOne() {
    const job = (await startAppend('b'.repeat(64))).rows[0]
    await runJob(job.id, [entry({ ordinal: 3, batch: job.id, sourceSeries: 'A', sourceNumber: 3, date: '2026-03-07', amount: 400 })],
      { ...inputManifest('append'), source_program: 'Fortnox' }, 'Fortnox')
    return job.id as string
  }

  it('refuses to undo or replace the base while an append is live', async () => {
    await appendOne()
    expect(await refusal('SELECT public.request_sie_import_undo($1,$2,$3)', [company, base, actor]))
      .toMatch(/an append batch is live/)
    expect(await refusal('SELECT public.replace_sie_import_job($1,$2,$3,$4,$5,$6,$7)', [company, actor, period,
      'corrected.se', 'e'.repeat(64), JSON.stringify(inputManifest('import')), base])).toMatch(/an append batch is live/)
  })

  it('reverses only the append batch, then lets the base be undone', async () => {
    const appended = await appendOne()
    await client.query('SELECT public.request_sie_import_undo($1,$2,$3)', [company, appended, actor])
    const attempt = await claim(appended)
    let done = false
    for (let i = 0; i < 5 && !done; i++) {
      done = (await client.query('SELECT public.undo_sie_import_chunk($1,$2,$3,$4) AS r', [company, appended, worker, attempt])).rows[0].r.done
    }
    expect(done).toBe(true)
    await client.query('RESET ROLE')
    const { rows } = await client.query(
      `SELECT import_batch_id = $1 AS base, status, count(*)::int AS n FROM public.journal_entries
        WHERE import_batch_id IN ($1,$2) GROUP BY 1, 2 ORDER BY 1, 2`, [base, appended])
    expect(rows).toEqual([{ base: false, status: 'reversed', n: 1 }, { base: true, status: 'posted', n: 3 }])
    await asServiceRole()
    const undone = (await client.query('SELECT j.job_state FROM public.request_sie_import_undo($1,$2,$3) j', [company, base, actor])).rows[0]
    expect(undone.job_state).toBe('undoing')
  })
})
