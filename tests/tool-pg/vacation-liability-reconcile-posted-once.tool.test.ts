/**
 * A semesterlöneskuld reconcile is posted once, also when two requests post
 * it at once: a double click on Bokför, two tabs, the dashboard and an agent.
 * Stäm av semesterlöneskuld reads what 2920 and 2940 hold, computes the
 * difference to the liability and posts it, in requests of their own. Before
 * refuse_second_vacation_liability_reconcile (migration 20261221200000) two
 * requests that read the books before either posted each posted the
 * difference, so 2920 moved twice and stood wrong until the next reconcile.
 * Now each names what it was computed from (source_id: the reconcile
 * verifikat the company held), and the second is refused where it posts,
 * with nothing posted and no voucher number drawn. A reconcile computed after
 * another was posted names another source and posts.
 *
 * Over a real PostgREST and Postgres.
 */
import { randomUUID } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const route = vi.hoisted(() => ({
  clients: new Map<string, unknown>(),
  userId: '',
  companyId: '',
}))

vi.mock('@/lib/api/with-route-context', async () => {
  const { createLogger } = await import('@/lib/logger')
  return {
    withRouteContext:
      (_operation: string, handler: (request: Request, ctx: unknown, params: unknown) => Promise<Response>) =>
      (request: Request, params: unknown) =>
        handler(
          request,
          {
            user: { id: route.userId },
            userId: route.userId,
            supabase: route.clients.get(request.headers.get('x-client') ?? ''),
            companyId: route.companyId,
            log: createLogger('vacation-liability-reconcile-posted-once'),
            requestId: 'req-vacation-reconcile',
          },
          params,
        ),
  }
})

import { POST } from '@/app/api/salary/vacation-liability/reconcile/route'
import { whenInitialized } from '@/lib/initialized'
import { insertFiscalPeriod, seedCompany } from '@/tests/pg/fixtures'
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

interface Company {
  userId: string
  companyId: string
  year: string
}

let voucherNumber = 0

/** A verifikat as it stands in the ledger, written directly. */
async function book(company: Company, lines: Array<[string, number, number]>, entryDate: string): Promise<void> {
  const id = randomUUID()
  const connection = await getPool().connect()
  try {
    await connection.query('BEGIN')
    await connection.query(
      `INSERT INTO public.journal_entries
         (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series, entry_date, description, source_type, status)
       VALUES ($1, $2, $3, $4, $5, 'A', $6, 'Semesterlöneskuld enligt tidigare system', 'manual', 'posted')`,
      [id, company.userId, company.companyId, company.year, (voucherNumber += 1), entryDate],
    )
    for (const [account, debit, credit] of lines) {
      await connection.query(
        `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount)
         VALUES ($1, $2, $3, $4)`,
        [id, account, debit, credit],
      )
    }
    await connection.query('COMMIT')
  } catch (error) {
    await connection.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    connection.release()
  }
}

/**
 * A company with no employee whose 2920 holds 10 000 kr and 2940 3 142 kr:
 * the computed liability is nil, so a reconcile books both back to zero.
 */
