/**
 * pg-real tests for 20261213201000_company_settings_salary_auto_run.sql (the
 * month's draft salary run created by itself N days before payday).
 *
 * The settings door refuses a value out of range first (lib/api/schemas.ts
 * UpdateSettingsSchema); the CHECK is the backstop for a direct write.
 *
 * Verifies:
 *   - the setting is off by default;
 *   - 1 to 20 days are stored, anything else refused;
 *   - the person it runs as empties when their user is deleted, the days stay.
 */
import { describe, it, expect } from 'vitest'
import { getPool } from './setup'
import { insertAuthUser, insertCompany, insertCompanyMember } from './fixtures'

interface PgError extends Error {
  code?: string
  constraint?: string
}

async function seedCompany(): Promise<{ companyId: string; userId: string }> {
  const userId = await insertAuthUser()
  const companyId = await insertCompany({ createdBy: userId })
  await insertCompanyMember({ companyId, userId, role: 'owner' })
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, entity_type)
     VALUES ($1, $2, 'aktiebolag')`,
    [userId, companyId],
  )
  return { companyId, userId }
}

async function read(companyId: string) {
  return (
    await getPool().query(
      'SELECT salary_auto_run_days_before, salary_auto_run_by FROM public.company_settings WHERE company_id = $1',
      [companyId],
    )
  ).rows[0]
}

async function captureError(promise: Promise<unknown>): Promise<PgError> {
  try {
    await promise
  } catch (err) {
    return err as PgError
  }
  throw new Error('expected the statement to be rejected')
}

describe('company_settings salary auto run', () => {
  it('is off by default and stores 1 to 20 days with the person', async () => {
    const { companyId, userId } = await seedCompany()
    expect(await read(companyId)).toEqual({ salary_auto_run_days_before: null, salary_auto_run_by: null })

    await getPool().query(
      'UPDATE public.company_settings SET salary_auto_run_days_before = 5, salary_auto_run_by = $2 WHERE company_id = $1',
      [companyId, userId],
    )
    expect(await read(companyId)).toEqual({ salary_auto_run_days_before: 5, salary_auto_run_by: userId })
  })

  it('refuses 0 and more than 20 days', async () => {
    const { companyId } = await seedCompany()
    for (const days of [0, 21]) {
      const err = await captureError(
        getPool().query('UPDATE public.company_settings SET salary_auto_run_days_before = $2 WHERE company_id = $1', [companyId, days]),
      )
      expect(err.code).toBe('23514')
      expect(err.constraint).toBe('company_settings_salary_auto_run_days_before_check')
    }
  })

  it("empties the person when their user is deleted, and keeps the company's choice", async () => {
    const { companyId } = await seedCompany()
    const other = await insertAuthUser()
    await getPool().query(
      'UPDATE public.company_settings SET salary_auto_run_days_before = 7, salary_auto_run_by = $2 WHERE company_id = $1',
      [companyId, other],
    )
    await getPool().query('DELETE FROM auth.users WHERE id = $1', [other])
    expect(await read(companyId)).toEqual({ salary_auto_run_days_before: 7, salary_auto_run_by: null })
  })
})
