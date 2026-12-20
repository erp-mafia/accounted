import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'

const reports = vi.hoisted(() => ({ generateTrialBalance: vi.fn(), fetchDynamicVatAccounts: vi.fn() }))
vi.mock('@/lib/reports/trial-balance', () => ({ generateTrialBalance: reports.generateTrialBalance }))
vi.mock('@/lib/reports/vat-revenue-accounts', async (load) => ({
  ...(await load<typeof import('@/lib/reports/vat-revenue-accounts')>()),
  fetchDynamicVatAccounts: reports.fetchDynamicVatAccounts,
}))

import { accountRutaFor } from '@/lib/bookkeeping/import-vat-base'
import { booksFacts, loadClientBooks, yearToRead } from '../kyc-books'

const year = (y: number) => ({ id: `fy-${y}`, period_start: `${y}-01-01`, period_end: `${y}-12-31` })
const row = (account_number: string, period_debit: number, period_credit: number) => ({ account_number, period_debit, period_credit })
const NO_OWN_VAT = { mappingByAccount: new Map(), explicitAccounts: new Set<string>() }
const rutaOf = accountRutaFor(NO_OWN_VAT as never)

const service = createTableMockSupabase()
const load = (today: string) => loadClientBooks(service.supabase as unknown as SupabaseClient, 'company-1', today)

beforeEach(() => {
  vi.clearAllMocks()
  service.reset()
  reports.fetchDynamicVatAccounts.mockResolvedValue(NO_OWN_VAT)
})

describe('yearToRead', () => {
  it('takes the year before while the running one is under half a year old', () => {
    expect(yearToRead([year(2027), year(2026)], '2027-01-15')?.id).toBe('fy-2026')
    expect(yearToRead([year(2027), year(2026)], '2027-06-30')?.id).toBe('fy-2026')
    expect(yearToRead([year(2027), year(2026)], '2027-07-01')?.id).toBe('fy-2027')
  })

  it('takes a first year however young, and none without one', () => {
    expect(yearToRead([year(2027)], '2027-01-15')?.id).toBe('fy-2027')
    expect(yearToRead([], '2027-01-15')).toBeNull()
  })
})

describe('booksFacts', () => {
  it('sums the sales, the ones abroad by their momsruta, and what went into the till', () => {
    const facts = booksFacts(
      [row('1910', 412_000, 400_000), row('1930', 900_000, 800_000), row('3001', 5_000, 805_000), row('3308', 0, 200_000), row('3305', 0, 100_000), row('3740', 0, 1), row('3990', 0, 50_000)],
      rutaOf,
    )
    // 3990 is other operating income, not sales.
    expect(facts).toEqual({ sales: 1_100_001, sales_abroad: 300_000, cash_in: 412_000 })
  })

  it('says nothing when nothing was sold and no cash came in', () => {
    expect(booksFacts([row('1930', 25_000, 0), row('6570', 100, 0)], rutaOf)).toBeNull()
    expect(booksFacts([], rutaOf)).toBeNull()
  })
})

describe('loadClientBooks', () => {
  it("reads the year's trial balance before the bokslut entries, up to today", async () => {
    service.setTable('fiscal_periods', { data: [year(2026), year(2025)] })
    reports.generateTrialBalance.mockResolvedValue({ rows: [row('3001', 0, 100)] })
    expect(await load('2026-12-19')).toEqual({ from: '2026-01-01', to: '2026-12-19', sales: 100, sales_abroad: 0, cash_in: 0 })
    expect(reports.generateTrialBalance).toHaveBeenCalledWith(service.supabase, 'company-1', 'fy-2026', { closingEntry: 'exclude-all-year-end', chart: [] })
    expect(service.findCall('fiscal_periods', 'eq')).toEqual(['company_id', 'company-1'])
    expect(service.findCall('fiscal_periods', 'lte')).toEqual(['period_start', '2026-12-19'])
  })

  it('reads nothing for a client without a started year, and throws when a read fails', async () => {
    service.setTable('fiscal_periods', { data: [] })
    expect(await load('2026-12-19')).toBeNull()
    expect(reports.generateTrialBalance).not.toHaveBeenCalled()
    service.setTable('fiscal_periods', { data: null, error: { message: 'down' } })
    await expect(load('2026-12-19')).rejects.toThrow('down')
  })
})
