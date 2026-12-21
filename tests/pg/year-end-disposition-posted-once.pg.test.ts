import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { getClient, getPool } from './setup'
import { seedCompany } from './fixtures'

/**
 * Migration 20261221150100: a bokslutsdisposition is posted once per ledger
 * it was computed from.
 *
 * POST bokslutsdispositioner reads the year's ledger, computes a disposition
 * and posts it, in requests of their own, so two requests at once each posted
 * it. The route now gives each disposition a source_id named after the year
 * and the dispositions it held when it was read, and
 * refuse_second_year_end_disposition refuses the posting of a year_end
 * verifikat named "Bokslutsdisposition: ..." while another with the same
 * source_id is posted or stornoed in the year (PT409
 * YEAR_END_DISPOSITION_ALREADY_POSTED), read under the company row lock every
 * commit takes first. A refused commit draws no voucher number. Another
 * source and no source (what production posts before the route change) are
 * not refused.
 */

type Seed = Awaited<ReturnType<typeof seedCompany>>

const BALANSDAG = '2026-12-31'
const SLP = 'Bokslutsdisposition: Särskild löneskatt på pensionskostnader (24,26 %)'
const AVSATTNING = 'Bokslutsdisposition: Avsättning till periodiseringsfond 2026'
/** The source the route names from the year and the dispositions it holds. */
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
     ) VALUES ($1, $2, $3, $4, 0, 'A', $5, $6, 'year_end', $7, 'draft')`,
    [
      id,
      seed.userId,
      seed.companyId,
      seed.fiscalPeriodId,
      entry.date ?? BALANSDAG,
      entry.description ?? SLP,
      entry.sourceId === undefined ? SOURCE : entry.sourceId,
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

async function postedDisposition(seed: Seed, entry: Parameters<typeof insertDraft>[1] = {}): Promise<string> {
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

describe('refuse_second_year_end_disposition: a bokslutsdisposition, posted once per ledger it was computed from', () => {
  it('refuses a second one with the same source, naming the one posted, and draws no number', async () => {
    const seed = await seedCompany()
    const second = await insertDraft(seed)
    const first = await postedDisposition(seed)
    const before = await lastVoucherNumber(seed)

    expect(await refusal(commit(getPool(), seed, second))).toEqual({
      code: 'PT409',
      message: 'YEAR_END_DISPOSITION_ALREADY_POSTED',
      detail: first,
    })
    expect(await entryState(second)).toEqual({ status: 'draft', voucher_number: 0 })
    expect(await lastVoucherNumber(seed)).toBe(before)
  })

  it('refuses another kind computed from the same ledger too', async () => {
    const seed = await seedCompany()
    await postedDisposition(seed)
    const avsattning = await insertDraft(seed, { description: AVSATTNING })

    expect(await refusal(commit(getPool(), seed, avsattning))).toMatchObject({
      code: 'PT409',
      message: 'YEAR_END_DISPOSITION_ALREADY_POSTED',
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

      expect(await pending).toMatchObject({ code: 'PT409', message: 'YEAR_END_DISPOSITION_ALREADY_POSTED', detail: first })
    })
    expect(await entryState(first)).toEqual({ status: 'posted', voucher_number: 1 })
    expect(await entryState(second)).toEqual({ status: 'draft', voucher_number: 0 })
    expect(await lastVoucherNumber(seed)).toBe(1)
  })

  it('posts one computed from a later ledger (another source), and one without a source, as before', async () => {
    const seed = await seedCompany()
    await postedDisposition(seed)
    const later = await postedDisposition(seed, { sourceId: randomUUID() })
    const unnamed = await postedDisposition(seed, { sourceId: null })
    const unnamedAgain = await postedDisposition(seed, { sourceId: null })

    for (const id of [later, unnamed, unnamedAgain]) {
      expect(await entryState(id)).toMatchObject({ status: 'posted' })
    }
  })

  it('a stornoed disposition still holds its source: a request computed before it is refused, one computed after posts', async () => {
    const seed = await seedCompany()
    // B computed from the ledger before A posted, and waits to commit.
    const stale = await insertDraft(seed)
    const first = await postedDisposition(seed)
    await storno(seed, first)
    // C computed after the storno names another source and posts.
    const fresh = await postedDisposition(seed, { sourceId: randomUUID() })

    expect(await refusal(commit(getPool(), seed, stale))).toEqual({
      code: 'PT409',
      message: 'YEAR_END_DISPOSITION_ALREADY_POSTED',
      detail: first,
    })
    expect(await entryState(fresh)).toMatchObject({ status: 'posted' })
  })

  it('still refuses the same source once the posted one is renamed by an inline rättelse', async () => {
    const seed = await seedCompany()
    const first = await postedDisposition(seed)
    // What correct_entry_metadata may do to the text of a posted verifikat.
    await getPool().query(`SELECT public.correct_entry_metadata($1::uuid, $2::uuid, $3::text, NULL::date, $4::uuid)`, [
      seed.companyId,
      first,
      'Särskild löneskatt 2026',
      seed.userId,
    ])
    expect((await getPool().query(`SELECT description FROM public.journal_entries WHERE id = $1`, [first])).rows[0]).toEqual({
      description: 'Särskild löneskatt 2026',
    })
    const second = await insertDraft(seed)

    expect(await refusal(commit(getPool(), seed, second))).toMatchObject({
      code: 'PT409',
      message: 'YEAR_END_DISPOSITION_ALREADY_POSTED',
      detail: first,
    })
  })

  it('leaves alone a disposition named after the year itself (bolagsskatt), beside the kontantmetod cut-off that names it too', async () => {
    const seed = await seedCompany()
    await postedDisposition(seed, { sourceId: seed.fiscalPeriodId, description: 'Kontantmetod: obetalda fordringar och skulder' })
    const bolagsskatt = await postedDisposition(seed, {
      sourceId: seed.fiscalPeriodId,
      description: 'Bokslutsdisposition: Bolagsskatt 20,6 %',
    })
    expect(await entryState(bolagsskatt)).toMatchObject({ status: 'posted' })
  })
})
