import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import {
  insertBalancedLines,
  insertCompany,
  insertCompanyMember,
  insertDraftJournalEntry,
  insertFiscalPeriod,
  insertPostedJournalEntry,
  seedCompany,
  setActiveCompany,
} from '@/tests/pg/fixtures'
import { getClient, getPool, withUserContext } from '@/tests/pg/setup'

/**
 * Covers 20261221163917_delete_voucher_if_status: a delete runs only while the
 * verifikat still has the status the person confirmed it for.
 *
 * On production's sandbox (2026-12-21) a draft open on the verifikat page was
 * posted from another tab as A76, and "Radera utkast", whose dialog said the
 * draft had never been posted, then deleted A76: delete_last_voucher deletes
 * the last posted verifikat of a series too.
 */

const DELETE_IF = 'SELECT public.delete_voucher_if_status($1::uuid, $2::uuid, $3::text) AS result'

async function statusOf(id: string): Promise<string | null> {
  const { rows } = await getPool().query<{ status: string }>('SELECT status FROM public.journal_entries WHERE id = $1', [id])
  return rows[0]?.status ?? null
}

/** A session as the user that is committed, unlike withUserContext, which rolls back. */
async function asUser(client: PoolClient, userId: string): Promise<void> {
  await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: userId, role: 'authenticated' })])
  await client.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [userId])
  await client.query('SET LOCAL ROLE authenticated')
}

describe('delete_voucher_if_status', () => {
  it('refuses a posted verifikat when the delete was confirmed for a draft, and keeps it', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const entryId = await insertPostedJournalEntry({ userId, companyId, fiscalPeriodId, voucherNumber: 1 })

    await expect(
      withUserContext(userId, (client) => client.query(DELETE_IF, [companyId, entryId, 'draft'])),
    ).rejects.toMatchObject({ code: 'PT409', message: 'JOURNAL_ENTRY_STATUS_CHANGED', detail: 'posted' })
    expect(await statusOf(entryId)).toBe('posted')
  })

  it('deletes a draft confirmed as a draft, as delete_last_voucher does', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const entryId = await insertDraftJournalEntry({ userId, companyId, fiscalPeriodId })

    const { result, left } = await withUserContext(userId, async (client) => {
      const res = await client.query<{ result: { deleted: boolean; was_draft: boolean } }>(DELETE_IF, [companyId, entryId, 'draft'])
      const after = await client.query('SELECT 1 FROM public.journal_entries WHERE id = $1', [entryId])
      return { result: res.rows[0]!.result, left: after.rowCount }
    })

    expect(result).toMatchObject({ deleted: true, was_draft: true })
    expect(left).toBe(0)
  })

  it('deletes the last posted verifikat confirmed as posted', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const entryId = await insertPostedJournalEntry({ userId, companyId, fiscalPeriodId, voucherNumber: 1 })

    const result = await withUserContext(userId, async (client) =>
      (await client.query<{ result: { deleted: boolean; was_draft?: boolean } }>(DELETE_IF, [companyId, entryId, 'posted'])).rows[0]!.result,
    )

    expect(result.deleted).toBe(true)
    expect(result.was_draft).toBeUndefined()
  })

  // The route resolves the company once; a switch to another company in a
  // second tab before the RPC runs moves the active company, which the row
  // policies follow. The status check must still see the row.
  it('refuses a posted verifikat confirmed as a draft while another company is active', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const entryId = await insertPostedJournalEntry({ userId, companyId, fiscalPeriodId, voucherNumber: 1 })
    const otherCompanyId = await insertCompany({ createdBy: userId, name: 'Andra AB' })
    await insertCompanyMember({ companyId: otherCompanyId, userId, role: 'owner' })
    await insertFiscalPeriod({ userId, companyId: otherCompanyId })
    await setActiveCompany(userId, otherCompanyId)

    await expect(
      withUserContext(userId, (client) => client.query(DELETE_IF, [companyId, entryId, 'draft'])),
    ).rejects.toMatchObject({ code: 'PT409', message: 'JOURNAL_ENTRY_STATUS_CHANGED', detail: 'posted' })
    expect(await statusOf(entryId)).toBe('posted')
  })

  it('leaves a row of another company to delete_last_voucher, which refuses it as before', async () => {
    const owner = await seedCompany()
    const entryId = await insertDraftJournalEntry({ userId: owner.userId, companyId: owner.companyId, fiscalPeriodId: owner.fiscalPeriodId })
    const stranger = await seedCompany()

    await expect(
      withUserContext(stranger.userId, (client) => client.query(DELETE_IF, [owner.companyId, entryId, 'posted'])),
    ).rejects.toThrow(/Only company owners and admins can delete vouchers/)
    expect(await statusOf(entryId)).toBe('draft')
  })

  it('waits for a posting in progress and then refuses, so the check and the delete are one step', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const entryId = await insertDraftJournalEntry({ userId, companyId, fiscalPeriodId })
    await insertBalancedLines(entryId, 640)

    const posting = await getClient()
    const deleting = await getClient()
    try {
      await posting.query('BEGIN')
      await asUser(posting, userId)
      const committed = await posting.query<{ voucher_number: number }>('SELECT * FROM public.commit_journal_entry($1, $2)', [companyId, entryId])
      expect(committed.rows[0]!.voucher_number).toBeGreaterThan(0)

      await deleting.query('BEGIN')
      await asUser(deleting, userId)
      const pid = (await deleting.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid
      const deletion = deleting.query(DELETE_IF, [companyId, entryId, 'draft']).then(
        () => null,
        (error: unknown) => error,
      )

      let waiting = false
      for (let attempt = 0; attempt < 200 && !waiting; attempt++) {
        const { rowCount } = await getPool().query(`SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'`, [pid])
        waiting = rowCount === 1
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(waiting).toBe(true)

      await posting.query('COMMIT')
      expect(await deletion).toMatchObject({ code: 'PT409', message: 'JOURNAL_ENTRY_STATUS_CHANGED', detail: 'posted' })
      await deleting.query('ROLLBACK')
      expect(await statusOf(entryId)).toBe('posted')
    } finally {
      await posting.query('ROLLBACK').catch(() => {})
      await deleting.query('ROLLBACK').catch(() => {})
      posting.release()
      deleting.release()
    }
  })
})
