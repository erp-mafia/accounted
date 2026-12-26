import type { PoolClient } from 'pg'
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { seedCompany } from './fixtures'
import { withUserContext } from './setup'

/**
 * Covers 20261226144000_delete_last_voucher_below_cancelled.
 *
 * A verifikat posted and then cancelled keeps its number, so the one below it
 * is not the last of the series. Deleting that one stepped the series back
 * onto the cancelled number, and every later booking was refused on
 * uq_journal_entries_voucher_number.
 */

type Company = Awaited<ReturnType<typeof seedCompany>>

async function draft(client: PoolClient, c: Company): Promise<string> {
  const id = randomUUID()
  await client.query(
    `INSERT INTO public.journal_entries
       (id, user_id, company_id, fiscal_period_id, voucher_series, voucher_number, entry_date, description, source_type, status)
     VALUES ($1, $2, $3, $4, 'A', 0, '2026-04-10', 'Test', 'manual', 'draft')`,
    [id, c.userId, c.companyId, c.fiscalPeriodId],
  )
  await client.query(
    `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount, sort_order)
     VALUES ($1, '1930', 100, 0, 0), ($1, '3001', 0, 100, 1)`,
    [id],
  )
  return id
}

/** Posts a new verifikat through commit_journal_entry: its id and the number the series gave it. */
async function post(client: PoolClient, c: Company): Promise<{ id: string; number: number }> {
  const id = await draft(client, c)
  const { rows } = await client.query<{ voucher_number: number }>(
    'SELECT voucher_number FROM public.commit_journal_entry($1::uuid, $2::uuid)',
    [c.companyId, id],
  )
  return { id, number: rows[0]!.voucher_number }
}

/** The clean-up after a booking whose next step failed: posted, then cancelled, with its number kept. */
async function postAndCancel(client: PoolClient, c: Company): Promise<number> {
  const { id, number } = await post(client, c)
  await client.query(`SELECT public.cancel_orphaned_entry($1::uuid, $2::uuid, NULL, 'test')`, [c.companyId, id])
  const { rows } = await client.query<{ status: string; voucher_number: number }>(
    'SELECT status, voucher_number FROM public.journal_entries WHERE id = $1',
    [id],
  )
  expect(rows[0]).toEqual({ status: 'cancelled', voucher_number: number })
  return number
}

/** delete_last_voucher on a savepoint, so a refusal leaves the transaction usable: what it answers, or its refusal. */
async function remove(client: PoolClient, c: Company, entryId: string): Promise<{ deleted?: true; refusal?: string }> {
  await client.query('SAVEPOINT remove')
  try {
    await client.query('SELECT public.delete_last_voucher($1::uuid, $2::uuid)', [c.companyId, entryId])
    return { deleted: true }
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT remove')
    return { refusal: (err as Error).message }
  }
}

describe('delete_last_voucher in a series that holds a cancelled verifikat', () => {
  it('refuses the verifikat below a cancelled one, and the series goes on booking', async () => {
    const c = await seedCompany()
    await withUserContext(c.userId, async (client) => {
      const first = await post(client, c)
      const cancelled = await postAndCancel(client, c)
      expect([first.number, cancelled]).toEqual([1, 2])

      const { deleted, refusal } = await remove(client, c, first.id)
      expect(deleted).toBeUndefined()
      expect(refusal).toBe(
        'Kan bara radera det sista verifikatet i serien. A har nummer 1 men senaste är 2, som är avbrutet men behåller sitt nummer. Återför verifikatet med storno i stället.',
      )

      expect((await post(client, c)).number).toBe(3)
    })
  })

  it('deletes the verifikat above a cancelled one, and its number is drawn again', async () => {
    const c = await seedCompany()
    await withUserContext(c.userId, async (client) => {
      await post(client, c)
      await postAndCancel(client, c)
      const last = await post(client, c)
      expect(last.number).toBe(3)

      expect(await remove(client, c, last.id)).toEqual({ deleted: true })
      expect((await post(client, c)).number).toBe(3)
    })
  })

  it('names a posted verifikat above it as before', async () => {
    const c = await seedCompany()
    await withUserContext(c.userId, async (client) => {
      const first = await post(client, c)
      await postAndCancel(client, c)
      await post(client, c)

      expect(await remove(client, c, first.id)).toEqual({
        refusal: 'Kan bara radera det sista verifikatet i serien. A har nummer 1 men senaste är 3',
      })
    })
  })

  it('does not count a draft above it', async () => {
    const c = await seedCompany()
    await withUserContext(c.userId, async (client) => {
      const only = await post(client, c)
      await draft(client, c)

      expect(await remove(client, c, only.id)).toEqual({ deleted: true })
      expect((await post(client, c)).number).toBe(1)
    })
  })
})
