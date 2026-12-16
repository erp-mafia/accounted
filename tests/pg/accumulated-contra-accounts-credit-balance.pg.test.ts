import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'

/**
 * pg-real coverage for 20261216171937_accumulated_contra_accounts_credit_balance.sql.
 *
 * Accumulated av- and nedskrivningar (10x8/10x9 to 12x8/12x9) created as
 * debit get credit, the balance isAccumulatedContraAccount gives them.
 * Guards under test:
 *   - a number outside BAS 2026 (1239) and a BAS number (1229) both move
 *   - förskott and pågående (1288) and the asset accounts (1220, 1230) stay debit
 *   - one audit row per updated account, tagged as the system and this
 *     migration, never as the company's user
 *   - idempotent (re-run is a no-op: no new audit rows, updated_at does not move)
 */

const BACKFILL_SQL = readFileSync(
  join(process.cwd(), 'supabase/migrations/20261216171937_accumulated_contra_accounts_credit_balance.sql'),
  'utf8',
)

async function runBackfill(): Promise<void> {
  await getPool().query(BACKFILL_SQL)
}

async function insertAsset(userId: string, companyId: string, number: string): Promise<void> {
  await getPool().query(
    `INSERT INTO public.chart_of_accounts
       (user_id, company_id, account_number, account_name, account_class, account_group,
        account_type, normal_balance, plan_type, is_system_account)
     VALUES ($1, $2, $3, $4, 1, $5, 'asset', 'debit', 'full_bas', false)`,
    [userId, companyId, number, `Konto ${number}`, number.slice(0, 2)],
  )
}

async function balanceByNumber(companyId: string): Promise<Record<string, string>> {
  const { rows } = await getPool().query<{ account_number: string; normal_balance: string }>(
    `SELECT account_number, normal_balance FROM public.chart_of_accounts WHERE company_id = $1`,
    [companyId],
  )
  return Object.fromEntries(rows.map((r) => [r.account_number, r.normal_balance]))
}

describe('accumulated_contra_accounts_credit_balance', () => {
  it('gives the accumulated av- and nedskrivningar credit and leaves the rest debit', async () => {
    const { userId, companyId } = await seedCompany()
    for (const number of ['1220', '1229', '1230', '1238', '1239', '1288']) {
      await insertAsset(userId, companyId, number)
    }

    await runBackfill()

    expect(await balanceByNumber(companyId)).toEqual({
      '1220': 'debit',
      '1229': 'credit',
      '1230': 'debit',
      '1238': 'credit',
      '1239': 'credit',
      '1288': 'debit',
    })
  })

  it('audits each change as the system, not the user, and is a no-op on re-run', async () => {
    const { userId, companyId } = await seedCompany()
    await insertAsset(userId, companyId, '1239')
    const pool = getPool()
    const { rows: idRows } = await pool.query<{ id: string }>(
      `SELECT id FROM public.chart_of_accounts WHERE company_id = $1 AND account_number = '1239'`,
      [companyId],
    )
    const recordId = idRows[0].id
    const updateAudits = async () =>
      (
        await pool.query<{
          actor_type: string
          actor_label: string | null
          company_id: string
          old_balance: string
          new_balance: string
        }>(
          `SELECT actor_type, actor_label, company_id,
                  old_state->>'normal_balance' AS old_balance, new_state->>'normal_balance' AS new_balance
             FROM public.audit_log
            WHERE table_name = 'chart_of_accounts' AND record_id = $1 AND action = 'UPDATE'`,
          [recordId],
        )
      ).rows
    const updatedAt = async () =>
      (
        await pool.query<{ updated_at: Date }>(
          `SELECT updated_at FROM public.chart_of_accounts WHERE id = $1`,
          [recordId],
        )
      ).rows[0].updated_at.toISOString()

    expect(await updateAudits()).toHaveLength(0)
    await runBackfill()
    expect((await balanceByNumber(companyId))['1239']).toBe('credit')
    const audits = await updateAudits()
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({
      actor_type: 'system',
      actor_label: 'migration 20261216171937 accumulated_contra_accounts_credit_balance',
      company_id: companyId,
      old_balance: 'debit',
      new_balance: 'credit',
    })

    const firstUpdatedAt = await updatedAt()
    await runBackfill()
    expect(await updatedAt()).toBe(firstUpdatedAt)
    expect(await updateAudits()).toHaveLength(1)
  })
})
