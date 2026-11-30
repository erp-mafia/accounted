import { describe, expect, it } from 'vitest'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'

/**
 * 20261130033000 (short_leave_rate): company_settings.salary_calculation_policy
 * accepts short_leave_rate at either value beside the other conventions,
 * still refuses an unknown value or key, and a stored policy without it
 * stays valid (the default reads the historical per-day deduction).
 */

async function settingsRow(companyId: string) {
  await getPool().query(`INSERT INTO public.company_settings (company_id) VALUES ($1) ON CONFLICT DO NOTHING`, [companyId])
}

async function setPolicy(companyId: string, policy: Record<string, string>) {
  return getPool().query(`UPDATE public.company_settings SET salary_calculation_policy = $2::jsonb WHERE company_id = $1`, [
    companyId,
    JSON.stringify(policy),
  ])
}

describe('salary_calculation_policy.short_leave_rate', () => {
  it('accepts either value beside the other conventions, and a policy without it', async () => {
    const { companyId } = await seedCompany()
    await settingsRow(companyId)
    const accepted: Record<string, string>[] = [
      { short_leave_rate: 'daily_divisor' },
      { short_leave_rate: 'annual_hourly', sick_rate: 'annual_hourly', long_leave: 'calendar_after_five_workdays' },
      { sick_rate: 'annual_hourly', vacation_day_value: 'percent_4_6' },
      {},
    ]
    for (const ok of accepted) {
      await expect(setPolicy(companyId, ok)).resolves.toBeDefined()
    }
  })

  it('refuses another value and an unknown key', async () => {
    const { companyId } = await seedCompany()
    await settingsRow(companyId)
    const refused: Record<string, string>[] = [
      { short_leave_rate: 'hourly' },
      { short_leave_rate: 'annual_hourly', unknown: 'x' },
    ]
    for (const bad of refused) {
      await expect(setPolicy(companyId, bad)).rejects.toMatchObject({ code: '23514' })
    }
  })
})
