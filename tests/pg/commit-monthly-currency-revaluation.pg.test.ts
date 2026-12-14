import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { getClient, getPool, runAsServiceRole, withUserContext } from './setup'
import { insertAuthUser, seedCompany } from './fixtures'

/**
 * Migration 20261210021500: a month end's currency revaluation and its
 * återföring of the next day are posted together, once per month end.
 * Migration 20261212160200 keeps the pair whole around it: the halves left
 * standing alone are stornoed in the transaction that posts the new pair,
 * the fiscal year is read under a share lock, a month end is free again
 * only when its pair is stornoed whole on its own dates, the storno of a
 * half is posted and marked in one transaction
 * (commit_month_end_revaluation_half_storno), and no other valuation is
 * posted beside a half left alone (refuse_revaluation_beside_month_end_half).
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

const COMMIT_WITH_REPAIRS_SQL = `SELECT * FROM public.commit_monthly_currency_revaluation(
  $1::uuid, $2::uuid, $3::uuid, NULL::text, NULL::text, NULL::text, $4::uuid[]
)`

function commitPair(
  runner: { query: PoolClient['query'] },
  seed: Seed,
  pair: { revaluation: string; reversal: string },
  repairs?: string[],
) {
  return runner.query<{ revaluation_voucher_number: number; reversal_voucher_number: number }>(
    repairs === undefined ? COMMIT_SQL : COMMIT_WITH_REPAIRS_SQL,
    repairs === undefined ? [seed.companyId, pair.revaluation, pair.reversal] : [seed.companyId, pair.revaluation, pair.reversal, repairs],
  )
}

/**
 * What reverseEntry() drafts for a storno: every line on the other side, in
 * the original's year and series, dated its own date unless `date` is given.
 * Left a draft.
 */
async function insertStornoDraft(seed: Seed, entryId: string, date?: string): Promise<string> {
  const stornoId = randomUUID()
  await getPool().query(
    `INSERT INTO public.journal_entries
       (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series,
        entry_date, description, source_type, source_id, status, reverses_id)
     SELECT $1, $2, company_id, fiscal_period_id, 0, voucher_series,
            coalesce($4::date, entry_date), 'Makulering', 'storno', source_id, 'draft', id
       FROM public.journal_entries WHERE id = $3`,
    [stornoId, seed.userId, entryId, date ?? null],
  )
  await getPool().query(
    `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount)
     SELECT $1, account_number, credit_amount, debit_amount FROM public.journal_entry_lines WHERE journal_entry_id = $2`,
    [stornoId, entryId],
  )
  return stornoId
}

const HALF_STORNO_SQL = `SELECT public.commit_month_end_revaluation_half_storno(
  $1::uuid, $2::uuid, $3::boolean, NULL::text, NULL::text, NULL::text
) AS voucher_number`

