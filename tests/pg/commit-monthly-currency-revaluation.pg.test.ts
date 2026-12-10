import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { getClient, getPool, runAsServiceRole, withUserContext } from './setup'
import { insertAuthUser, seedCompany } from './fixtures'

/**
 * Migration 20261210021500: a month end's currency revaluation and its
 * återföring of the next day are posted together, once per month end.
 *
 * The monthly revaluation (lib/bookkeeping/currency-revaluation-monthly.ts)
 * posted the revaluation, then reversed it with a storno in a second request:
 * a failure between the two left the valuation standing with nothing to turn
 * it back, and two requests for one month end each read "nothing booked yet"
 * and posted a pair.
 *
 * What is pinned here: commit_monthly_currency_revaluation posts both drafts
 * with consecutive numbers, refuses a second pair for the same month end
 * (PT409 FX_MONTHLY_REVALUATION_EXISTS) whether it comes after the first or
 * at the same time on another connection, and while either half of the first
 * pair stands, takes the revaluation down with an återföring that cannot be
 * posted, refuses drafts that are not a month end's pair, and holds the
 * period lock and the company lock date. A pair stornoed whole leaves the
 * month end free. A refused or failed call draws no voucher number.
 */

type Seed = Awaited<ReturnType<typeof seedCompany>>

const MONTH_END = '2026-06-30'

interface PairOptions {
  monthEnd?: string
  reversalDate?: string
  /** What the återföring names in source_id; the revaluation by default. */
  reversalSourceId?: string
  /** The återföring's amount; the revaluation's (625) by default. */
  reversalAmount?: number
  revaluationLines?: boolean
}

function nextDay(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + 1)
  return d.toISOString().slice(0, 10)
}

