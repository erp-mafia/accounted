import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { getClient, getPool } from './setup'
import { insertFiscalPeriod, seedCompany } from './fixtures'

/**
 * Migration 20261221150000: a fiscal year's årsbokslut is posted once.
 *
 * executeYearEndClosing (lib/core/bookkeeping/year-end-service.ts) checks the
 * year, posts the closing verifikat and locks the year in requests of their
 * own, so two closes at once each posted one, and a year could be closed with
 * its result carried to equity twice. refuse_second_year_closing refuses the
 * posting of a year_end verifikat named "Årsbokslut ..." while the year has
 * another one posted (PT409 YEAR_END_CLOSING_ALREADY_POSTED), read under the
 * company row lock every commit takes first, and refuses the insert of such a
 * draft too. A refused commit draws no voucher number. A closing verifikat
 * that was stornoed (a reopened year) is not counted, and nor is another
 * year's or another year_end verifikat.
 */

type Seed = Awaited<ReturnType<typeof seedCompany>>

const BALANSDAG = '2026-12-31'

async function insertDraft(
  seed: Seed,
  entry: { description?: string; fiscalPeriodId?: string; date?: string } = {},
): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.journal_entries (
       id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series,
       entry_date, description, source_type, status
     ) VALUES ($1, $2, $3, $4, 0, 'A', $5, $6, 'year_end', 'draft')`,
    [
      id,
      seed.userId,
      seed.companyId,
      entry.fiscalPeriodId ?? seed.fiscalPeriodId,
      entry.date ?? BALANSDAG,
      entry.description ?? 'Årsbokslut 2026',
    ],
  )
  await getPool().query(
    `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount)
     VALUES ($1, '8999', 1000, 0), ($1, '2099', 0, 1000)`,
    [id],
  )
  return id
}

const COMMIT_SQL = `SELECT * FROM public.commit_journal_entry($1::uuid, $2::uuid)`

function commit(runner: { query: PoolClient['query'] }, seed: Seed, entryId: string) {
  return runner.query<{ voucher_number: number }>(COMMIT_SQL, [seed.companyId, entryId])
}

async function postedClosing(seed: Seed): Promise<string> {
  const id = await insertDraft(seed)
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

async function lastVoucherNumber(seed: Seed): Promise<number> {
  const { rows } = await getPool().query<{ last_number: number }>(
    `SELECT last_number FROM public.voucher_sequences
      WHERE company_id = $1 AND fiscal_period_id = $2 AND voucher_series = 'A'`,
    [seed.companyId, seed.fiscalPeriodId],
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

describe("refuse_second_year_closing: a fiscal year's årsbokslut, posted once", () => {
  it('refuses a second closing verifikat in the year, naming the one posted, and draws no number', async () => {
    const seed = await seedCompany()
    const second = await insertDraft(seed)
    const first = await postedClosing(seed)
    const before = await lastVoucherNumber(seed)

    expect(await refusal(commit(getPool(), seed, second))).toEqual({
      code: 'PT409',
      message: 'YEAR_END_CLOSING_ALREADY_POSTED',
      detail: first,
    })
    expect(await entryState(second)).toEqual({ status: 'draft', voucher_number: 0 })
    expect(await lastVoucherNumber(seed)).toBe(before)
  })

  it('refuses the draft of a second closing verifikat, so a refused close leaves nothing behind', async () => {
    const seed = await seedCompany()
    const first = await postedClosing(seed)

    expect(await refusal(insertDraft(seed))).toEqual({
      code: 'PT409',
      message: 'YEAR_END_CLOSING_ALREADY_POSTED',
      detail: first,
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

      expect(await pending).toMatchObject({ code: 'PT409', message: 'YEAR_END_CLOSING_ALREADY_POSTED', detail: first })
    })
    expect(await entryState(first)).toEqual({ status: 'posted', voucher_number: 1 })
    expect(await entryState(second)).toEqual({ status: 'draft', voucher_number: 0 })
    expect(await lastVoucherNumber(seed)).toBe(1)
  })

  it('a closing verifikat stornoed, as a reopened year leaves it, is not counted: the year is closed again', async () => {
    const seed = await seedCompany()
    const first = await postedClosing(seed)
    await storno(seed, first)

    const again = await insertDraft(seed)
    await commit(getPool(), seed, again)
    expect(await entryState(again)).toMatchObject({ status: 'posted' })
  })

  it("leaves another year's closing and the year's other year_end verifikat alone", async () => {
    const seed = await seedCompany()
    await postedClosing(seed)
    const earlier = await insertFiscalPeriod({
      userId: seed.userId,
      companyId: seed.companyId,
      periodStart: '2025-01-01',
      periodEnd: '2025-12-31',
      name: '2025',
    })

    const earlierClosing = await insertDraft(seed, { fiscalPeriodId: earlier, date: '2025-12-31', description: 'Årsbokslut 2025' })
    await commit(getPool(), seed, earlierClosing)
    const disposition = await insertDraft(seed, { description: 'Bokslutsdisposition: Särskild löneskatt på pensionskostnader (24,26 %)' })
    await commit(getPool(), seed, disposition)

    expect(await entryState(earlierClosing)).toMatchObject({ status: 'posted' })
    expect(await entryState(disposition)).toMatchObject({ status: 'posted' })
  })
})
