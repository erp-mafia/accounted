/**
 * The automatic salary run's setting through updateCompanySettings
 * (company_settings.salary_auto_run_days_before, migration 20261213201000):
 * the save records the person the run is created as when the choice is
 * turned on or changed, forgets them when it is turned off, and writes
 * neither column when the choice is left as it is, so the salary settings
 * page, which always sends the field, saves before the migration has reached
 * the database.
 */
import { describe, expect, it } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { createLogger } from '@/lib/logger'
import { filedVatPeriodsReopenedBy } from '@/lib/vat/filed-periods-reopened'
import { updateCompanySettings } from '../settings-service'

const COMPANY = '00000000-0000-4000-8000-000000000001'
const USER = '00000000-0000-4000-8000-0000000000aa'
const OTHER = '00000000-0000-4000-8000-0000000000bb'
const STORED = { id: 'cs-1', company_id: COMPANY, entity_type: 'aktiebolag', company_name: 'Test AB', salary_pay_day: 25 }

async function save(stored: Record<string, unknown>, body: Record<string, unknown>) {
  const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
  enqueue({ data: { ...STORED, ...stored } }) // the stored row
  enqueue({ data: { ...STORED, ...stored, ...body } }) // update ... returning
  enqueue({ data: null, count: 5 }) // system deadlines exist: no self-heal
  const outcome = await updateCompanySettings(
    { supabase: supabase as never, companyId: COMPANY, userId: USER, log: createLogger('test') },
    body,
    { adminVerified: true, via: 'app', findReopenedFiledVatPeriods: filedVatPeriodsReopenedBy },
  )
  expect(outcome.ok).toBe(true)
  const update = findCalls('company_settings', 'update')[0]
  return (update?.[0] ?? {}) as Record<string, unknown>
}

describe('the automatic salary run setting', () => {
  it('records the person who turns it on', async () => {
    const written = await save({ salary_auto_run_days_before: null, salary_auto_run_by: null }, { salary_auto_run_days_before: 5 })
    expect(written).toMatchObject({ salary_auto_run_days_before: 5, salary_auto_run_by: USER })
  })

  it('records the person who changes the days', async () => {
    const written = await save({ salary_auto_run_days_before: 5, salary_auto_run_by: OTHER }, { salary_auto_run_days_before: 7 })
    expect(written).toMatchObject({ salary_auto_run_days_before: 7, salary_auto_run_by: USER })
  })

  it('keeps the person when the choice is left as it is, writing neither column', async () => {
    const written = await save({ salary_auto_run_days_before: 5, salary_auto_run_by: OTHER }, { salary_auto_run_days_before: 5, salary_pay_day: 24 })
    expect(written).not.toHaveProperty('salary_auto_run_days_before')
    expect(written).not.toHaveProperty('salary_auto_run_by')
    expect(written).toMatchObject({ salary_pay_day: 24 })
  })

  it('writes neither column for an off choice before the migration has reached the database', async () => {
    // The stored row has no such column yet: it reads as undefined.
    const written = await save({}, { salary_auto_run_days_before: null, salary_pay_day: 24 })
    expect(written).not.toHaveProperty('salary_auto_run_days_before')
    expect(written).not.toHaveProperty('salary_auto_run_by')
  })

  it('forgets the person when it is turned off', async () => {
    const written = await save({ salary_auto_run_days_before: 5, salary_auto_run_by: OTHER }, { salary_auto_run_days_before: null })
    expect(written).toMatchObject({ salary_auto_run_days_before: null, salary_auto_run_by: null })
  })
})