async function insertDraft(
  seed: Seed,
  entry: { date: string; description: string; sourceId: string | null; lines: Array<[string, number, number]> },
): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.journal_entries (
       id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series,
       entry_date, description, source_type, source_id, status
     ) VALUES ($1, $2, $3, $4, 0, 'A', $5, $6, 'currency_revaluation', $7, 'draft')`,
    [id, seed.userId, seed.companyId, seed.fiscalPeriodId, entry.date, entry.description, entry.sourceId],
  )
  for (const [account, debit, credit] of entry.lines) {
    await getPool().query(
      `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount)
       VALUES ($1, $2, $3, $4)`,
      [id, account, debit, credit],
    )
  }
  return id
}

/** The two drafts the monthly revaluation makes: a gain of 625 kr on 1510/3960, and its återföring. */
async function insertPair(seed: Seed, options: PairOptions = {}): Promise<{ revaluation: string; reversal: string }> {
  const monthEnd = options.monthEnd ?? MONTH_END
  const revaluation = await insertDraft(seed, {
    date: monthEnd,
    description: `Omvärdering utländsk valuta ${monthEnd} (månadsskifte)`,
    sourceId: null,
    lines: options.revaluationLines === false ? [] : [['1510', 625, 0], ['3960', 0, 625]],
  })
  const amount = options.reversalAmount ?? 625
  const reversal = await insertDraft(seed, {
    date: options.reversalDate ?? nextDay(monthEnd),
    description: `Återföring omvärdering utländsk valuta ${monthEnd} (månadsskifte)`,
    sourceId: options.reversalSourceId ?? revaluation,
    lines: [['1510', 0, amount], ['3960', amount, 0]],
  })
  return { revaluation, reversal }
}

const COMMIT_SQL = `SELECT * FROM public.commit_monthly_currency_revaluation(
  $1::uuid, $2::uuid, $3::uuid, NULL::text, NULL::text, NULL::text
)`

function commitPair(runner: { query: PoolClient['query'] }, seed: Seed, pair: { revaluation: string; reversal: string }) {
  return runner.query<{ revaluation_voucher_number: number; reversal_voucher_number: number }>(COMMIT_SQL, [
    seed.companyId,
    pair.revaluation,
    pair.reversal,
  ])
}

async function entryState(entryId: string) {
  const { rows } = await getPool().query<{ status: string; voucher_number: number }>(
    `SELECT status, voucher_number FROM public.journal_entries WHERE id = $1`,
    [entryId],
  )
  return rows[0] ?? null
}

async function pairState(pair: { revaluation: string; reversal: string }) {
  return [await entryState(pair.revaluation), await entryState(pair.reversal)]
}

const DRAFTS = [
  { status: 'draft', voucher_number: 0 },
  { status: 'draft', voucher_number: 0 },
]

async function lastVoucherNumber(seed: Seed): Promise<number> {
  const { rows } = await getPool().query<{ last_number: number }>(
    `SELECT last_number FROM public.voucher_sequences
      WHERE company_id = $1 AND fiscal_period_id = $2 AND voucher_series = 'A'`,
    [seed.companyId, seed.fiscalPeriodId],
  )
  return rows[0]?.last_number ?? 0
}

async function postedRevaluations(seed: Seed): Promise<string[]> {
  const { rows } = await getPool().query<{ id: string }>(
    `SELECT id::text AS id FROM public.journal_entries
      WHERE company_id = $1 AND source_type = 'currency_revaluation' AND status = 'posted'
      ORDER BY voucher_number`,
    [seed.companyId],
  )
  return rows.map((row) => row.id)
}

let stornoNumber = 900

/** What reverseEntry() writes: a posted storno, every line on the other side, then the original reversed. */
async function storno(seed: Seed, entryId: string): Promise<void> {
  const stornoId = randomUUID()
  const client = await getPool().connect()
  // A failed statement leaves the transaction aborted: it is rolled back
  // before the client goes back to the pool, and a client that cannot roll
  // back is discarded, so the next fixture never meets 25P02.
  let discard = false
  try {
    await client.query('BEGIN')
    await client.query(
      `INSERT INTO public.journal_entries
         (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series,
          entry_date, description, source_type, status, reverses_id)
       SELECT $1, $2, $3, $4, $5, 'Z', entry_date, 'Makulering', 'storno', 'draft', id
         FROM public.journal_entries WHERE id = $6`,
      [stornoId, seed.userId, seed.companyId, seed.fiscalPeriodId, ++stornoNumber, entryId],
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
  await getPool().query(
    `UPDATE public.journal_entries SET status = 'reversed', reversed_by_id = $2 WHERE id = $1`,
    [entryId, stornoId],
  )
}

/**
 * Poll until the backend is parked on a heavyweight lock: a deterministic "it
 * is blocked" signal. `pending` is the outcome of the query that should
 * block, its handler attached when the query was sent: if it settles before
 * the backend blocks, the wait fails with what it settled with, so a
 * database error is not hidden behind the poll.
 */
async function waitUntilBlockedOnLock(pid: number, pending: Promise<unknown>, maxAttempts = 150, intervalMs = 20): Promise<void> {
  const outcome: { settled: boolean; value: unknown } = { settled: false, value: undefined }
  void pending.then((value) => {
    outcome.settled = true
    outcome.value = value
  })
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (outcome.settled) {
      throw outcome.value instanceof Error
        ? outcome.value
        : new Error(`Backend ${pid} settled before it blocked on a lock: ${JSON.stringify(outcome.value)}`)
    }
    const { rows } = await getPool().query<{ wait_event_type: string | null }>(
      `SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1`,
      [pid],
    )
    if (rows[0]?.wait_event_type === 'Lock') return
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error(`Backend ${pid} never blocked on a lock after ${maxAttempts * intervalMs}ms`)
}

async function backendPid(client: PoolClient): Promise<number> {
  const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
  return rows[0].pid
}

describe('commit_monthly_currency_revaluation: the pair in one transaction', () => {
  it('posts the revaluation and its återföring with consecutive numbers', async () => {
    const seed = await seedCompany()
    const pair = await insertPair(seed)
    const before = await lastVoucherNumber(seed)

    const { rows } = await commitPair(getPool(), seed, pair)

    expect(rows).toEqual([{ revaluation_voucher_number: before + 1, reversal_voucher_number: before + 2 }])
    expect(await pairState(pair)).toEqual([
      { status: 'posted', voucher_number: before + 1 },
      { status: 'posted', voucher_number: before + 2 },
    ])
    expect(await lastVoucherNumber(seed)).toBe(before + 2)
    // An ordinary återföring: nothing stornoed, nothing marked reversed.
    const { rows: stornos } = await getPool().query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.journal_entries
        WHERE company_id = $1 AND (source_type = 'storno' OR reverses_id IS NOT NULL OR status = 'reversed')`,
      [seed.companyId],
    )
    expect(stornos[0]?.n).toBe(0)
  })

  it('an återföring that cannot be posted takes the revaluation down with it', async () => {
    const seed = await seedCompany()
    const pair = await insertPair(seed)
    const before = await lastVoucherNumber(seed)
    // Stands in for anything that refuses the second commit (a trigger, a
    // constraint, a connection lost): the old shape left the revaluation
    // posted here, with nothing to turn it back.
    const fn = `pg_test_fx_monthly_${pair.reversal.replace(/-/g, '')}`
    await getPool().query(`
      CREATE OR REPLACE FUNCTION public.${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.id = '${pair.reversal}'::uuid AND NEW.status = 'posted' THEN
          RAISE EXCEPTION 'the återföring cannot be posted' USING ERRCODE = 'P0001';
        END IF;
        RETURN NEW;
      END; $$;
      CREATE TRIGGER ${fn} BEFORE UPDATE ON public.journal_entries
        FOR EACH ROW EXECUTE FUNCTION public.${fn}();`)
    try {
      await expect(commitPair(getPool(), seed, pair)).rejects.toMatchObject({ code: 'P0001' })
    } finally {
      await getPool().query(`DROP TRIGGER IF EXISTS ${fn} ON public.journal_entries; DROP FUNCTION IF EXISTS public.${fn}();`)
    }

    expect(await pairState(pair)).toEqual(DRAFTS)
    expect(await lastVoucherNumber(seed)).toBe(before)
    expect(await postedRevaluations(seed)).toEqual([])
  })
})

