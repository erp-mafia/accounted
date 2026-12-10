import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { getClient, getPool } from './setup'
import { insertFiscalPeriod, seedCompany } from './fixtures'

/**
 * Migration 20261210184511: a fiscal year's own currency revaluation is
 * posted once.
 *
 * executeCurrencyRevaluation (lib/bookkeeping/currency-revaluation.ts) read
 * whether the year had its revaluation and then posted it, in requests of
 * their own, so two requests at once (a double click on the year-end close,
 * two tabs) each posted one. refuse_second_year_currency_revaluation refuses
 * the posting of a currency_revaluation without source_id while the year has
 * its own posted (PT409 CURRENCY_REVALUATION_ALREADY_EXISTS), read under the
 * company row lock every commit takes first: a second commit waits for the
 * first and reads it. A refused commit draws no voucher number.
 *
 * Not the year's own, as the application's read counts it: a revaluation
 * stornoed (reversed), the återföring of the previous year's revaluation
 * (source_id set), and a month end's revaluation, which its återföring of the
 * same year names (posted by commit_monthly_currency_revaluation while that
 * återföring is still a draft).
 */

type Seed = Awaited<ReturnType<typeof seedCompany>>

const BALANSDAG = '2026-12-31'
const MONTH_END = '2026-06-30'

async function insertDraft(
  seed: Seed,
  entry: { date: string; sourceId?: string | null; amount?: number; fiscalPeriodId?: string; description?: string },
): Promise<string> {
  const id = randomUUID()
  const amount = entry.amount ?? 1000
  await getPool().query(
    `INSERT INTO public.journal_entries (
       id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series,
       entry_date, description, source_type, source_id, status
     ) VALUES ($1, $2, $3, $4, 0, 'A', $5, $6, 'currency_revaluation', $7, 'draft')`,
    [
      id,
      seed.userId,
      seed.companyId,
      entry.fiscalPeriodId ?? seed.fiscalPeriodId,
      entry.date,
      entry.description ?? `Omvärdering utländsk valuta ${entry.date}`,
      entry.sourceId ?? null,
    ],
  )
  await getPool().query(
    `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount)
     VALUES ($1, '1510', $2, 0), ($1, '3960', 0, $2)`,
    [id, amount],
  )
  return id
}

const COMMIT_SQL = `SELECT * FROM public.commit_journal_entry($1::uuid, $2::uuid)`

function commit(runner: { query: PoolClient['query'] }, seed: Seed, entryId: string) {
  return runner.query<{ voucher_number: number }>(COMMIT_SQL, [seed.companyId, entryId])
}

