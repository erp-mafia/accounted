/**
 * gnubok_book_mileage_period for a verifikat dated in a räkenskapsår nobody
 * has opened: the proposal names the year the approval opens, and opens none.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { OPENED, PERSON, TODAY, unopenedYear } from '@/lib/bookkeeping/__tests__/unopened-year'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { createGatewaySupabase } from '@/tests/gateway-supabase'

vi.mock('@/lib/salary/payroll-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/salary/payroll-config')>()),
  loadPayrollConfig: async () => ({ milersattningEgenBil: 25 }),
}))

import { tools } from '../server'

const COMPANY = '00000000-0000-4000-8000-000000000001'
const TRIP = '00000000-0000-4000-8000-000000000011'
const bookPeriod = tools.find((tool) => tool.name === 'gnubok_book_mileage_period')!

async function stage(entry_date: string) {
  vi.useFakeTimers({ toFake: ['Date'], now: TODAY })
  const db = createGatewaySupabase({
    ...unopenedYear(COMPANY),
    mileage_trips: [{ id: TRIP, company_id: COMPANY, employee_id: null, trip_date: '2026-12-10', vehicle_type: 'own_car', distance_km: 100, status: 'draft' }],
  })
  await runWithActor(PERSON, () =>
    bookPeriod.execute({ from: '2026-12-01', to: '2026-12-31', entry_date }, COMPANY, 'user-1', db.supabase as SupabaseClient, { type: 'api_key' }),
  ).catch(() => undefined)
  const posted = (table: string) => db.requests.filter((r) => r.table === table && r.method === 'POST').map((r) => r.body)
  return { preview: (posted('pending_operations')[0] as { preview_data: Record<string, unknown> }).preview_data, years: posted('fiscal_periods') }
}

afterEach(() => void vi.useRealTimers())

describe('gnubok_book_mileage_period', () => {
  it('names the räkenskapsår the approval opens, and opens none', async () => {
    expect(await stage('2027-01-04')).toMatchObject({ preview: { total_amount: 250, opens_fiscal_year: OPENED }, years: [] })
    expect((await stage('2026-12-31')).preview).not.toHaveProperty('opens_fiscal_year')
  })
})
