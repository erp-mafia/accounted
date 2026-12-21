import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { getClient, getPool } from './setup'
import { seedCompany } from './fixtures'

/**
 * Migration 20261221150200: a nedskrivning or its reversal is posted once
 * per assessment.
 *
 * postValueAdjustment plans the write-down from the carrying amount as it
 * reads it and posts it through commit_asset_value_adjustment, in requests
 * of their own, so two requests at once each posted the full write-down.
 * refuse_second_value_adjustment refuses a row whose plan cannot have seen a
 * posted adjustment of the asset (PT409 VALUE_ADJUSTMENT_ALREADY_POSTED): one
 * posted after its draft was inserted, or the latest posted adjustment voucher
 * being the same plan (kind, balansdag, recoverable amount and amount). The
 * refusal rolls back the whole commit, the voucher number included. A revised
 * assessment planned after the first, a write-down after its reversal, one
 * after an earlier write-down was stornoed, and a stornoed adjustment are not
 * refused.
 */

type Seed = Awaited<ReturnType<typeof seedCompany>>

const BALANSDAG = '2026-12-31'

type Kind = 'impairment' | 'impairment_reversal'

const ADJUST_SQL = `SELECT * FROM public.commit_asset_value_adjustment(
  $1::uuid, $2::uuid, $3::uuid, $4::uuid, $8::text, $5::date, $6::numeric,
  $7::numeric, 'Marknadsvärdet har ändrats betydligt (K3 27.4).', $9::text, '1118', NULL::jsonb
)`

