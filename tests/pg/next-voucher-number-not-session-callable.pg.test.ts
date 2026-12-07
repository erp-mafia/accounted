import { describe, expect, it } from 'vitest'
import { getPool, runAsServiceRole, withUserContext } from './setup'
import {
  insertAuthUser,
  insertBalancedLines,
  insertCompanyMember,
  insertDraftJournalEntry,
  seedCompany,
} from './fixtures'

/**
 * 20261207053000_revoke_next_voucher_number_from_authenticated.sql
 *
 * next_voucher_number advances a company's voucher sequence and hands back the
 * number without writing a verifikat. commit_journal_entry draws the number in
 * the same transaction as the post, and nothing in the app calls the helper,
 * while voucher_sequences refuses direct writes (guard_voucher_sequence_writer).
 * As long as `authenticated` kept EXECUTE, a member's own session could take
 * numbers that no verifikat ever carries: a gap in the series that needs a
 * written explanation (BFNAR 2013:2). reserve_voucher_range lost EXECUTE for
 * the same reason (20261011125200).
 */

async function sequenceLastNumber(companyId: string, fiscalPeriodId: string): Promise<number | null> {
  const { rows } = await getPool().query<{ last_number: number }>(
    `SELECT last_number FROM public.voucher_sequences
      WHERE company_id = $1 AND fiscal_period_id = $2 AND voucher_series = 'A'`,
    [companyId, fiscalPeriodId],
  )
  return rows[0]?.last_number ?? null
}

describe('next_voucher_number from a session (pg)', () => {
  it('refuses the owner, an admin and a member of the company', async () => {
    const { userId: owner, companyId, fiscalPeriodId } = await seedCompany()
    const admin = await insertAuthUser()
    await insertCompanyMember({ companyId, userId: admin, role: 'admin' })
    const member = await insertAuthUser()
    await insertCompanyMember({ companyId, userId: member, role: 'member' })

    for (const userId of [owner, admin, member]) {
      await expect(
        withUserContext(userId, (c) =>
          c.query(`SELECT public.next_voucher_number($1, $2, 'A') AS n`, [companyId, fiscalPeriodId]),
        ),
      ).rejects.toMatchObject({ code: '42501' })
    }
    expect(await sequenceLastNumber(companyId, fiscalPeriodId)).toBeNull()
  })

  it('stays callable for the service role', async () => {
    const { companyId, fiscalPeriodId } = await seedCompany()
    const n = await runAsServiceRole(async (c) => {
      const { rows } = await c.query<{ n: number }>(
        `SELECT public.next_voucher_number($1, $2, 'A') AS n`,
        [companyId, fiscalPeriodId],
      )
      return rows[0]!.n
    })
    expect(n).toBe(1)
  })

  it('leaves posting whole: the owner commits a draft and it takes the next number', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const entryId = await insertDraftJournalEntry({ userId, companyId, fiscalPeriodId, entryDate: '2026-03-15' })
    await insertBalancedLines(entryId)

    const voucherNumber = await withUserContext(userId, async (c) => {
      const { rows } = await c.query<{ voucher_number: number }>(
        `SELECT * FROM public.commit_journal_entry($1, $2)`,
        [companyId, entryId],
      )
      return rows[0]!.voucher_number
    })
    expect(voucherNumber).toBe(1)
  })

  it('grants EXECUTE to service_role only', async () => {
    const { rows } = await getPool().query<{ anon_can: boolean; auth_can: boolean; service_can: boolean }>(
      `SELECT has_function_privilege('anon', 'public.next_voucher_number(uuid,uuid,text)', 'EXECUTE') AS anon_can,
              has_function_privilege('authenticated', 'public.next_voucher_number(uuid,uuid,text)', 'EXECUTE') AS auth_can,
              has_function_privilege('service_role', 'public.next_voucher_number(uuid,uuid,text)', 'EXECUTE') AS service_can`,
    )
    expect(rows[0]).toEqual({ anon_can: false, auth_can: false, service_can: true })
  })
})
