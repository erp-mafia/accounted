import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { foreignKeyRefusal } from '@/lib/errors/foreign-key-refusal'
import { getPool, withUserContext } from '@/tests/pg/setup'
import { insertPostedJournalEntry, seedCompany } from '@/tests/pg/fixtures'

/**
 * delete_last_voucher on a verifikat a periodisering points at, with the
 * error as the database raises it: both foreign keys
 * (20260623120000_accrual_schedules.sql) refuse the delete, and
 * lib/errors/foreign-key-refusal.ts knows each by its constraint name, so a
 * renamed key would leave the person with the generic sentence. The plan here
 * is one set up by hand (source_kind 'manual'), which names no invoice: the
 * answer must hold for it too.
 */

type Company = { userId: string; companyId: string; fiscalPeriodId: string }

function verifikat(w: Company, sourceType: string): Promise<string> {
  return insertPostedJournalEntry({
    ...w,
    entryDate: '2026-03-15',
    sourceType,
    lines: [
      { accountNumber: '1730', debitAmount: 12000, creditAmount: 0 },
      { accountNumber: '1930', debitAmount: 0, creditAmount: 12000 },
    ],
  })
}

async function manualPlan(w: Company, originId: string | null): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.accrual_schedules
       (id, user_id, company_id, direction, source_kind, origin_journal_entry_id,
        balance_account, target_account, total_amount, period_start, period_end, months)
     VALUES ($1, $2, $3, 'expense', 'manual', $4, '1730', '6310', 12000, '2026-01-01', '2026-12-31', 12)`,
    [id, w.userId, w.companyId, originId],
  )
  return id
}

/** What supabase-js hands the route when the owner deletes the verifikat, or null when it went through. */
async function refusedDelete(w: Company, entryId: string) {
  try {
    await withUserContext(w.userId, (client) =>
      client.query(`SELECT public.delete_last_voucher($1::uuid, $2::uuid)`, [w.companyId, entryId]),
    )
    return null
  } catch (err) {
    const { code, message } = err as { code: string; message: string }
    return { code, message }
  }
}

describe('delete_last_voucher and a periodisering (pg-real)', () => {
  it('refuses the verifikat a plan set up by hand starts from, and names the storno', async () => {
    const w = await seedCompany()
    const entryId = await verifikat(w, 'manual')
    await manualPlan(w, entryId)

    const error = await refusedDelete(w, entryId)

    expect(foreignKeyRefusal(error)).toMatchObject({
      code: 'JOURNAL_ENTRY_DELETE_BLOCKED_BY_REGISTER',
      register: 'accrual_origin',
    })
    expect(getErrorMessage(error)).toContain('annars återför du verifikatet med storno. Ligger en periodisering som lagts upp för hand kvar ångrar du den under Periodiseringar.')
  })

  it("refuses the verifikat of a plan's month", async () => {
    const w = await seedCompany()
    const planId = await manualPlan(w, null)
    const entryId = await verifikat(w, 'accrual')
    await getPool().query(
      `INSERT INTO public.accrual_schedule_installments
         (id, user_id, company_id, schedule_id, period_month, amount, status, journal_entry_id)
       VALUES ($1, $2, $3, $4, '2026-03-01', 1000, 'posted', $5)`,
      [randomUUID(), w.userId, w.companyId, planId, entryId],
    )

    const error = await refusedDelete(w, entryId)

    expect(foreignKeyRefusal(error)).toMatchObject({
      code: 'JOURNAL_ENTRY_DELETE_BLOCKED_BY_REGISTER',
      register: 'accrual_release',
    })
    expect(getErrorMessage(error)).toContain('löser upp en periodisering')
  })

  it('deletes the same verifikat when no plan points at it', async () => {
    const w = await seedCompany()
    expect(await refusedDelete(w, await verifikat(w, 'manual'))).toBeNull()
  })
})