function commitHalfStorno(runner: { query: PoolClient['query'] }, seed: Seed, stornoId: string, balansdag = false) {
  return runner.query<{ voucher_number: number }>(HALF_STORNO_SQL, [seed.companyId, stornoId, balansdag])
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

/**
 * What reverseEntry() writes: a posted storno, every line on the other side,
 * dated the original's own date unless `date` is given, then the original
 * reversed unless `mark` is false (a storno committed, its original not
 * marked yet).
 */
async function storno(seed: Seed, entryId: string, options: { date?: string; mark?: boolean } = {}): Promise<void> {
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
       SELECT $1, $2, $3, $4, $5, 'Z', coalesce($7::date, entry_date), 'Makulering', 'storno', 'draft', id
         FROM public.journal_entries WHERE id = $6`,
      [stornoId, seed.userId, seed.companyId, seed.fiscalPeriodId, ++stornoNumber, entryId, options.date ?? null],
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
  if (options.mark === false) return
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

/**
 * `count` clients of their own for one test, each checked out inside the
 * cleanup: whatever fails, every client checked out is rolled back and
 * released, and one that cannot roll back is discarded, so the pool closes.
 */
async function withClients<T>(count: number, body: (clients: PoolClient[]) => Promise<T>): Promise<T> {
  const clients: PoolClient[] = []
  try {
    for (let i = 0; i < count; i += 1) clients.push(await getClient())
    return await body(clients)
  } finally {
    for (const client of clients) {
      let discard = false
      await client.query('ROLLBACK').catch(() => {
        discard = true
      })
      client.release(discard)
    }
  }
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
  ] as const)('and one for a month end with %s, unless the other half is stornoed with it', async (_shape, half) => {
    const seed = await seedCompany()
    const first = await insertPair(seed)
    await commitPair(getPool(), seed, first)
    await storno(seed, first[half])
    const after = await lastVoucherNumber(seed)

    // The half left alone is not handed over with the pair: the pair the
    // caller read is not the one under the lock.
    const second = await insertPair(seed)
    await expect(commitPair(getPool(), seed, second)).rejects.toMatchObject({
      code: 'PT409',
      message: 'FX_MONTHLY_REVALUATION_PAIR_CHANGED',
    })

    expect(await pairState(second)).toEqual(DRAFTS)
    expect(await lastVoucherNumber(seed)).toBe(after)
  })

  it.each([
    ['a revaluation stornoed by hand', 'revaluation', 'reversal'],
    ['an återföring stornoed by hand', 'reversal', 'revaluation'],
  ] as const)('after %s the other half is stornoed on its own date and the new pair posted, in one transaction', async (_shape, stornoed, leftAlone) => {
    const seed = await seedCompany()
    const first = await insertPair(seed)
    await commitPair(getPool(), seed, first)
    await storno(seed, first[stornoed])
    const after = await lastVoucherNumber(seed)

    const repair = await insertStornoDraft(seed, first[leftAlone])
    const second = await insertPair(seed)
    const { rows } = await commitPair(getPool(), seed, second, [repair])

    // The storno first, then the pair.
    expect(rows).toEqual([{ revaluation_voucher_number: after + 2, reversal_voucher_number: after + 3 }])
    expect(await entryState(repair)).toEqual({ status: 'posted', voucher_number: after + 1 })
    const { rows: marked } = await getPool().query<{ status: string; reversed_by_id: string }>(
      `SELECT status, reversed_by_id::text AS reversed_by_id FROM public.journal_entries WHERE id = $1`,
      [first[leftAlone]],
    )
    expect(marked[0]).toEqual({ status: 'reversed', reversed_by_id: repair })
    expect(await postedRevaluations(seed)).toEqual([second.revaluation, second.reversal])
  })

  it('a pair that cannot be posted takes the storno of the half left alone back with it', async () => {
    const seed = await seedCompany()
    const first = await insertPair(seed)
    await commitPair(getPool(), seed, first)
    await storno(seed, first.revaluation)
    const after = await lastVoucherNumber(seed)
    const repair = await insertStornoDraft(seed, first.reversal)
    const second = await insertPair(seed)
    // Anything that refuses the new återföring after the storno is posted.
    const fn = `pg_test_fx_monthly_${second.reversal.replace(/-/g, '')}`
    await getPool().query(`
      CREATE OR REPLACE FUNCTION public.${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.id = '${second.reversal}'::uuid AND NEW.status = 'posted' THEN
          RAISE EXCEPTION 'the återföring cannot be posted' USING ERRCODE = 'P0001';
        END IF;
        RETURN NEW;
      END; $$;
      CREATE TRIGGER ${fn} BEFORE UPDATE ON public.journal_entries
        FOR EACH ROW EXECUTE FUNCTION public.${fn}();`)
    try {
      await expect(commitPair(getPool(), seed, second, [repair])).rejects.toMatchObject({ code: 'P0001' })
    } finally {
      await getPool().query(`DROP TRIGGER IF EXISTS ${fn} ON public.journal_entries; DROP FUNCTION IF EXISTS public.${fn}();`)
    }

    expect(await entryState(repair)).toEqual({ status: 'draft', voucher_number: 0 })
    expect(await entryState(first.reversal)).toEqual({ status: 'posted', voucher_number: 2 })
    expect(await pairState(second)).toEqual(DRAFTS)
    expect(await lastVoucherNumber(seed)).toBe(after)
  })

  it.each([
    { name: 'a storno of a half that stands with its pair', shape: 'whole' },
    { name: 'the storno of the half left alone handed over twice', shape: 'twice' },
    { name: 'a storno of the half left alone dated another day', shape: 'dated' },
  ] as const)('$name is refused and nothing is posted', async ({ shape }) => {
    const seed = await seedCompany()
    const first = await insertPair(seed)
    await commitPair(getPool(), seed, first)
    if (shape !== 'whole') await storno(seed, first.revaluation)
    const after = await lastVoucherNumber(seed)
    const repair = await insertStornoDraft(seed, first.reversal, shape === 'dated' ? '2026-07-15' : undefined)
    const second = await insertPair(seed)

    await expect(commitPair(getPool(), seed, second, shape === 'twice' ? [repair, repair] : [repair])).rejects.toMatchObject(
      shape === 'dated'
        ? { code: 'PT409', message: 'FX_MONTHLY_REVALUATION_STORNO_REFUSED' }
        : { code: 'PT409', message: 'FX_MONTHLY_REVALUATION_PAIR_CHANGED' },
    )
    expect(await entryState(repair)).toEqual({ status: 'draft', voucher_number: 0 })
    expect(await pairState(second)).toEqual(DRAFTS)
    expect(await lastVoucherNumber(seed)).toBe(after)
  })

  it.each([
    ['its återföring on the balansdag', 'reversal'],
    ['its revaluation on the balansdag', 'revaluation'],
  ] as const)('a pair stornoed whole with %s still counts the month until then: booked', async (_shape, late) => {
    const seed = await seedCompany()
    const first = await insertPair(seed)
    await commitPair(getPool(), seed, first)
    // One half by hand on its own date, the other by the year's revaluation
    // on the balansdag, as it stornoes a half left alone.
    await storno(seed, first[late === 'reversal' ? 'revaluation' : 'reversal'])
    await storno(seed, first[late], { date: '2026-12-31' })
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
    await withClients(2, async ([first, second]) => {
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
    })

    expect(await postedRevaluations(seed)).toEqual([firstPair.revaluation, firstPair.reversal])
    expect(await pairState(secondPair)).toEqual(DRAFTS)
    expect(await lastVoucherNumber(seed)).toBe(before + 2)
  })

  it('a first request that fails leaves the month end to the second', async () => {
    const seed = await seedCompany()
    const firstPair = await insertPair(seed)
    const secondPair = await insertPair(seed)
    await withClients(2, async ([first, second]) => {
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
    })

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
    // Set after the drafts were made: the function reads it before either of
    // them is posted, and refuses in its own words.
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
  // The triggers read the lock date one verifikat at a time, so the function
  // reads it for the pair, under a share lock on the settings row that it
  // holds until the pair is committed.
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
    await withClients(3, async ([holder, runner, saver]) => {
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
    })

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
    await withClients(2, async ([saver, runner]) => {
      await saver.query('BEGIN')
      await saver.query(SAVE_LOCK_DATE, [seed.companyId, MONTH_END])
      const runnerPid = await backendPid(runner)
      const run = settle(commitPair(runner, seed, pair))
      await waitUntilBlockedOnLock(runnerPid, run)

      await saver.query('COMMIT')
      expect(await run).toMatchObject({ code: '23514', message: `Bookkeeping is locked through ${MONTH_END}` })
    })

    expect(await pairState(pair)).toEqual(DRAFTS)
    expect(await lastVoucherNumber(seed)).toBe(0)
  })
})

describe('commit_monthly_currency_revaluation: a period lock saved during the run', () => {
  // lockPeriod writes locked_at with a plain update. The function reads the
  // year's row under a share lock held until the pair is committed, so a lock
  // waits for the pair and the pair is never posted into a year locked
  // before it was committed.
  const LOCK_PERIOD = `UPDATE public.fiscal_periods SET locked_at = now() WHERE id = $1`

  it('a lock saved after the run read the year waits until the pair is committed', async () => {
    const seed = await seedCompany()
    const pair = await insertPair(seed)
    await withClients(2, async ([runner, locker]) => {
      await runner.query('BEGIN')
      await commitPair(runner, seed, pair)

      const lockerPid = await backendPid(locker)
      const lock = locker.query(LOCK_PERIOD, [seed.fiscalPeriodId]).then(
        (result) => result,
        (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
      )
      await waitUntilBlockedOnLock(lockerPid, lock)

      await runner.query('COMMIT')
      const locked = await lock
      if (locked instanceof Error) throw locked
      expect(locked.rowCount).toBe(1)
    })

    // The pair was committed before the lock, which then stands.
    expect(await pairState(pair)).toEqual([
      { status: 'posted', voucher_number: 1 },
      { status: 'posted', voucher_number: 2 },
    ])
  })

  it('a run that meets a lock in flight waits for it, reads the locked year and is refused', async () => {
    const seed = await seedCompany()
    const pair = await insertPair(seed)
    await withClients(2, async ([locker, runner]) => {
      await locker.query('BEGIN')
      await locker.query(LOCK_PERIOD, [seed.fiscalPeriodId])
      const runnerPid = await backendPid(runner)
      const run = commitPair(runner, seed, pair).then(
        (result) => result,
        (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
      )
      await waitUntilBlockedOnLock(runnerPid, run)

      await locker.query('COMMIT')
      expect(await run).toMatchObject({
        code: '23514',
        message: 'Cannot post a currency revaluation in a locked or closed fiscal period',
      })
    })

    expect(await pairState(pair)).toEqual(DRAFTS)
    expect(await lastVoucherNumber(seed)).toBe(0)
  })
})

describe('commit_month_end_revaluation_half_storno: the storno of a half, posted and marked together', () => {
  async function half(entryId: string) {
    const { rows } = await getPool().query<{ status: string; reversed_by_id: string | null }>(
      `SELECT status, reversed_by_id::text AS reversed_by_id FROM public.journal_entries WHERE id = $1`,
      [entryId],
    )
    return rows[0] ?? null
  }

  async function saveLockDate(seed: Seed, date: string | null): Promise<void> {
    await getPool().query(
      `INSERT INTO public.company_settings (company_id, user_id, bookkeeping_locked_through)
       VALUES ($1, $2, $3)
       ON CONFLICT (company_id) DO UPDATE SET bookkeeping_locked_through = EXCLUDED.bookkeeping_locked_through`,
      [seed.companyId, seed.userId, date],
    )
  }

  const settle = <T>(promise: Promise<T>): Promise<T | Error> =>
    promise.then(
      (result) => result,
      (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
    )

  it('posts the storno on the half\'s own date and marks the half reversed by it', async () => {
    const seed = await seedCompany()
    const pair = await insertPair(seed)
    await commitPair(getPool(), seed, pair)
    const stornoId = await insertStornoDraft(seed, pair.revaluation)

    const { rows } = await commitHalfStorno(getPool(), seed, stornoId)

    expect(rows).toEqual([{ voucher_number: 3 }])
    expect(await entryState(stornoId)).toEqual({ status: 'posted', voucher_number: 3 })
    expect(await half(pair.revaluation)).toEqual({ status: 'reversed', reversed_by_id: stornoId })
  })

  it('someone outside the company is refused, and the storno and its half stay as they were', async () => {
    const seed = await seedCompany()
    const pair = await insertPair(seed)
    await commitPair(getPool(), seed, pair)
    const stornoId = await insertStornoDraft(seed, pair.revaluation)
    const stranger = await insertAuthUser()

    await expect(withUserContext(stranger, (client) => commitHalfStorno(client, seed, stornoId))).rejects.toMatchObject({
      code: '42501',
    })
    expect(await entryState(stornoId)).toEqual({ status: 'draft', voucher_number: 0 })
    expect(await half(pair.revaluation)).toEqual({ status: 'posted', reversed_by_id: null })
  })

  it('a failure after the storno is posted takes the storno back: no storno stands with its half unmarked', async () => {
    const seed = await seedCompany()
    const pair = await insertPair(seed)
    await commitPair(getPool(), seed, pair)
    const stornoId = await insertStornoDraft(seed, pair.revaluation)
    // Anything that refuses the mark after the storno is posted.
    const fn = `pg_test_fx_half_${stornoId.replace(/-/g, '')}`
    await getPool().query(`
      CREATE OR REPLACE FUNCTION public.${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.id = '${pair.revaluation}'::uuid AND NEW.status = 'reversed' THEN
          RAISE EXCEPTION 'the half cannot be marked' USING ERRCODE = 'P0001';
        END IF;
        RETURN NEW;
      END; $$;
      CREATE TRIGGER ${fn} BEFORE UPDATE ON public.journal_entries
        FOR EACH ROW EXECUTE FUNCTION public.${fn}();`)
    try {
      await expect(commitHalfStorno(getPool(), seed, stornoId)).rejects.toMatchObject({ code: 'P0001' })
    } finally {
      await getPool().query(`DROP TRIGGER IF EXISTS ${fn} ON public.journal_entries; DROP FUNCTION IF EXISTS public.${fn}();`)
    }

    expect(await entryState(stornoId)).toEqual({ status: 'draft', voucher_number: 0 })
    expect(await half(pair.revaluation)).toEqual({ status: 'posted', reversed_by_id: null })
    expect(await lastVoucherNumber(seed)).toBe(2)
  })

  it('refuses a storno dated another day by name, and writes nothing', async () => {
    const seed = await seedCompany()
    const pair = await insertPair(seed)
    await commitPair(getPool(), seed, pair)
    const stornoId = await insertStornoDraft(seed, pair.revaluation, '2026-07-15')

    await expect(commitHalfStorno(getPool(), seed, stornoId)).rejects.toMatchObject({
      code: 'PT409',
      message: 'FX_MONTHLY_REVALUATION_STORNO_REFUSED',
      detail: 'own_date_only',
      hint: '2026-07-15',
    })
    expect(await entryState(stornoId)).toEqual({ status: 'draft', voucher_number: 0 })
    expect(await half(pair.revaluation)).toEqual({ status: 'posted', reversed_by_id: null })
  })

  it('refuses the återföring\'s storno while its revaluation stands on a month end behind the lock date', async () => {
    const seed = await seedCompany()
    const pair = await insertPair(seed)
    await commitPair(getPool(), seed, pair)
    const stornoId = await insertStornoDraft(seed, pair.reversal)
    await saveLockDate(seed, MONTH_END)

    await expect(commitHalfStorno(getPool(), seed, stornoId)).rejects.toMatchObject({
      code: 'PT409',
      message: 'FX_MONTHLY_REVALUATION_STORNO_REFUSED',
      detail: 'month_end_locked',
      hint: MONTH_END,
    })
    expect(await entryState(stornoId)).toEqual({ status: 'draft', voucher_number: 0 })
    expect(await half(pair.reversal)).toEqual({ status: 'posted', reversed_by_id: null })
  })

  it('a lock date saved in flight is waited for and read: the återföring\'s storno is refused', async () => {
    const seed = await seedCompany()
    const pair = await insertPair(seed)
    await commitPair(getPool(), seed, pair)
    const stornoId = await insertStornoDraft(seed, pair.reversal)
    await saveLockDate(seed, null)

    await withClients(2, async ([saver, runner]) => {
      await saver.query('BEGIN')
      await saver.query(`UPDATE public.company_settings SET bookkeeping_locked_through = $2 WHERE company_id = $1`, [
        seed.companyId,
        MONTH_END,
      ])
      const runnerPid = await backendPid(runner)
      const run = settle(commitHalfStorno(runner, seed, stornoId))
      await waitUntilBlockedOnLock(runnerPid, run)

      await saver.query('COMMIT')
      expect(await run).toMatchObject({ code: 'PT409', detail: 'month_end_locked' })
    })

    expect(await entryState(stornoId)).toEqual({ status: 'draft', voucher_number: 0 })
    expect(await half(pair.reversal)).toEqual({ status: 'posted', reversed_by_id: null })
  })

  it('a lock date saved after the storno read it waits until the storno is posted', async () => {
    const seed = await seedCompany()
    const pair = await insertPair(seed)
    await commitPair(getPool(), seed, pair)
    const stornoId = await insertStornoDraft(seed, pair.reversal)
    await saveLockDate(seed, null)

    await withClients(2, async ([runner, saver]) => {
      await runner.query('BEGIN')
      await commitHalfStorno(runner, seed, stornoId)
      const saverPid = await backendPid(saver)
      const save = settle(
        saver.query(`UPDATE public.company_settings SET bookkeeping_locked_through = $2 WHERE company_id = $1`, [
          seed.companyId,
          MONTH_END,
        ]),
      )
      await waitUntilBlockedOnLock(saverPid, save)

      await runner.query('COMMIT')
      const saved = await save
      if (saved instanceof Error) throw saved
      expect(saved.rowCount).toBe(1)
    })

    expect(await entryState(stornoId)).toEqual({ status: 'posted', voucher_number: 3 })
    expect(await half(pair.reversal)).toEqual({ status: 'reversed', reversed_by_id: stornoId })
  })

  it("refuses either half's storno while the year's own revaluation stands after it, naming that revaluation", async () => {
    const seed = await seedCompany()
    const pair = await insertPair(seed)
    await commitPair(getPool(), seed, pair)
    // The year valued on its balansdag while it is still open.
    const valuation = await insertDraft(seed, {
      date: '2026-12-31',
      description: 'Omvärdering utländsk valuta 2026-12-31',
      sourceId: null,
      lines: [['1510', 1000, 0], ['3960', 0, 1000]],
    })
    await getPool().query('SELECT * FROM public.commit_journal_entry($1, $2)', [seed.companyId, valuation])
    const before = await lastVoucherNumber(seed)

    // Either storno would leave the other half beside the valuation.
    for (const halfId of [pair.revaluation, pair.reversal]) {
      const stornoId = await insertStornoDraft(seed, halfId)
      await expect(commitHalfStorno(getPool(), seed, stornoId)).rejects.toMatchObject({
        code: 'PT409',
        message: 'FX_MONTHLY_REVALUATION_STORNO_REFUSED',
        detail: 'year_revaluation_stands',
        hint: `2026-12-31 ${valuation}`,
      })
      expect(await entryState(stornoId)).toEqual({ status: 'draft', voucher_number: 0 })
      expect(await half(halfId)).toEqual({ status: 'posted', reversed_by_id: null })
    }
    expect(await lastVoucherNumber(seed)).toBe(before)

    // The valuation stornoed first, as a reopened year does: the half goes.
    await storno(seed, valuation)
    const stornoId = await insertStornoDraft(seed, pair.revaluation)
    await commitHalfStorno(getPool(), seed, stornoId)
    expect(await half(pair.revaluation)).toEqual({ status: 'reversed', reversed_by_id: stornoId })
  })

  it('refuses a half stornoed already, by name', async () => {
    const seed = await seedCompany()
    const pair = await insertPair(seed)
    await commitPair(getPool(), seed, pair)
    const stornoId = await insertStornoDraft(seed, pair.revaluation)
    await storno(seed, pair.revaluation)

    await expect(commitHalfStorno(getPool(), seed, stornoId)).rejects.toMatchObject({
      code: 'PT409',
      message: 'FX_MONTHLY_REVALUATION_HALF_STORNOED',
    })
    expect(await entryState(stornoId)).toEqual({ status: 'draft', voucher_number: 0 })
  })

  it('refuses a storno that does not turn the half back account for account', async () => {
    const seed = await seedCompany()
    const pair = await insertPair(seed)
    await commitPair(getPool(), seed, pair)
    const stornoId = await insertStornoDraft(seed, pair.revaluation)
    await getPool().query(
      `UPDATE public.journal_entry_lines SET debit_amount = debit_amount - 1 WHERE journal_entry_id = $1 AND debit_amount > 0`,
      [stornoId],
    )
    await getPool().query(
      `UPDATE public.journal_entry_lines SET credit_amount = credit_amount - 1 WHERE journal_entry_id = $1 AND credit_amount > 0`,
      [stornoId],
    )

    await expect(commitHalfStorno(getPool(), seed, stornoId)).rejects.toMatchObject({ code: '23514' })
    expect(await entryState(stornoId)).toEqual({ status: 'draft', voucher_number: 0 })
  })

  it('refuses a verifikat that is no half of a month end pair', async () => {
    const seed = await seedCompany()
    // A revaluation on a month end that nothing turns back: the year's
    // revaluation on a mid-year date posts one.
    const lone = await insertDraft(seed, {
      date: MONTH_END,
      description: 'Omvärdering utländsk valuta',
      sourceId: null,
      lines: [['1510', 625, 0], ['3960', 0, 625]],
    })
    await getPool().query('SELECT * FROM public.commit_journal_entry($1, $2)', [seed.companyId, lone])
    const stornoId = await insertStornoDraft(seed, lone)

    await expect(commitHalfStorno(getPool(), seed, stornoId)).rejects.toMatchObject({ code: '22023' })
    expect(await entryState(stornoId)).toEqual({ status: 'draft', voucher_number: 0 })
  })

  it('on the balansdag: a half left standing alone only, dated the fiscal year\'s last day', async () => {
    const seed = await seedCompany()
    const pair = await insertPair(seed)
    await commitPair(getPool(), seed, pair)

    // The pair stands whole: no half of it is the balansdag's to storno.
    const early = await insertStornoDraft(seed, pair.reversal, '2026-12-31')
    await expect(commitHalfStorno(getPool(), seed, early, true)).rejects.toMatchObject({
      code: 'PT409',
      message: 'FX_MONTHLY_REVALUATION_PAIR_CHANGED',
    })
    expect(await entryState(early)).toEqual({ status: 'draft', voucher_number: 0 })

    // Its revaluation stornoed by hand: the återföring stands alone.
    await storno(seed, pair.revaluation)
    const midYear = await insertStornoDraft(seed, pair.reversal, '2026-09-30')
    await expect(commitHalfStorno(getPool(), seed, midYear, true)).rejects.toMatchObject({ code: '22023' })
    const { rows } = await commitHalfStorno(getPool(), seed, early, true)

    expect(rows).toEqual([{ voucher_number: 3 }])
    expect(await half(pair.reversal)).toEqual({ status: 'reversed', reversed_by_id: early })
  })
})

describe('refuse_revaluation_beside_month_end_half: no valuation beside a half left alone', () => {
  /** A valuation of the year, as executeCurrencyRevaluation drafts it, then committed. */
  async function postValuation(seed: Seed, date: string) {
    const id = await insertDraft(seed, {
      date,
      description: `Omvärdering utländsk valuta ${date}`,
      sourceId: null,
      lines: [['1510', 1000, 0], ['3960', 0, 1000]],
    })
    return { id, posted: getPool().query('SELECT * FROM public.commit_journal_entry($1, $2)', [seed.companyId, id]) }
  }

  it('the balansdag is not valued while a half dated before it stands alone', async () => {
    const seed = await seedCompany()
    const pair = await insertPair(seed)
    await commitPair(getPool(), seed, pair)
    await storno(seed, pair.revaluation)
    const after = await lastVoucherNumber(seed)

    const valuation = await postValuation(seed, '2026-12-31')
    await expect(valuation.posted).rejects.toMatchObject({
      code: 'PT409',
      message: 'FX_MONTHLY_REVALUATION_HALF_STANDS',
      detail: pair.reversal,
    })
    expect(await entryState(valuation.id)).toEqual({ status: 'draft', voucher_number: 0 })
    expect(await lastVoucherNumber(seed)).toBe(after)
  })

  it('a storno counts from its commit, before its half is marked reversed', async () => {
    const seed = await seedCompany()
    const pair = await insertPair(seed)
    await commitPair(getPool(), seed, pair)
    await storno(seed, pair.revaluation, { mark: false })

    const valuation = await postValuation(seed, '2026-12-31')
    await expect(valuation.posted).rejects.toMatchObject({ code: 'PT409', detail: pair.reversal })
  })

  it('a pair standing whole, or stornoed whole, is no half: the valuation is posted', async () => {
    const seed = await seedCompany()
    const june = await insertPair(seed)
    await commitPair(getPool(), seed, june)
    const july = await insertPair(seed, { monthEnd: '2026-07-31' })
    await commitPair(getPool(), seed, july)
    await storno(seed, july.revaluation)
    await storno(seed, july.reversal)

    const valuation = await postValuation(seed, '2026-12-31')
    await expect(valuation.posted).resolves.toMatchObject({ rows: [{ voucher_number: 5 }] })
  })

  it('a valuation on a month end whose pair stands whole is refused: that day is valued already', async () => {
    const seed = await seedCompany()
    const pair = await insertPair(seed)
    await commitPair(getPool(), seed, pair)
    const after = await lastVoucherNumber(seed)

    // The year's revaluation on the month end itself (v1 as_of_date, MCP
    // closing_date), drafted before the pair was posted.
    const valuation = await postValuation(seed, '2026-06-30')
    await expect(valuation.posted).rejects.toMatchObject({
      code: 'PT409',
      message: 'FX_MONTHLY_REVALUATION_HALF_STANDS',
      detail: pair.revaluation,
    })
    expect(await entryState(valuation.id)).toEqual({ status: 'draft', voucher_number: 0 })
    expect(await lastVoucherNumber(seed)).toBe(after)

    // The day after, the återföring has turned the month back: valued.
    const next = await postValuation(seed, '2026-07-01')
    await expect(next.posted).resolves.toMatchObject({ rows: [{ voucher_number: after + 1 }] })
  })

  it('a half dated after the valuation is none of its concern', async () => {
    const seed = await seedCompany()
    const pair = await insertPair(seed)
    await commitPair(getPool(), seed, pair)
    await storno(seed, pair.revaluation)

    // The year's revaluation on a mid-year date before the återföring left alone.
    const valuation = await postValuation(seed, '2026-05-31')
    await expect(valuation.posted).resolves.toMatchObject({ rows: [{ voucher_number: 3 }] })
  })

  it('another month end\'s pair is the month\'s, not a valuation of the year: it is posted beside the half', async () => {
    const seed = await seedCompany()
    const june = await insertPair(seed)
    await commitPair(getPool(), seed, june)
    await storno(seed, june.revaluation)

    const july = await insertPair(seed, { monthEnd: '2026-07-31' })
    const { rows } = await commitPair(getPool(), seed, july)
    expect(rows).toEqual([{ revaluation_voucher_number: 3, reversal_voucher_number: 4 }])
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
