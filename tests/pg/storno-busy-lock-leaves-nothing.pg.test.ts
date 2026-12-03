/**
 * A storno's writes refused under the company's busy lock leave nothing
 * behind, so the engine may try the same statement again.
 *
 * commit_journal_entry takes the company row first and holds it until it
 * commits. A storno's compare-and-set that marks the original reversed, and
 * the cleanup door that cancels a posted orphan, are status changes of a
 * posted verifikat: guard_bank_booking_context observes the company with FOR
 * SHARE NOWAIT for them and refuses at once with CASH_ACCOUNT_OPERATION_BUSY
 * while another booking of the same company is being numbered. "Ångra alla"
 * stornoes five bank rows at a time, so its undos refused each other: a
 * storno that already held its voucher number was cancelled and answered
 * "already reversed" while its original stood untouched. The engine now
 * tries the statement again (reverseEntry, correctEntry, cancelOrphanedEntry),
 * which is only right if a refused attempt changed nothing. Each statement
 * under test runs alone in its own transaction, as a PostgREST request does.
 * The storno's line insert is the same trigger as any draft's
 * (journal-line-insert-busy-leaves-nothing.pg.test.ts).
 */
import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { getClient, getPool } from './setup'
import { insertBalancedLines, insertDraftJournalEntry, insertPostedJournalEntry, seedCompany } from './fixtures'

const BUSY = { code: 'PT409', message: 'CASH_ACCOUNT_OPERATION_BUSY' }

type Company = Awaited<ReturnType<typeof seedCompany>>

/** A posted original and its posted storno, numbered by commit_journal_entry as the engine posts it. */
async function postedOriginalAndStorno(company: Company) {
  const original = await insertPostedJournalEntry({ ...company, description: 'Bank row' })
  const storno = randomUUID()
  await getPool().query(
    `INSERT INTO journal_entries
       (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series,
        entry_date, description, source_type, reverses_id, status)
     VALUES ($1, $2, $3, $4, 0, 'A', '2026-06-01', 'Makulering: Bank row', 'storno', $5, 'draft')`,
    [storno, company.userId, company.companyId, company.fiscalPeriodId, original],
  )
  await getPool().query(
    `INSERT INTO journal_entry_lines(journal_entry_id, account_number, debit_amount, credit_amount)
     VALUES ($1, '1930', 0, 1000), ($1, '3001', 1000, 0)`,
    [storno],
  )
  await getPool().query('SELECT * FROM commit_journal_entry($1, $2)', [company.companyId, storno])
  return { original, storno }
}

/**
 * One statement in its own transaction, as a PostgREST request runs it. The
 * lock timeout turns a statement that waits for the lock, instead of being
 * refused at once, into a failure rather than a hang.
 */
async function alone(sql: string, params: unknown[]) {
  const client = await getClient()
  try {
    await client.query('BEGIN')
    await client.query("SET LOCAL lock_timeout = '2s'")
    const result = await client.query(sql, params)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

/** The engine's compare-and-set, as reverseEntry sends it. */
function markReversed(original: string, storno: string) {
  return alone(
    `UPDATE journal_entries SET status = 'reversed', reversed_by_id = $2
      WHERE id = $1 AND status = 'posted' RETURNING id`,
    [original, storno],
  )
}

async function state(entryId: string) {
  const { rows } = await getPool().query(
    `SELECT status, voucher_number, reversed_by_id,
            (SELECT count(*)::int FROM journal_entry_lines l WHERE l.journal_entry_id = je.id) AS lines
       FROM journal_entries je WHERE je.id = $1`,
    [entryId],
  )
  return rows[0]
}

/** Runs `whileHeld` while another booking of the company is inside commit_journal_entry, then commits it. */
async function whileAnotherBookingIsNumbered(company: Company, whileHeld: () => Promise<void>) {
  const other = await insertDraftJournalEntry(company)
  await insertBalancedLines(other)
  const holder: PoolClient = await getClient()
  try {
    await holder.query('BEGIN')
    await holder.query("SET LOCAL lock_timeout = '3s'")
    await holder.query('SELECT * FROM commit_journal_entry($1, $2)', [company.companyId, other])
    await whileHeld()
    await holder.query('COMMIT')
  } catch (error) {
    await holder.query('ROLLBACK')
    throw error
  } finally {
    holder.release()
  }
  expect((await state(other)).status).toBe('posted')
}

describe('a storno under the busy company lock', () => {
  it('the compare-and-set is refused without a change while another booking is numbered, and goes through after', async () => {
    const company = await seedCompany()
    const { original, storno } = await postedOriginalAndStorno(company)
    const stornoBefore = await state(storno)
    expect(stornoBefore).toMatchObject({ status: 'posted', lines: 2 })

    await whileAnotherBookingIsNumbered(company, async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        await expect(markReversed(original, storno)).rejects.toMatchObject(BUSY)
        expect(await state(original)).toMatchObject({ status: 'posted', reversed_by_id: null })
        expect(await state(storno)).toEqual(stornoBefore)
      }
    })

    // The very same statement now lands, once, and the storno keeps its number.
    const { rows } = await markReversed(original, storno)
    expect(rows).toEqual([{ id: original }])
    expect(await state(original)).toMatchObject({ status: 'reversed', reversed_by_id: storno })
    expect(await state(storno)).toEqual(stornoBefore)
  })

  it('the cleanup door is refused without a change while another booking is numbered, and cancels after', async () => {
    const company = await seedCompany()
    const { storno } = await postedOriginalAndStorno(company)
    const cancel = () =>
      alone('SELECT cancel_orphaned_entry($1, $2, $3, NULL)', [company.companyId, storno, company.userId])
    const before = await state(storno)
    expect(before).toMatchObject({ status: 'posted', lines: 2 })
    expect(before.voucher_number).toBeGreaterThan(0)

    await whileAnotherBookingIsNumbered(company, async () => {
      await expect(cancel()).rejects.toMatchObject(BUSY)
      expect(await state(storno)).toEqual(before)
    })

    await cancel()
    // Cancelled with its number and its lines kept: the record of how the number was used.
    expect(await state(storno)).toEqual({ ...before, status: 'cancelled' })
  })

  it('does not refuse a storno of another company', async () => {
    const company = await seedCompany()
    const elsewhere = await seedCompany()
    const { original, storno } = await postedOriginalAndStorno(elsewhere)

    await whileAnotherBookingIsNumbered(company, async () => {
      const { rows } = await markReversed(original, storno)
      expect(rows).toEqual([{ id: original }])
    })
  })
})
