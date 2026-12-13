/**
 * The storno and the rättelse of a verifikat with more lines than one
 * PostgREST answer holds.
 *
 * max-rows cuts an embedded list as it cuts a response, and says nothing. The
 * engine built its storno from such an embed, so a verifikat of balanced
 * pairs was reversed by its first 1 000 lines only: the storno balanced,
 * posted, and the original was marked reversed with the rest still standing.
 *
 * The stack these tests run on has a max-rows of 100 000, so the client here
 * cuts the embed itself, as production's 1 000 does.
 */
import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { reverseEntry } from '@/lib/bookkeeping/engine'
import { correctEntry, recordateEntry } from '@/lib/core/bookkeeping/storno-service'
import { insertDraftJournalEntry, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { POSTGREST_MAX_ROWS } from '@/tests/helpers'
import { createToolPgClient } from '@/tests/tool-pg/client'

const PAIRS = 1_250

/** A company with a posted verifikat of PAIRS balanced pairs: 1930 debit, 3001 credit. */
async function companyWithLargeVerifikat() {
  const company = await seedCompany()
  for (const [number, name, type] of [
    ['1930', 'Företagskonto', 'asset'],
    ['3001', 'Försäljning', 'revenue'],
    ['3002', 'Försäljning 2', 'revenue'],
  ] as const) {
    await getPool().query(
      `INSERT INTO public.chart_of_accounts
         (user_id, company_id, account_number, account_name, account_class,
          account_group, account_type, normal_balance, plan_type, is_system_account)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'full_bas', false)`,
      [company.userId, company.companyId, number, name, Number(number[0]), number.slice(0, 2), type,
        type === 'asset' ? 'debit' : 'credit'],
    )
  }
  const original = await insertDraftJournalEntry(company)
  await getPool().query(
    `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount, sort_order)
     SELECT $1, CASE WHEN i % 2 = 0 THEN '1930' ELSE '3001' END,
            CASE WHEN i % 2 = 0 THEN 10 ELSE 0 END, CASE WHEN i % 2 = 0 THEN 0 ELSE 10 END, i
     FROM generate_series(0, $2::int - 1) i`,
    [original, PAIRS * 2],
  )
  await getPool().query('SELECT * FROM public.commit_journal_entry($1, $2)', [company.companyId, original])
  return { ...company, original }
}

/** The tool-pg client with production's max-rows on an embedded `lines` list. */
function cappedClient(): SupabaseClient {
  const cap = <T,>(body: T): T => {
    for (const row of Array.isArray(body) ? body : [body]) {
      const lines = (row as { lines?: unknown[] } | null)?.lines
      if (Array.isArray(lines)) (row as { lines: unknown[] }).lines = lines.slice(0, POSTGREST_MAX_ROWS)
    }
    return body
  }
  const client = createToolPgClient()
  const from = client.from.bind(client)
  ;(client as unknown as { from: (table: string) => unknown }).from = (table: string) => {
    const builder = from(table)
    if (table !== 'journal_entries') return builder
    const select = builder.select.bind(builder) as (...args: unknown[]) => { then: (...args: unknown[]) => unknown }
    ;(builder as unknown as { select: unknown }).select = (...args: unknown[]) => {
      const query = select(...args)
      const then = query.then.bind(query)
      query.then = (resolve: unknown, reject: unknown) =>
        then((result: { data: unknown }) => (resolve as (r: unknown) => unknown)({ ...result, data: cap(result.data) }), reject)
      return query
    }
    return builder
  }
  return client as SupabaseClient
}

/** Net per account over everything posted or reversed: what the books say. */
async function balances(companyId: string) {
  const { rows } = await getPool().query<{ account_number: string; net: number }>(
    `SELECT l.account_number, sum(l.debit_amount - l.credit_amount)::float AS net
     FROM public.journal_entry_lines l JOIN public.journal_entries j ON j.id = l.journal_entry_id
     WHERE j.company_id = $1 AND j.status IN ('posted', 'reversed') GROUP BY 1 ORDER BY 1`,
    [companyId],
  )
  return Object.fromEntries(rows.map((r) => [r.account_number, r.net]))
}

const linesOf = async (entryId: string) =>
  (await getPool().query<{ n: number }>(
    'SELECT count(*)::int AS n FROM public.journal_entry_lines WHERE journal_entry_id = $1', [entryId])).rows[0].n

describe('a verifikat with more lines than one PostgREST answer', () => {
  it('is reversed whole', async () => {
    const { companyId, userId, original } = await companyWithLargeVerifikat()
    expect(await balances(companyId)).toEqual({ '1930': PAIRS * 10, '3001': -PAIRS * 10 })

    const storno = await reverseEntry(cappedClient(), companyId, userId, original)

    expect(await linesOf(storno.id)).toBe(PAIRS * 2)
    expect(await balances(companyId)).toEqual({ '1930': 0, '3001': 0 })
  }, 60_000)

  it('is corrected from all of its lines', async () => {
    const { companyId, userId, original } = await companyWithLargeVerifikat()

    const { reversal } = await correctEntry(cappedClient(), companyId, userId, original, [
      { account_number: '1930', debit_amount: PAIRS * 10, credit_amount: 0 },
      { account_number: '3002', debit_amount: 0, credit_amount: PAIRS * 10 },
    ])

    expect(await linesOf(reversal.id)).toBe(PAIRS * 2)
    expect(await balances(companyId)).toEqual({ '1930': PAIRS * 10, '3001': 0, '3002': -PAIRS * 10 })
  }, 60_000)

  it('is moved to another date with all of its lines', async () => {
    const { companyId, userId, original } = await companyWithLargeVerifikat()
    const { rows } = await getPool().query<{ other: string }>(
      `SELECT to_char(CASE WHEN j.entry_date = p.period_start THEN p.period_start + 1 ELSE p.period_start END, 'YYYY-MM-DD') AS other
       FROM public.journal_entries j JOIN public.fiscal_periods p ON p.id = j.fiscal_period_id WHERE j.id = $1`, [original])

    const { corrected } = await recordateEntry(cappedClient(), companyId, userId, original, rows[0].other)

    expect(await linesOf(corrected.id)).toBe(PAIRS * 2)
    expect(await balances(companyId)).toEqual({ '1930': PAIRS * 10, '3001': -PAIRS * 10 })
  }, 60_000)
})