describe('commit_monthly_currency_revaluation: one pair per month end', () => {
  it('a second pair for the same month end is refused, and no number is drawn for it', async () => {
    const seed = await seedCompany()
    const first = await insertPair(seed)
    await commitPair(getPool(), seed, first)
    const after = await lastVoucherNumber(seed)

    const second = await insertPair(seed)
    await expect(commitPair(getPool(), seed, second)).rejects.toMatchObject({
      code: 'PT409',
      message: 'FX_MONTHLY_REVALUATION_EXISTS',
    })

    expect(await pairState(second)).toEqual(DRAFTS)
    expect(await lastVoucherNumber(seed)).toBe(after)
    expect(await postedRevaluations(seed)).toEqual([first.revaluation, first.reversal])
  })

  it('so is one for a month end stornoed with no återföring of its own: the storno turned the month back', async () => {
    const seed = await seedCompany()
    await getPool().query(
      `INSERT INTO public.journal_entries (
         id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series,
         entry_date, description, source_type, status
       ) VALUES ($1, $2, $3, $4, 1, 'Z', $5, 'Omvärdering utländsk valuta', 'currency_revaluation', 'reversed')`,
      [randomUUID(), seed.userId, seed.companyId, seed.fiscalPeriodId, MONTH_END],
    )
    const pair = await insertPair(seed)

    await expect(commitPair(getPool(), seed, pair)).rejects.toMatchObject({ code: 'PT409' })
    expect(await pairState(pair)).toEqual(DRAFTS)
  })

  it.each([
    ['its revaluation stornoed and its återföring standing', 'revaluation'],
    ['its återföring stornoed and its revaluation standing', 'reversal'],
  ] as const)('and one for a month end with %s', async (_shape, half) => {
    const seed = await seedCompany()
    const first = await insertPair(seed)
    await commitPair(getPool(), seed, first)
    await storno(seed, first[half])
    const after = await lastVoucherNumber(seed)

    const second = await insertPair(seed)
    await expect(commitPair(getPool(), seed, second)).rejects.toMatchObject({
      code: 'PT409',
      message: 'FX_MONTHLY_REVALUATION_EXISTS',
    })

    expect(await pairState(second)).toEqual(DRAFTS)
    expect(await lastVoucherNumber(seed)).toBe(after)
  })

  it('a pair stornoed whole leaves the month end free: a new pair posts', async () => {
    const seed = await seedCompany()
    const first = await insertPair(seed)
    await commitPair(getPool(), seed, first)
    await storno(seed, first.revaluation)
    await storno(seed, first.reversal)
    const after = await lastVoucherNumber(seed)

    const second = await insertPair(seed)
    const { rows } = await commitPair(getPool(), seed, second)

    expect(rows).toEqual([{ revaluation_voucher_number: after + 1, reversal_voucher_number: after + 2 }])
    expect(await pairState(second)).toEqual([
      { status: 'posted', voucher_number: after + 1 },
      { status: 'posted', voucher_number: after + 2 },
    ])
    expect(await postedRevaluations(seed)).toEqual([second.revaluation, second.reversal])
  })

  it('another month end of the year is its own', async () => {
    const seed = await seedCompany()
    await commitPair(getPool(), seed, await insertPair(seed))

    const july = await insertPair(seed, { monthEnd: '2026-07-31' })
    const { rows } = await commitPair(getPool(), seed, july)

    expect(rows[0]?.revaluation_voucher_number).toBe(3)
    expect(await pairState(july)).toEqual([
      { status: 'posted', voucher_number: 3 },
      { status: 'posted', voucher_number: 4 },
    ])
  })

  it('two requests at once: the second waits for the first, then posts nothing', async () => {
    const seed = await seedCompany()
    const firstPair = await insertPair(seed)
    const secondPair = await insertPair(seed)
    const before = await lastVoucherNumber(seed)
    const first = await getClient()
    const second = await getClient()
    try {
      await first.query('BEGIN')
      await commitPair(first, seed, firstPair)

      const pid = await backendPid(second)
      const pending = commitPair(second, seed, secondPair).then(
        () => null,
        (error: unknown) => error,
      )
      await waitUntilBlockedOnLock(pid, pending)
      await first.query('COMMIT')

      expect(await pending).toMatchObject({ code: 'PT409', message: 'FX_MONTHLY_REVALUATION_EXISTS' })
    } finally {
      await first.query('ROLLBACK').catch(() => {})
      first.release()
      second.release()
    }

    expect(await postedRevaluations(seed)).toEqual([firstPair.revaluation, firstPair.reversal])
    expect(await pairState(secondPair)).toEqual(DRAFTS)
    expect(await lastVoucherNumber(seed)).toBe(before + 2)
  })

  it('a first request that fails leaves the month end to the second', async () => {
    const seed = await seedCompany()
    const firstPair = await insertPair(seed)
    const secondPair = await insertPair(seed)
    const first = await getClient()
    const second = await getClient()
    try {
      await first.query('BEGIN')
      await commitPair(first, seed, firstPair)

      const pid = await backendPid(second)
      // Its outcome handled at once, as in the test before: a rejection
      // before it blocks fails the wait with the database's own error.
      const pending = commitPair(second, seed, secondPair).then(
        (result) => result,
        (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
      )
      await waitUntilBlockedOnLock(pid, pending)
      // The first dies before its transaction commits: nothing of it stays.
      await first.query('ROLLBACK')

      const outcome = await pending
      if (outcome instanceof Error) throw outcome
      expect(outcome.rows).toEqual([{ revaluation_voucher_number: 1, reversal_voucher_number: 2 }])
    } finally {
      await first.query('ROLLBACK').catch(() => {})
      first.release()
      second.release()
    }

    expect(await pairState(firstPair)).toEqual(DRAFTS)
    expect(await postedRevaluations(seed)).toEqual([secondPair.revaluation, secondPair.reversal])
  })
})

describe('commit_monthly_currency_revaluation: what it refuses to post', () => {
  it.each([
    { name: 'an återföring that names another revaluation', options: { reversalSourceId: randomUUID() }, code: '22023' },
    { name: 'an återföring dated two days after', options: { reversalDate: '2026-07-02' }, code: '22023' },
    {
      name: 'a day that is no month end',
      options: { monthEnd: '2026-06-29' },
      code: '22023',
      message: 'FX_MONTHLY_REVALUATION_DATE_INVALID',
    },
    // The next day lies in the next year, where the database keeps a draft
    // of this year from being dated; dated on the balansdag itself, the
    // återföring reaches the function, which refuses the balansdag first:
    // the message tells that refusal from the återföring's (also 22023).
    {
      name: 'the balansdag, which the year-end close values',
      options: { monthEnd: '2026-12-31', reversalDate: '2026-12-31' },
      code: '22023',
      message: 'FX_MONTHLY_REVALUATION_DATE_INVALID',
    },
    { name: 'an återföring of another amount', options: { reversalAmount: 600 }, code: '23514' },
    { name: 'a revaluation without lines', options: { revaluationLines: false }, code: '23514' },
  ] satisfies Array<{ name: string; options: PairOptions; code: string; message?: string }>)(
    '$name: refused, both drafts left as they were and no number drawn',
    async ({ options, code, message }) => {
      const seed = await seedCompany()
      const pair = await insertPair(seed, options)

      await expect(commitPair(getPool(), seed, pair)).rejects.toMatchObject(message === undefined ? { code } : { code, message })

      expect(await pairState(pair)).toEqual(DRAFTS)
      expect(await lastVoucherNumber(seed)).toBe(0)
    },
  )

  it('a revaluation that is posted already is not posted again', async () => {
    const seed = await seedCompany()
    const pair = await insertPair(seed)
    await commitPair(getPool(), seed, pair)

    await expect(commitPair(getPool(), seed, pair)).rejects.toMatchObject({ code: '22023' })
    expect(await lastVoucherNumber(seed)).toBe(2)
  })

  it('a locked year refuses the pair', async () => {
    const seed = await seedCompany()
    const pair = await insertPair(seed)
    await getPool().query(`UPDATE public.fiscal_periods SET locked_at = now() WHERE id = $1`, [seed.fiscalPeriodId])

    await expect(commitPair(getPool(), seed, pair)).rejects.toMatchObject({
      code: '23514',
      message: 'Cannot post a currency revaluation in a locked or closed fiscal period',
    })
    expect(await pairState(pair)).toEqual(DRAFTS)
  })

  it('a lock date over the month end refuses the pair, though it spares the återföring', async () => {
    const seed = await seedCompany()
    const pair = await insertPair(seed)
    // Set after the drafts were made: the lock date's trigger reads inserts
    // and redating only, so the function reads it itself.
    await getPool().query(
      `INSERT INTO public.company_settings (company_id, user_id, bookkeeping_locked_through)
       VALUES ($1, $2, $3)
       ON CONFLICT (company_id) DO UPDATE SET bookkeeping_locked_through = EXCLUDED.bookkeeping_locked_through`,
      [seed.companyId, seed.userId, MONTH_END],
    )

    await expect(commitPair(getPool(), seed, pair)).rejects.toMatchObject({
      code: '23514',
      message: `Bookkeeping is locked through ${MONTH_END}`,
    })
    expect(await pairState(pair)).toEqual(DRAFTS)
    expect(await lastVoucherNumber(seed)).toBe(0)
  })
})

describe('commit_monthly_currency_revaluation: a lock date saved during the run', () => {
  // No trigger reads the lock date when a draft is posted (its trigger fires
  // on insert and redating only), so the function reads it under a share
  // lock on the settings row, held until the pair is committed.
  async function settingsWithoutLockDate(seed: Seed): Promise<void> {
    await getPool().query(
      `INSERT INTO public.company_settings (company_id, user_id, bookkeeping_locked_through)
       VALUES ($1, $2, NULL)
       ON CONFLICT (company_id) DO UPDATE SET bookkeeping_locked_through = NULL`,
      [seed.companyId, seed.userId],
    )
  }

  const SAVE_LOCK_DATE = `UPDATE public.company_settings SET bookkeeping_locked_through = $2 WHERE company_id = $1`

  async function lockDate(seed: Seed): Promise<string | null> {
    const { rows } = await getPool().query<{ lock_date: string | null }>(
      `SELECT bookkeeping_locked_through::text AS lock_date FROM public.company_settings WHERE company_id = $1`,
      [seed.companyId],
    )
    return rows[0]?.lock_date ?? null
  }

  const settle = <T>(promise: Promise<T>): Promise<T | Error> =>
    promise.then(
      (result) => result,
      (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
    )

  it('a save between the read of the lock date and the posting waits until the pair is posted', async () => {
    const seed = await seedCompany()
    const pair = await insertPair(seed)
    await settingsWithoutLockDate(seed)
    const holder = await getClient()
    const runner = await getClient()
    const saver = await getClient()
    try {
      // The function locks the återföring draft after it has read the lock
      // date: a hold on that row stops the run between its read and its writes.
      await holder.query('BEGIN')
      await holder.query(`SELECT 1 FROM public.journal_entries WHERE id = $1 FOR UPDATE`, [pair.reversal])
      const runnerPid = await backendPid(runner)
      const run = settle(commitPair(runner, seed, pair))
      await waitUntilBlockedOnLock(runnerPid, run)

      // A lock date over the month end, saved in that window, waits.
      const saverPid = await backendPid(saver)
      const save = settle(saver.query(SAVE_LOCK_DATE, [seed.companyId, MONTH_END]))
      await waitUntilBlockedOnLock(saverPid, save)

      await holder.query('ROLLBACK')
      const outcome = await run
      if (outcome instanceof Error) throw outcome
      expect(outcome.rows).toEqual([{ revaluation_voucher_number: 1, reversal_voucher_number: 2 }])
      const saved = await save
      if (saved instanceof Error) throw saved
      expect(saved.rowCount).toBe(1)
    } finally {
      await holder.query('ROLLBACK').catch(() => {})
      holder.release()
      runner.release()
      saver.release()
    }

    // The pair was posted before the lock date took effect, which then stands.
    expect(await pairState(pair)).toEqual([
      { status: 'posted', voucher_number: 1 },
      { status: 'posted', voucher_number: 2 },
    ])
    expect(await lockDate(seed)).toBe(MONTH_END)
  })

  it('a run that meets a save in flight waits for it, reads the saved date and is refused', async () => {
    const seed = await seedCompany()
    const pair = await insertPair(seed)
    await settingsWithoutLockDate(seed)
    const saver = await getClient()
    const runner = await getClient()
    try {
      await saver.query('BEGIN')
      await saver.query(SAVE_LOCK_DATE, [seed.companyId, MONTH_END])
      const runnerPid = await backendPid(runner)
      const run = settle(commitPair(runner, seed, pair))
      await waitUntilBlockedOnLock(runnerPid, run)

      await saver.query('COMMIT')
      expect(await run).toMatchObject({ code: '23514', message: `Bookkeeping is locked through ${MONTH_END}` })
    } finally {
      await saver.query('ROLLBACK').catch(() => {})
      saver.release()
      runner.release()
    }

    expect(await pairState(pair)).toEqual(DRAFTS)
    expect(await lastVoucherNumber(seed)).toBe(0)
  })
})

describe('commit_monthly_currency_revaluation: who may call it', () => {
  it('a member who keeps the books posts the pair', async () => {
    const seed = await seedCompany()
    const pair = await insertPair(seed)

    // withUserContext rolls back, so the answer is read inside it.
    const states = await withUserContext(seed.userId, async (client) => {
      await commitPair(client, seed, pair)
      const { rows } = await client.query<{ status: string }>(
        `SELECT status FROM public.journal_entries WHERE id = ANY($1) ORDER BY voucher_number`,
        [[pair.revaluation, pair.reversal]],
      )
      return rows.map((row) => row.status)
    })

    expect(states).toEqual(['posted', 'posted'])
  })

  it('someone outside the company is refused and nothing is posted', async () => {
    const seed = await seedCompany()
    const pair = await insertPair(seed)
    const stranger = await insertAuthUser()

    await expect(withUserContext(stranger, (client) => commitPair(client, seed, pair))).rejects.toMatchObject({
      code: '42501',
    })
    expect(await pairState(pair)).toEqual(DRAFTS)
  })

  it('service_role, the API and MCP caller, posts the pair', async () => {
    const seed = await seedCompany()
    const pair = await insertPair(seed)

    const { rows } = await runAsServiceRole((client) => commitPair(client, seed, pair))

    expect(rows).toEqual([{ revaluation_voucher_number: 1, reversal_voucher_number: 2 }])
    expect(await pairState(pair)).toEqual([
      { status: 'posted', voucher_number: 1 },
      { status: 'posted', voucher_number: 2 },
    ])
  })
})
