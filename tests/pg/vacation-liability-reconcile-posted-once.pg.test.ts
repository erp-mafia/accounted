import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { getClient, getPool } from './setup'
import { seedCompany } from './fixtures'

/**
 * Migration 20261221200000: a semesterlöneskuld reconcile is posted once per
 * set of reconciles it was computed from.
 *
 * Stäm av semesterlöneskuld reads what 2920 and 2940 hold, computes the
 * difference and posts it, in requests of their own, so two requests at once
 * each posted it. The service now gives each reconcile a source_id named
 * after the company and the reconcile verifikat it held when it was read, and
 * refuse_second_vacation_liability_reconcile refuses the posting of a
 * salary_payment verifikat named "Semesterlöneskuld per ..." while another
 * salary_payment verifikat of the company with the same source_id is posted
 * or stornoed (PT409 VACATION_LIABILITY_RECONCILE_ALREADY_POSTED), read under
 * the company row lock every commit takes first. A reconcile draft keeps
 * its description until it is posted or cancelled
 * (refuse_vacation_liability_reconcile_draft_rename), so the posting guard
 * cannot be passed by renaming it. A refused commit draws
 * no voucher number. Another source (what production posts before the
 * service change), a salary run's own verifikat, which share their run's
 * source_id, and a semesterårsavslut's are not refused.
 */

type Seed = Awaited<ReturnType<typeof seedCompany>>

const RECONCILE = 'Semesterlöneskuld per 2026-10-31'
/** The source the service names from the company and the reconciles it holds. */
const SOURCE = randomUUID()

async function insertDraft(
  seed: Seed,
  entry: { description?: string; sourceId?: string | null; date?: string } = {},
): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.journal_entries (
       id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series,
       entry_date, description, source_type, source_id, status
     ) VALUES ($1, $2, $3, $4, 0, 'A', $5, $6, 'salary_payment', $7, 'draft')`,
    [
      id,
      seed.userId,
      seed.companyId,
      seed.fiscalPeriodId,
      entry.date ?? '2026-10-31',
      entry.description ?? RECONCILE,
      entry.sourceId === undefined ? SOURCE : entry.sourceId,
    ],
  )
  await getPool().query(
    `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount)
     VALUES ($1, '7290', 1000, 0), ($1, '2920', 0, 1000)`,
    [id],
  )
  return id
}

const COMMIT_SQL = `SELECT * FROM public.commit_journal_entry($1::uuid, $2::uuid)`

function commit(runner: { query: PoolClient['query'] }, seed: Seed, entryId: string) {
  return runner.query<{ voucher_number: number }>(COMMIT_SQL, [seed.companyId, entryId])
}

async function postedReconcile(seed: Seed, entry: Parameters<typeof insertDraft>[1] = {}): Promise<string> {
  const id = await insertDraft(seed, entry)
  await commit(getPool(), seed, id)
  return id
}

async function entryState(entryId: string) {
  const { rows } = await getPool().query<{ status: string; voucher_number: number }>(
    `SELECT status, voucher_number FROM public.journal_entries WHERE id = $1`,
    [entryId],
  )
  return rows[0] ?? null
}

/** Every voucher number the company has drawn, in any series. */
async function numbersDrawn(seed: Seed): Promise<number> {
  const { rows } = await getPool().query<{ drawn: string }>(
    `SELECT coalesce(sum(last_number), 0)::text AS drawn FROM public.voucher_sequences WHERE company_id = $1`,
    [seed.companyId],
  )
  return Number(rows[0]?.drawn ?? 0)
}

async function salaryRun(seed: Seed): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.salary_runs (id, company_id, user_id, period_year, period_month, payment_date, status)
     VALUES ($1, $2, $3, 2026, 10, '2026-10-25', 'draft')`,
    [id, seed.companyId, seed.userId],
  )
  return id
}