async function company(): Promise<Company> {
  const seed = await seedCompany()
  const year = await insertFiscalPeriod({
    userId: seed.userId,
    companyId: seed.companyId,
    periodStart: '2025-01-01',
    periodEnd: '2025-12-31',
    name: '2025',
  })
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, company_name, entity_type)
     VALUES ($1, $2, 'Semester AB', 'aktiebolag')`,
    [seed.userId, seed.companyId],
  )
  const company = { userId: seed.userId, companyId: seed.companyId, year }
  voucherNumber = 0
  await book(company, [['7290', 10_000, 0], ['2920', 0, 10_000], ['7519', 3_142, 0], ['2940', 0, 3_142]], '2025-03-31')
  return company
}

/** What 2920 and 2940 hold (credit positive), from verifikat that stand. */
async function liability(company: Company) {
  const { rows } = await getPool().query<{ account_number: string; balance: string }>(
    `SELECT l.account_number, sum(l.credit_amount - l.debit_amount)::text AS balance
       FROM public.journal_entry_lines l
       JOIN public.journal_entries je ON je.id = l.journal_entry_id
      WHERE je.company_id = $1 AND je.status IN ('posted', 'reversed') AND l.account_number IN ('2920', '2940')
      GROUP BY l.account_number ORDER BY l.account_number`,
    [company.companyId],
  )
  return Object.fromEntries(rows.map((row) => [row.account_number, Number(row.balance)]))
}

/** The reconcile verifikat, in order, and every draft left behind. */
async function reconciles(company: Company) {
  const { rows } = await getPool().query<{ description: string; status: string; voucher_number: number | null }>(
    `SELECT description, status, voucher_number
       FROM public.journal_entries
      WHERE company_id = $1 AND source_type = 'salary_payment' AND status <> 'cancelled'
      ORDER BY voucher_number NULLS LAST, created_at`,
    [company.companyId],
  )
  return rows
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

async function post(company: Company, client: string, asOf: string) {
  route.userId = company.userId
  route.companyId = company.companyId
  if (!route.clients.has(client)) route.clients.set(client, createToolPgClient() as SupabaseClient)
  const response = await POST(
    new Request('http://localhost/api', {
      method: 'POST',
      headers: { 'x-client': client, 'content-type': 'application/json' },
      body: JSON.stringify({ as_of: asOf }),
    }) as never,
    {} as never,
  )
  return { status: response.status, body: (await response.json()) as { error?: { code?: string } } }
}

/**
 * Two reconciles, each held at its draft until both have read the books and
 * computed what they post: the two requests at once.
 */
async function twoAtOnce(company: Company, dates: [string, string]) {
  const held = dates.map((_, i) => {
    const write = stop()
    route.clients.set(
      `race-${i}`,
      createToolPgClient({
        beforeRequest: async (method, url) => {
          if (method === 'POST' && new URL(url).pathname === '/journal_entries') await write.wait()
        },
      }) as SupabaseClient,
    )
    return write
  })
  const runs = held.map((_, i) => settle(post(company, `race-${i}`, dates[i]!)))
  await Promise.all(
    held.map((write, i) =>
      Promise.race([
        write.reached,
        runs[i]!.then((outcome) => {
          throw new Error(`request ${i} settled before it wrote: ${JSON.stringify(outcome)}`)
        }),
      ]),
    ),
  )
  for (const write of held) write.release()
  const outcomes = await Promise.all(runs)
  return outcomes
    .map((outcome) =>
      outcome.ok
        ? outcome.value.status === 200
          ? '200'
          : `${outcome.value.status} ${outcome.value.body.error?.code}`
        : String(outcome.error),
    )
    .sort()
}

describe('a semesterlöneskuld reconcile, posted once for two requests at once', () => {
  it('the same date: one posts, the other answers 409 with nothing posted', async () => {
    const c = await company()

    expect(await twoAtOnce(c, ['2025-11-30', '2025-11-30'])).toEqual(['200', '409 VACATION_LIABILITY_RECONCILE_ALREADY_POSTED'])

    expect(await reconciles(c)).toEqual([{ description: 'Semesterlöneskuld per 2025-11-30', status: 'posted', voucher_number: 1 }])
    expect(await liability(c)).toEqual({ '2920': 0, '2940': 0 })
  })

  it('two dates: one posts, the other answers 409 with nothing posted', async () => {
    const c = await company()

    expect(await twoAtOnce(c, ['2025-10-31', '2025-11-30'])).toEqual(['200', '409 VACATION_LIABILITY_RECONCILE_ALREADY_POSTED'])

    const posted = await reconciles(c)
    expect(posted).toHaveLength(1)
    expect(posted[0]).toMatchObject({ status: 'posted', voucher_number: 1 })
    expect(await liability(c)).toEqual({ '2920': 0, '2940': 0 })
  })

  it('one computed after another was posted names another source and posts', async () => {
    const c = await company()

    expect((await post(c, 'plain', '2025-10-31')).status).toBe(200)
    // More liability booked since: the next reconcile books it back.
    await book(c, [['7290', 2_000, 0], ['2920', 0, 2_000]], '2025-11-15')
    expect((await post(c, 'plain', '2025-11-30')).status).toBe(200)

    expect(await reconciles(c)).toEqual([
      { description: 'Semesterlöneskuld per 2025-10-31', status: 'posted', voucher_number: 1 },
      { description: 'Semesterlöneskuld per 2025-11-30', status: 'posted', voucher_number: 2 },
    ])
    expect(await liability(c)).toEqual({ '2920': 0, '2940': 0 })
  })
})
