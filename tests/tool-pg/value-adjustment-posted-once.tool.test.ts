/**
 * A nedskrivning is posted once, also when two requests post it at once: a
 * double click, two tabs, the app beside the API. postValueAdjustment plans
 * the write-down from the asset's carrying amount as it reads it and then
 * posts it through commit_asset_value_adjustment, in requests of their own.
 * Before refuse_second_value_adjustment (migration 20261221150200) both
 * requests planned from the same carrying amount and each posted the full
 * write-down: land at 1 000 000 kr written down to a recoverable amount of
 * 700 000 kr ended at 400 000 kr, and two assessments at once wrote down
 * both. Now the second is refused, with nothing posted and no voucher number
 * drawn, and a revised assessment made after the first still posts.
 *
 * Over a real PostgREST and Postgres.
 */
import { randomUUID } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { postValueAdjustment } from '@/lib/bokslut/assets/value-adjustment-service'
import { AssetValueAdjustmentBlockedError } from '@/lib/bookkeeping/errors'
import { whenInitialized } from '@/lib/initialized'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const previousPostingEvents = process.env.POSTING_EVENTS

beforeAll(async () => {
  // As production posts: every verifikat linked to the business event it books.
  process.env.POSTING_EVENTS = 'strict'
  await whenInitialized()
}, 180_000)

afterAll(() => {
  if (previousPostingEvents === undefined) delete process.env.POSTING_EVENTS
  else process.env.POSTING_EVENTS = previousPostingEvents
})

type Seed = Awaited<ReturnType<typeof seedCompany>>

/** Land bought this year for 1 000 000 kr: never depreciated, carried at cost. */
async function land(seed: Seed): Promise<string> {
  const assetId = randomUUID()
  await getPool().query(
    `INSERT INTO public.assets (id, user_id, company_id, name, category, acquisition_date, acquisition_cost,
       salvage_value, useful_life_months, depreciation_method, bas_asset_account, bas_accumulated_account, bas_expense_account)
     VALUES ($1, $2, $3, 'Tomt', 'land', '2026-01-01', 1000000, 0, 0, 'linear', '1130', '1118', '7820')`,
    [assetId, seed.userId, seed.companyId],
  )
  return assetId
}

function writeDown(client: SupabaseClient, seed: Seed, assetId: string, recoverable: number) {
  return postValueAdjustment(client, seed.companyId, seed.userId, assetId, {
    kind: 'impairment',
    fiscal_period_id: seed.fiscalPeriodId,
    recoverable_amount: recoverable,
    reason: 'Marknadsvärdet har sjunkit efter detaljplaneändring',
  })
}

/** The write-downs posted for the asset, and the drafts left behind. */
async function adjustments(seed: Seed, assetId: string) {
  const { rows } = await getPool().query<{ kind: string; amount: number; status: string; voucher_number: number }>(
    `SELECT v.kind, v.amount::float8 AS amount, je.status, je.voucher_number
       FROM public.asset_value_adjustments v
       JOIN public.journal_entries je ON je.id = v.journal_entry_id
      WHERE v.asset_id = $1
      ORDER BY je.voucher_number`,
    [assetId],
  )
  const { rows: drafts } = await getPool().query<{ n: number }>(
    `SELECT count(*)::int AS n FROM public.journal_entries WHERE company_id = $1 AND status = 'draft'`,
    [seed.companyId],
  )
  return { rows, drafts: drafts[0]!.n }
}

function stop() {
  let reach!: () => void
  const reached = new Promise<void>((resolve) => {
    reach = resolve
  })
  let release!: () => void
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  let passed = false
  return {
    reached,
    release,
    wait: async () => {
      if (passed) return
      passed = true
      reach()
      await released
    },
  }
}

function settle<T>(promise: Promise<T>) {
  return promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  )
}

describe('a nedskrivning, posted once for two requests at once', () => {
  it.each([
    ['the same assessment', 700_000, 700_000],
    ['two assessments', 700_000, 650_000],
  ])('%s, both planned from the same carrying amount: one posts, the other is refused with nothing posted', async (_name, firstRecoverable, secondRecoverable) => {
    const seed = await seedCompany()
    const assetId = await land(seed)
    const recoverable = [firstRecoverable, secondRecoverable]

    // Each held at its first write until both have planned the write-down,
    // and at its commit until both drafts exist: the two at once.
    const drafted = [0, 1].map(() => {
      let fire!: () => void
      const fired = new Promise<void>((resolve) => {
        fire = resolve
      })
      return { fired, fire }
    })
    const held = [0, 1].map((i) => {
      const write = stop()
      const client = createToolPgClient({
        beforeRequest: async (method, url) => {
          const { pathname } = new URL(url)
          if (method === 'POST' && pathname === '/journal_entries') await write.wait()
          if (pathname === '/rpc/commit_asset_value_adjustment') await Promise.all(drafted.map((d) => d.fired))
        },
        afterResponse: async (method, url) => {
          if (method === 'POST' && new URL(url).pathname === '/journal_entries') drafted[i]!.fire()
        },
      }) as SupabaseClient
      return { client, write }
    })
    const runs = held.map(({ client }, i) =>
      settle(writeDown(client, seed, assetId, recoverable[i]!)).then((outcome) => {
        drafted[i]!.fire()
        return outcome
      }),
    )
    await Promise.all(
      held.map(({ write }, i) =>
        Promise.race([
          write.reached,
          runs[i]!.then((outcome) => {
            throw new Error(`request ${i} settled before it wrote: ${JSON.stringify(outcome)}`)
          }),
        ]),
      ),
    )
    for (const { write } of held) write.release()
    const outcomes = await Promise.all(runs)

    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1)
    const refused = outcomes.find((outcome) => !outcome.ok)
    expect(refused?.ok === false && refused.error).toBeInstanceOf(AssetValueAdjustmentBlockedError)
    expect(refused?.ok === false && (refused.error as AssetValueAdjustmentBlockedError).reason).toBe('already_posted')
    const posted = await adjustments(seed, assetId)
    expect(posted.rows).toHaveLength(1)
    expect(posted.rows[0]).toMatchObject({ kind: 'impairment', status: 'posted', voucher_number: 1 })
    expect(posted.drafts).toBe(0)
  })

  it('a revised assessment after it posts: the further write-down to the new recoverable amount', async () => {
    const seed = await seedCompany()
    const assetId = await land(seed)
    const client = createToolPgClient() as SupabaseClient

    await writeDown(client, seed, assetId, 700_000)
    await writeDown(client, seed, assetId, 600_000)

    expect((await adjustments(seed, assetId)).rows.map((row) => [row.status, row.amount])).toEqual([
      ['posted', 300_000],
      ['posted', 100_000],
    ])
  })
})