async function vacationYearClosure(seed: Seed): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.vacation_year_closures (company_id, vacation_year_start, report)
     VALUES ($1, '2025-04-01', '{}'::jsonb) RETURNING id`,
    [seed.companyId],
  )
  return rows[0]!.id
}

async function refusal(promise: Promise<unknown>) {
  return promise.then(
    () => null,
    (error: { code?: string; message?: string; detail?: string }) => ({
      code: error.code,
      message: error.message,
      detail: error.detail,
    }),
  )
}

/** What reverseEntry() writes: a posted storno, every line on the other side, then the original reversed. */
async function storno(seed: Seed, entryId: string): Promise<void> {
  const stornoId = randomUUID()
  const client = await getPool().connect()
  let discard = false
  try {
    await client.query('BEGIN')
    await client.query(
      `INSERT INTO public.journal_entries
         (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series,
          entry_date, description, source_type, status, reverses_id)
       SELECT $1, $2, $3, $4, 900, 'Z', entry_date, 'Makulering: ' || description, 'storno', 'draft', id
         FROM public.journal_entries WHERE id = $5`,
      [stornoId, seed.userId, seed.companyId, seed.fiscalPeriodId, entryId],
    )
    await client.query(
      `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount)
       SELECT $1, account_number, credit_amount, debit_amount FROM public.journal_entry_lines WHERE journal_entry_id = $2`,
      [stornoId, entryId],
    )
    await client.query(`UPDATE public.journal_entries SET status = 'posted' WHERE id = $1`, [stornoId])
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {
      discard = true
    })
    throw err
  } finally {
    client.release(discard)
  }
  await getPool().query(`UPDATE public.journal_entries SET status = 'reversed', reversed_by_id = $2 WHERE id = $1`, [
    entryId,
    stornoId,
  ])
}

async function waitUntilBlockedOnLock(pid: number, pending: Promise<unknown>): Promise<void> {
  let settled = false
  void pending.then(() => {
    settled = true
  })
  for (let attempt = 0; attempt < 150; attempt += 1) {
    if (settled) throw new Error(`Backend ${pid} settled before it blocked on a lock`)
    const { rows } = await getPool().query<{ wait_event_type: string | null }>(
      `SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1`,
      [pid],
    )
    if (rows[0]?.wait_event_type === 'Lock') return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`Backend ${pid} never blocked on a lock`)
}

async function withClients<T>(count: number, body: (clients: PoolClient[]) => Promise<T>): Promise<T> {
  const clients: PoolClient[] = []
  try {
    for (let i = 0; i < count; i += 1) {
      const client = await getClient()
      clients.push(client)
      await client.query("SET lock_timeout = '10s'")
    }
    return await body(clients)
  } finally {
    for (const client of clients) {
      let discard = false
      await client.query('ROLLBACK').catch(() => {
        discard = true
      })
      await client.query('RESET lock_timeout').catch(() => {
        discard = true
      })
      client.release(discard)
    }
  }
}

describe('refuse_second_vacation_liability_reconcile: a semesterlöneskuld reconcile, posted once per set it was computed from', () => {
  it('refuses a second one with the same source, naming the one posted, and draws no number', async () => {
    const seed = await seedCompany()
    const second = await insertDraft(seed)
    const first = await postedReconcile(seed)
    const before = await numbersDrawn(seed)

    expect(await refusal(commit(getPool(), seed, second))).toEqual({
      code: 'PT409',
      message: 'VACATION_LIABILITY_RECONCILE_ALREADY_POSTED',
      detail: first,
    })
    expect(await entryState(second)).toEqual({ status: 'draft', voucher_number: 0 })
    expect(await numbersDrawn(seed)).toBe(before)
  })

  it('refuses one at another date computed from the same set too', async () => {
    const seed = await seedCompany()
    await postedReconcile(seed)
    const later = await insertDraft(seed, { description: 'Semesterlöneskuld per 2026-11-30', date: '2026-11-30' })

    expect(await refusal(commit(getPool(), seed, later))).toMatchObject({
      code: 'PT409',
      message: 'VACATION_LIABILITY_RECONCILE_ALREADY_POSTED',
    })
  })

  it('two commits at once: the second waits for the first, reads it and is refused', async () => {
    const seed = await seedCompany()
    const first = await insertDraft(seed)
    const second = await insertDraft(seed)

    await withClients(2, async ([one, two]) => {
      await one.query('BEGIN')
      await commit(one, seed, first)

      const { rows } = await two.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      const pending = commit(two, seed, second).then(
        () => null,
        (error: unknown) => error,
      )
      await waitUntilBlockedOnLock(rows[0].pid, pending)
      await one.query('COMMIT')

      expect(await pending).toMatchObject({
        code: 'PT409',
        message: 'VACATION_LIABILITY_RECONCILE_ALREADY_POSTED',
        detail: first,
      })
    })
    expect(await entryState(first)).toMatchObject({ status: 'posted' })
    expect(await entryState(second)).toEqual({ status: 'draft', voucher_number: 0 })
    expect(await numbersDrawn(seed)).toBe(1)
  })

  it('posts one computed from a later set (another source), and one with a fresh random source as production posts today', async () => {
    const seed = await seedCompany()
    await postedReconcile(seed)
    const later = await postedReconcile(seed, { sourceId: randomUUID() })
    const random = await postedReconcile(seed, { sourceId: randomUUID() })

    for (const id of [later, random]) {
      expect(await entryState(id)).toMatchObject({ status: 'posted' })
    }
  })

  it("leaves a salary run's and a semesterårsavslut's own verifikat alone: they share their source_id", async () => {
    const seed = await seedCompany()
    const run = await salaryRun(seed)
    const closure = await vacationYearClosure(seed)
    const posted = [
      await postedReconcile(seed, { sourceId: run, description: 'Lön 2026-10' }),
      await postedReconcile(seed, { sourceId: run, description: 'Lön 2026-10: Semesterlöneskuld' }),
      await postedReconcile(seed, { sourceId: closure, description: 'Semesterårsavslut 2025: justering semesterlöneskuld' }),
      await postedReconcile(seed, { sourceId: closure, description: 'Semesterårsavslut 2025: justering semesterlöneskuld' }),
    ]

    for (const id of posted) {
      expect(await entryState(id)).toMatchObject({ status: 'posted' })
    }
  })

  it('keeps the text of a reconcile draft, so a draft left behind cannot be renamed past the guard', async () => {
    const seed = await seedCompany()
    const stale = await insertDraft(seed)
    await postedReconcile(seed)
    // What updateDraftEntry would do to a draft left behind.
    const rename = (id: string, text: string) =>
      getPool().query(`UPDATE public.journal_entries SET description = $2 WHERE id = $1`, [id, text])

    expect(await refusal(rename(stale, 'Semesterskuld oktober'))).toEqual({
      code: 'PT409',
      message: 'VACATION_LIABILITY_RECONCILE_DRAFT_RENAMED',
      detail: stale,
    })
    // Its lines may change, and it can still be cancelled.
    await getPool().query(`UPDATE public.journal_entries SET status = 'cancelled' WHERE id = $1`, [stale])
    expect(await entryState(stale)).toMatchObject({ status: 'cancelled' })

    // Another draft, and a salary run's draft, are renamed as before.
    const manual = await insertDraft(seed, { sourceId: null })
    await rename(manual, 'Semesterskuld oktober, manuell')
    const run = await insertDraft(seed, { sourceId: await salaryRun(seed), description: 'Lön 2026-10' })
    await rename(run, 'Lön oktober')
  })

  it('a stornoed reconcile still holds its source: a request computed before it is refused, one computed after posts', async () => {
    const seed = await seedCompany()
    // B computed from the books before A posted, and waits to commit.
    const stale = await insertDraft(seed)
    const first = await postedReconcile(seed)
    await storno(seed, first)
    // C computed after the storno names another source and posts.
    const fresh = await postedReconcile(seed, { sourceId: randomUUID() })

    expect(await refusal(commit(getPool(), seed, stale))).toEqual({
      code: 'PT409',
      message: 'VACATION_LIABILITY_RECONCILE_ALREADY_POSTED',
      detail: first,
    })
    expect(await entryState(fresh)).toMatchObject({ status: 'posted' })
  })

  it('still refuses the same source once the posted one is renamed by an inline rättelse', async () => {
    const seed = await seedCompany()
    const first = await postedReconcile(seed)
    // What correct_entry_metadata may do to the text of a posted verifikat.
    await getPool().query(`SELECT public.correct_entry_metadata($1::uuid, $2::uuid, $3::text, NULL::date, $4::uuid)`, [
      seed.companyId,
      first,
      'Semesterskuld oktober',
      seed.userId,
    ])
    expect((await getPool().query(`SELECT description FROM public.journal_entries WHERE id = $1`, [first])).rows[0]).toEqual({
      description: 'Semesterskuld oktober',
    })
    const second = await insertDraft(seed)

    expect(await refusal(commit(getPool(), seed, second))).toMatchObject({
      code: 'PT409',
      message: 'VACATION_LIABILITY_RECONCILE_ALREADY_POSTED',
      detail: first,
    })
  })
})
