/**
 * reverseEntry against a real PostgREST when the database refuses the
 * compare-and-set that marks the original reversed for a reason other than
 * the busy company lock. Postgres cancels the statement while it waits for
 * the original's row (57014, the SQLSTATE a statement timeout raises too) and
 * rolls it back, so the original stays posted. The storno already holds its
 * number: it is cancelled again, and the answer is a retryable failure. It
 * was "already reversed", which told the person the verifikat was undone and
 * let callers count it as done.
 */
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { reverseEntry } from '@/lib/bookkeeping/engine'
import { BookkeepingDatabaseError } from '@/lib/bookkeeping/errors'
import { insertPostedJournalEntry, seedCompany } from '@/tests/pg/fixtures'
import { getClient, getPool } from '@/tests/pg/setup'
import { createToolPgClient } from '@/tests/tool-pg/client'

/** A company with a posted verifikat to undo, its accounts in the chart. */
async function companyWithPostedVerifikat() {
  const company = await seedCompany()
  for (const [number, name, type] of [
    ['1930', 'Företagskonto', 'asset'],
    ['3001', 'Försäljning', 'revenue'],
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
  const original = await insertPostedJournalEntry({ ...company, description: 'Bank row' })
  return { company, original }
}

/**
 * Holds the entry's row on its own connection and cancels the statement that
 * waits for it, which Postgres answers with 57014. Resolves once the row is
 * held; `cancelled` settles with how many statements were cancelled, after
 * the row is let go.
 */
async function cancelTheStatementWaitingFor(entryId: string) {
  const holder: PoolClient = await getClient()
  let holderPid: number
  try {
    await holder.query('BEGIN')
    await holder.query('SELECT id FROM public.journal_entries WHERE id = $1 FOR NO KEY UPDATE', [entryId])
    holderPid = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid
  } catch (error) {
    await holder.query('ROLLBACK').catch(() => {})
    holder.release()
    throw error
  }
  const cancelled = (async () => {
    try {
      for (let poll = 0; poll < 500; poll++) {
        const { rows } = await getPool().query<{ pid: number }>(
          'SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
          [holderPid],
        )
        if (rows.length > 0) {
          for (const { pid } of rows) await getPool().query('SELECT pg_cancel_backend($1)', [pid])
          return rows.length
        }
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      return 0
    } finally {
      await holder.query('ROLLBACK').catch(() => {})
      holder.release()
    }
  })()
  return { cancelled }
}

type Statement = { then: (onfulfilled?: unknown, onrejected?: (reason: unknown) => unknown) => unknown }

/**
 * The tool-pg client, except that the first compare-and-set marking
 * `original` reversed meets the held row and is cancelled by the database.
 */
function clientWhoseCompareAndSetIsCancelled(original: string) {
  const client = createToolPgClient()
  const from = client.from.bind(client)
  let armed = true
  let cancelled: Promise<number> = Promise.resolve(0)
  ;(client as unknown as { from: (table: string) => unknown }).from = (table: string) => {
    const builder = from(table) as unknown as Record<'update', (...args: unknown[]) => unknown>
    if (table !== 'journal_entries') return builder
    const send = builder.update.bind(builder)
    builder.update = (...args: unknown[]) => {
      const statement = send(...args) as Statement
      if (armed && (args[0] as { status?: string } | undefined)?.status === 'reversed') {
        armed = false
        const then = statement.then.bind(statement)
        // A hold that cannot be taken rejects the statement instead of leaving it unanswered.
        statement.then = (onfulfilled, onrejected) =>
          cancelTheStatementWaitingFor(original).then((held) => {
            cancelled = held.cancelled
            return then(onfulfilled, onrejected)
          }, onrejected)
      }
      return statement
    }
    return builder
  }
  return { client: client as SupabaseClient, cancelled: () => cancelled }
}

async function entriesOf(companyId: string) {
  const { rows } = await getPool().query<{ id: string; status: string; voucher_number: number; reversed_by_id: string | null }>(
    `SELECT id, status, voucher_number, reversed_by_id FROM public.journal_entries WHERE company_id = $1 ORDER BY voucher_number`,
    [companyId],
  )
  return rows
}

describe('reverseEntry when the database refuses its compare-and-set (real PostgREST)', () => {
  it('answers a retryable failure with its storno cancelled again, and the same storno then goes through', async () => {
    const { company, original } = await companyWithPostedVerifikat()
    const { client, cancelled } = clientWhoseCompareAndSetIsCancelled(original)

    const failure = await reverseEntry(client, company.companyId, company.userId, original).catch((error: unknown) => error)

    expect(await cancelled()).toBe(1)
    expect(failure).toBeInstanceOf(BookkeepingDatabaseError)
    expect(failure).toMatchObject({ code: 'BOOKKEEPING_DATABASE_ERROR', operation: 'mark_original_reversed', pgCode: '57014' })
    // Nothing reversed the original. The storno keeps the number it drew, cancelled.
    const entries = await entriesOf(company.companyId)
    expect(entries.find((e) => e.id === original)).toMatchObject({ status: 'posted', reversed_by_id: null })
    expect(entries.filter((e) => e.id !== original)).toEqual([
      expect.objectContaining({ status: 'cancelled', voucher_number: expect.any(Number) }),
    ])
    expect(entries.find((e) => e.id !== original)!.voucher_number).toBeGreaterThan(0)

    const storno = await reverseEntry(createToolPgClient() as SupabaseClient, company.companyId, company.userId, original)

    expect(storno).toMatchObject({ status: 'posted', reverses_id: original })
    expect((await entriesOf(company.companyId)).find((e) => e.id === original)).toMatchObject({
      status: 'reversed',
      reversed_by_id: storno.id,
    })
  })
})