async function insertAsset(seed: Seed): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.assets (
       id, user_id, company_id, name, category, acquisition_date,
       acquisition_cost, salvage_value, useful_life_months,
       depreciation_method, bas_asset_account, bas_accumulated_account, bas_expense_account
     ) VALUES ($1, $2, $3, 'Tomt', 'land', '2026-01-01', 1000000, 0, 0, 'linear', '1130', '1118', '7820')`,
    [id, seed.userId, seed.companyId],
  )
  return id
}

async function writeDownDraft(seed: Seed, amount: number, kind: Kind = 'impairment'): Promise<string> {
  const entryId = randomUUID()
  await getPool().query(
    `INSERT INTO public.journal_entries (
       id, user_id, company_id, fiscal_period_id, voucher_number,
       voucher_series, entry_date, description, source_type, status
     ) VALUES ($1, $2, $3, $4, 0, 'A', $5, 'Nedskrivning: Tomt', 'system', 'draft')`,
    [entryId, seed.userId, seed.companyId, seed.fiscalPeriodId, BALANSDAG],
  )
  await getPool().query(
    `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount)
     VALUES ($1, $3, $2, 0), ($1, $4, 0, $2)`,
    kind === 'impairment' ? [entryId, amount, '7720', '1118'] : [entryId, amount, '1118', '7770'],
  )
  return entryId
}

function adjust(
  runner: { query: PoolClient['query'] },
  seed: Seed,
  assetId: string,
  entryId: string,
  amount: number,
  recoverable: number,
  kind: Kind = 'impairment',
) {
  return runner.query<{ voucher_number: number }>(ADJUST_SQL, [
    seed.companyId,
    assetId,
    entryId,
    seed.fiscalPeriodId,
    BALANSDAG,
    amount,
    recoverable,
    kind,
    kind === 'impairment' ? '7720' : '7770',
  ])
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
    (error: { code?: string; message?: string }) => ({ code: error.code, message: error.message }),
  )
}

/** What reverseEntry() writes: a posted storno, then the original reversed. */
async function storno(seed: Seed, entryId: string) {
  const stornoId = randomUUID()
  const client = await getPool().connect()
  let discard = false
  try {
    await client.query('BEGIN')
    await client.query(
      `INSERT INTO public.journal_entries
         (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series,
          entry_date, description, source_type, status, reverses_id)
       VALUES ($1, $2, $3, $4, 900, 'Z', $5, 'Makulering', 'storno', 'draft', $6)`,
      [stornoId, seed.userId, seed.companyId, seed.fiscalPeriodId, BALANSDAG, entryId],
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

describe('refuse_second_value_adjustment: a nedskrivning, posted once per assessment', () => {
  it('refuses the same write-down again, and the refused commit draws no number', async () => {
    const seed = await seedCompany()
    const assetId = await insertAsset(seed)
    await adjust(getPool(), seed, assetId, await writeDownDraft(seed, 300_000), 300_000, 700_000)
    const before = await lastVoucherNumber(seed)

    const second = await writeDownDraft(seed, 300_000)
    expect(await refusal(adjust(getPool(), seed, assetId, second, 300_000, 700_000))).toEqual({
      code: 'PT409',
      message: 'VALUE_ADJUSTMENT_ALREADY_POSTED',
    })
    expect(await entryState(second)).toEqual({ status: 'draft', voucher_number: 0 })
    expect(await lastVoucherNumber(seed)).toBe(before)
  })

  it('two commits at once: the second waits on the asset, reads the first and is refused', async () => {
    const seed = await seedCompany()
    const assetId = await insertAsset(seed)
    const first = await writeDownDraft(seed, 300_000)
    const second = await writeDownDraft(seed, 300_000)

    await withClients(2, async ([one, two]) => {
      await one.query('BEGIN')
      await adjust(one, seed, assetId, first, 300_000, 700_000)

      const { rows } = await two.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      const pending = adjust(two, seed, assetId, second, 300_000, 700_000).then(
        () => null,
        (error: unknown) => error,
      )
      await waitUntilBlockedOnLock(rows[0].pid, pending)
      await one.query('COMMIT')

      expect(await pending).toMatchObject({ code: 'PT409', message: 'VALUE_ADJUSTMENT_ALREADY_POSTED' })
    })
    expect(await entryState(first)).toEqual({ status: 'posted', voucher_number: 1 })
    expect(await entryState(second)).toEqual({ status: 'draft', voucher_number: 0 })
    expect(await lastVoucherNumber(seed)).toBe(1)
  })

  it('posts a revised assessment: the further write-down to a lower recoverable amount', async () => {
    const seed = await seedCompany()
    const assetId = await insertAsset(seed)
    await adjust(getPool(), seed, assetId, await writeDownDraft(seed, 300_000), 300_000, 700_000)

    const revised = await writeDownDraft(seed, 100_000)
    await adjust(getPool(), seed, assetId, revised, 100_000, 600_000)
    expect(await entryState(revised)).toMatchObject({ status: 'posted' })
  })

  it('a stornoed write-down is not counted: the same assessment posts again', async () => {
    const seed = await seedCompany()
    const assetId = await insertAsset(seed)
    const first = await writeDownDraft(seed, 300_000)
    await adjust(getPool(), seed, assetId, first, 300_000, 700_000)
    await storno(seed, first)

    const again = await writeDownDraft(seed, 300_000)
    await adjust(getPool(), seed, assetId, again, 300_000, 700_000)
    expect(await entryState(again)).toMatchObject({ status: 'posted' })
  })

  it('refuses one drafted before another posted, whatever recoverable amount it states', async () => {
    const seed = await seedCompany()
    const assetId = await insertAsset(seed)
    // Planned from 1 000 000 kr, like the first: drafted before the first posts.
    const stale = await writeDownDraft(seed, 350_000)
    await adjust(getPool(), seed, assetId, await writeDownDraft(seed, 300_000), 300_000, 700_000)

    expect(await refusal(adjust(getPool(), seed, assetId, stale, 350_000, 650_000))).toEqual({
      code: 'PT409',
      message: 'VALUE_ADJUSTMENT_ALREADY_POSTED',
    })
    expect(await entryState(stale)).toEqual({ status: 'draft', voucher_number: 0 })
  })

  it('posts a write-down again after its reversal on the same balansdag', async () => {
    const seed = await seedCompany()
    const assetId = await insertAsset(seed)
    await adjust(getPool(), seed, assetId, await writeDownDraft(seed, 300_000), 300_000, 700_000)
    await adjust(
      getPool(),
      seed,
      assetId,
      await writeDownDraft(seed, 300_000, 'impairment_reversal'),
      300_000,
      1_000_000,
      'impairment_reversal',
    )

    const again = await writeDownDraft(seed, 300_000)
    await adjust(getPool(), seed, assetId, again, 300_000, 700_000)
    expect(await entryState(again)).toMatchObject({ status: 'posted' })
  })

  it('posts the same assessment again once an earlier write-down of the day is stornoed: the carrying amount moved', async () => {
    const seed = await seedCompany()
    const assetId = await insertAsset(seed)
    const first = await writeDownDraft(seed, 300_000)
    await adjust(getPool(), seed, assetId, first, 300_000, 700_000)
    await adjust(getPool(), seed, assetId, await writeDownDraft(seed, 100_000), 100_000, 600_000)
    await storno(seed, first)

    // Carried at 900 000 kr now: down to 600 000 kr again is 300 000 kr.
    const again = await writeDownDraft(seed, 300_000)
    await adjust(getPool(), seed, assetId, again, 300_000, 600_000)
    expect(await entryState(again)).toMatchObject({ status: 'posted' })
  })

  it('posts a write-down equal to the latest after an earlier one is stornoed: the carrying amount moved back', async () => {
    const seed = await seedCompany()
    const assetId = await insertAsset(seed)
    const first = await writeDownDraft(seed, 150_000)
    await adjust(getPool(), seed, assetId, first, 150_000, 850_000)
    await adjust(getPool(), seed, assetId, await writeDownDraft(seed, 150_000), 150_000, 700_000)
    await storno(seed, first)

    // Carried at 850 000 kr now: down to 700 000 kr is 150 000 kr, the same plan as the latest.
    const again = await writeDownDraft(seed, 150_000)
    await adjust(getPool(), seed, assetId, again, 150_000, 700_000)
    expect(await entryState(again)).toMatchObject({ status: 'posted' })
  })
})
