import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import {
  insertAuthUser,
  insertBalancedLines,
  insertCompanyMember,
  insertDraftJournalEntry,
  insertPostedJournalEntry,
  seedCompany,
  setActiveCompany,
} from '@/tests/pg/fixtures'
import { getPool, withUserContext } from '@/tests/pg/setup'

/**
 * Covers 20261211061733_journal_line_keeps_its_verifikat: an UPDATE that
 * gives a journal line to another verifikat is refused, for every role and
 * whatever state the two verifikat and their year are in; every other update
 * goes on as before.
 */

const REFUSED = /a line keeps the journal entry it was written to/

/** A company with a posted verifikat and a draft, and the posted verifikat's 3001 line. */
async function seed() {
  const { companyId, userId, fiscalPeriodId } = await seedCompany()
  await setActiveCompany(userId, companyId)
  const postedId = await insertPostedJournalEntry({ userId, companyId, fiscalPeriodId, voucherNumber: 1 })
  const draftId = await insertDraftJournalEntry({ userId, companyId, fiscalPeriodId })
  await insertBalancedLines(draftId)
  return { companyId, userId, fiscalPeriodId, postedId, draftId, lineId: await lineOn(postedId, '3001') }
}

async function lineOn(entryId: string, account: string): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `SELECT id FROM public.journal_entry_lines WHERE journal_entry_id = $1 AND account_number = $2`,
    [entryId, account],
  )
  return rows[0].id
}

const move = (client: Pick<PoolClient, 'query'>, lineId: string, entryId: string) =>
  client.query(`UPDATE public.journal_entry_lines SET journal_entry_id = $1 WHERE id = $2`, [entryId, lineId])

describe('a journal line keeps its verifikat', () => {
  it.each(['owner', 'admin', 'member'] as const)('a posted line is not moved to a draft by the %s', async (role) => {
    const { companyId, draftId, lineId } = await seed()
    const userId = await insertAuthUser()
    await insertCompanyMember({ companyId, userId, role })
    await setActiveCompany(userId, companyId)

    await expect(withUserContext(userId, (client) => move(client, lineId, draftId))).rejects.toThrow(REFUSED)
  })

  it('nor in a locked or a closed year', async () => {
    const { userId, fiscalPeriodId, draftId, lineId } = await seed()
    await getPool().query(`UPDATE public.fiscal_periods SET locked_at = now() WHERE id = $1`, [fiscalPeriodId])
    await expect(withUserContext(userId, (client) => move(client, lineId, draftId))).rejects.toThrow(REFUSED)
    await getPool().query(`UPDATE public.fiscal_periods SET is_closed = true, closed_at = now() WHERE id = $1`, [fiscalPeriodId])
    await expect(withUserContext(userId, (client) => move(client, lineId, draftId))).rejects.toThrow(REFUSED)
  })

  it('nor through an upsert that names the line', async () => {
    const { userId, draftId, lineId } = await seed()
    await expect(
      withUserContext(userId, (client) =>
        client.query(
          `INSERT INTO public.journal_entry_lines (id, journal_entry_id, account_number, debit_amount, credit_amount)
           VALUES ($1, $2, '3001', 0, 1000)
           ON CONFLICT (id) DO UPDATE SET journal_entry_id = EXCLUDED.journal_entry_id`,
          [lineId, draftId],
        ),
      ),
    ).rejects.toThrow(REFUSED)
  })

  it('nor a draft\'s line to another draft, or by the service role or the database\'s owner', async () => {
    const { companyId, userId, fiscalPeriodId, draftId, lineId } = await seed()
    const otherDraftId = await insertDraftJournalEntry({ companyId, userId, fiscalPeriodId })
    const draftLineId = await lineOn(draftId, '1930')
    await expect(withUserContext(userId, (client) => move(client, draftLineId, otherDraftId))).rejects.toThrow(REFUSED)

    for (const role of ['service_role', 'postgres']) {
      const client = await getPool().connect()
      try {
        await client.query('BEGIN')
        await client.query(`SELECT set_config('gnubok.allow_delete', 'true', true)`)
        await client.query(`SET LOCAL ROLE ${role}`)
        await expect(move(client, lineId, draftId)).rejects.toThrow(REFUSED)
      } finally {
        await client.query('ROLLBACK').catch(() => {})
        client.release()
      }
    }
  })

  it('and stays where it was', async () => {
    const { postedId, draftId, lineId, userId } = await seed()
    await withUserContext(userId, (client) => move(client, lineId, draftId)).catch(() => {})
    await move(getPool(), lineId, draftId).catch(() => {})
    const { rows } = await getPool().query(
      `SELECT journal_entry_id, sum(debit_amount)::float8 AS debit, sum(credit_amount)::float8 AS credit
         FROM public.journal_entry_lines WHERE journal_entry_id = ANY ($1) GROUP BY 1`,
      [[postedId, draftId]],
    )
    expect(rows).toHaveLength(2)
    for (const row of rows) expect(row).toMatchObject({ debit: 1000, credit: 1000 })
  })

  it('a draft\'s line is edited as before, also by an update that names the verifikat it is on', async () => {
    const { userId, draftId } = await seed()
    const draftLineId = await lineOn(draftId, '3001')
    const changed = await withUserContext(userId, async (client) => {
      const { rows } = await client.query(
        `UPDATE public.journal_entry_lines SET journal_entry_id = $1, line_description = 'Ny text' WHERE id = $2 RETURNING line_description`,
        [draftId, draftLineId],
      )
      return rows
    })
    expect(changed).toEqual([{ line_description: 'Ny text' }])
  })
})