/** The year's own revaluation on the balansdag, posted. */
async function postedRevaluation(seed: Seed, date = BALANSDAG): Promise<string> {
  const id = await insertDraft(seed, { date })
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

async function lastVoucherNumber(seed: Seed, fiscalPeriodId = seed.fiscalPeriodId): Promise<number> {
  const { rows } = await getPool().query<{ last_number: number }>(
    `SELECT last_number FROM public.voucher_sequences
      WHERE company_id = $1 AND fiscal_period_id = $2 AND voucher_series = 'A'`,
    [seed.companyId, fiscalPeriodId],
  )
  return rows[0]?.last_number ?? 0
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

let stornoNumber = 900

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
  await getPool().query(`UPDATE public.journal_entries SET status = 'reversed', reversed_by_id = $2 WHERE id = $1`, [
    entryId,
    stornoId,
  ])
}

/**
 * Poll until the backend is parked on a heavyweight lock. `pending` is the
 * outcome of the query that should block: if it settles first, the wait
 * fails with what it settled with.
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
 * released, and one that cannot roll back is discarded.
 */
async function withClients<T>(count: number, body: (clients: PoolClient[]) => Promise<T>): Promise<T> {
  const clients: PoolClient[] = []
  try {
    for (let i = 0; i < count; i += 1) {
      const client = await getClient()
      clients.push(client)
      // A lock held by anything outside the test fails the wait within the
      // test's budget instead of hanging the run, and cleanup can release.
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

describe("refuse_second_year_currency_revaluation: the year's own revaluation, posted once", () => {
  it('refuses a second one in the year, naming the one posted, and draws no number', async () => {
    const seed = await seedCompany()
    const first = await postedRevaluation(seed)
    const second = await insertDraft(seed, { date: BALANSDAG })
    const before = await lastVoucherNumber(seed)

    expect(await refusal(commit(getPool(), seed, second))).toEqual({
      code: 'PT409',
      message: 'CURRENCY_REVALUATION_ALREADY_EXISTS',
      detail: first,
    })
    expect(await entryState(second)).toEqual({ status: 'draft', voucher_number: 0 })
    expect(await lastVoucherNumber(seed)).toBe(before)
  })

  it('refuses one on another day of the year too: the year has its own (the v1 as_of_date, the MCP closing_date)', async () => {
    const seed = await seedCompany()
    await postedRevaluation(seed, '2026-09-30')
    const balansdag = await insertDraft(seed, { date: BALANSDAG })

    expect(await refusal(commit(getPool(), seed, balansdag))).toMatchObject({
      code: 'PT409',
      message: 'CURRENCY_REVALUATION_ALREADY_EXISTS',
    })
  })

  it('two commits at once: the second waits for the first, reads it and is refused', async () => {
    const seed = await seedCompany()
    const first = await insertDraft(seed, { date: BALANSDAG })
    const second = await insertDraft(seed, { date: BALANSDAG })

    await withClients(2, async ([one, two]) => {
      await one.query('BEGIN')
      await commit(one, seed, first)

      const pid = await backendPid(two)
      const pending = commit(two, seed, second).then(
        () => null,
        (error: unknown) => error,
      )
      await waitUntilBlockedOnLock(pid, pending)
      await one.query('COMMIT')

      expect(await pending).toMatchObject({ code: 'PT409', message: 'CURRENCY_REVALUATION_ALREADY_EXISTS', detail: first })
    })
    expect(await entryState(first)).toEqual({ status: 'posted', voucher_number: 1 })
    expect(await entryState(second)).toEqual({ status: 'draft', voucher_number: 0 })
    expect(await lastVoucherNumber(seed)).toBe(1)
  })

  it('a first commit that dies before it commits leaves the year free: the second posts', async () => {
    const seed = await seedCompany()
    const first = await insertDraft(seed, { date: BALANSDAG })
    const second = await insertDraft(seed, { date: BALANSDAG })

    await withClients(2, async ([one, two]) => {
      await one.query('BEGIN')
      await commit(one, seed, first)

      const pid = await backendPid(two)
      const pending = commit(two, seed, second).then(
        (result) => result,
        (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
      )
      await waitUntilBlockedOnLock(pid, pending)
      await one.query('ROLLBACK')

      const outcome = await pending
      if (outcome instanceof Error) throw outcome
      expect(outcome.rows).toEqual([{ voucher_number: 1 }])
    })
    expect(await entryState(first)).toEqual({ status: 'draft', voucher_number: 0 })
  })

  it('a stornoed one is not counted: the year is valued again, as a reopened year is', async () => {
    const seed = await seedCompany()
    const first = await postedRevaluation(seed)
    await storno(seed, first)
    const again = await insertDraft(seed, { date: BALANSDAG })

    await commit(getPool(), seed, again)

    expect(await entryState(again)).toMatchObject({ status: 'posted' })
  })

  it("the återföring of the previous year's revaluation is not the year's own, and is not refused beside it", async () => {
    const seed = await seedCompany()
    const previousYear = await insertFiscalPeriod({
      userId: seed.userId,
      companyId: seed.companyId,
      periodStart: '2025-01-01',
      periodEnd: '2025-12-31',
      name: '2025',
    })
    const lastYears = await insertDraft(seed, { date: '2025-12-31', fiscalPeriodId: previousYear })
    await commit(getPool(), seed, lastYears)
    const turnedBack = await insertDraft(seed, { date: '2026-01-01', sourceId: lastYears, description: 'Återföring omvärdering' })
    await commit(getPool(), seed, turnedBack)

    // The year's own posts beside the återföring.
    const own = await postedRevaluation(seed)
    expect(await entryState(own)).toMatchObject({ status: 'posted' })
    // And an återföring posts beside the year's own.
    const another = await insertDraft(seed, { date: '2026-01-01', sourceId: lastYears, description: 'Återföring omvärdering' })
    await commit(getPool(), seed, another)
    expect(await entryState(another)).toMatchObject({ status: 'posted' })
  })

  it("a month end's revaluation is not the year's own, before the year's or after it", async () => {
    const pairSql = `SELECT * FROM public.commit_monthly_currency_revaluation(
      $1::uuid, $2::uuid, $3::uuid, NULL::text, NULL::text, NULL::text
    )`
    const monthPair = async (seed: Seed) => {
      const revaluation = await insertDraft(seed, { date: MONTH_END, amount: 625 })
      const reversal = await insertDraft(seed, { date: '2026-07-01', sourceId: revaluation, amount: 625 })
      // The återföring's lines turn the revaluation back.
      await getPool().query(
        `UPDATE public.journal_entry_lines
            SET debit_amount = credit_amount, credit_amount = debit_amount
          WHERE journal_entry_id = $1`,
        [reversal],
      )
      await getPool().query(pairSql, [seed.companyId, revaluation, reversal])
      return revaluation
    }

    // The pair first, then the year's own on the balansdag.
    const pairFirst = await seedCompany()
    await monthPair(pairFirst)
    const own = await postedRevaluation(pairFirst)
    expect(await entryState(own)).toMatchObject({ status: 'posted' })

    // The year's own first, then a month end's pair.
    const ownFirst = await seedCompany()
    await postedRevaluation(ownFirst, '2026-05-15')
    const revaluation = await monthPair(ownFirst)
    expect(await entryState(revaluation)).toMatchObject({ status: 'posted' })
  })

  it("another company's revaluation, and another year's, are not counted", async () => {
    const seed = await seedCompany()
    const other = await seedCompany()
    await postedRevaluation(other)
    const nextYear = await insertFiscalPeriod({
      userId: seed.userId,
      companyId: seed.companyId,
      periodStart: '2027-01-01',
      periodEnd: '2027-12-31',
      name: '2027',
    })
    const next = await insertDraft(seed, { date: '2027-12-31', fiscalPeriodId: nextYear })
    await commit(getPool(), seed, next)

    const own = await postedRevaluation(seed)

    expect(await entryState(own)).toMatchObject({ status: 'posted' })
  })

  it('fires on the posting of a currency revaluation without source_id only, as SECURITY DEFINER that no caller can execute', async () => {
    const { rows: fn } = await getPool().query<{ prosecdef: boolean; proconfig: string[] | null }>(
      `SELECT prosecdef, proconfig FROM pg_proc WHERE oid = 'public.refuse_second_year_currency_revaluation()'::regprocedure`,
    )
    expect(fn).toEqual([{ prosecdef: true, proconfig: ['search_path=""'] }])
    const { rows: grants } = await getPool().query<{ role: string; can: boolean }>(
      `SELECT role, has_function_privilege(role, 'public.refuse_second_year_currency_revaluation()', 'EXECUTE') AS can
         FROM unnest(ARRAY['anon', 'authenticated']) AS role`,
    )
    expect(grants).toEqual([
      { role: 'anon', can: false },
      { role: 'authenticated', can: false },
    ])
    const { rows: trigger } = await getPool().query<{ definition: string }>(
      `SELECT pg_get_triggerdef(oid) AS definition FROM pg_trigger
        WHERE tgrelid = 'public.journal_entries'::regclass AND tgname = 'refuse_second_year_currency_revaluation'`,
    )
    expect(trigger[0]?.definition).toContain('BEFORE UPDATE OF status ON public.journal_entries')
    expect(trigger[0]?.definition).toContain("(new.source_type = 'currency_revaluation'::text)")
    expect(trigger[0]?.definition).toContain('(new.source_id IS NULL)')
  })
})
