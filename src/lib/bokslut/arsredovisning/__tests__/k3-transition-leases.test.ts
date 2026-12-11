/**
 * The first K3 year after K2 and the register of finansiella leasingavtal
 * (K3 35.9 a, 35.28): the årsredovisning refuses the year when the company
 * takes up its finansiella leasingavtal as asset and liability and the
 * register holds one that began before the transition date and is not
 * booked. Over the in-memory ledger, 2024 reported under K2 and 2025 under
 * K3, so the transition date is 2025-01-01.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLedgerFakeDb } from '@/tests/ledger-fake-db'
import { BOOKS_COMPANY_ID, reportBooks } from '@/tests/fixtures/report-books'
import { buildCanonicalAnnualReport } from '../model'

const CODE = 'AR-K3-TRANSITION-LEASES-UNSUPPORTED'

/** Three yearly payments in arrears, so three years from its start. */
const lease = (startDate: string) => ({
  id: 'lease-1',
  company_id: BOOKS_COMPANY_ID,
  name: 'Grävmaskin',
  start_date: startDate,
  fair_value: 100_000,
  payment: 40_000,
  number_of_payments: 3,
  periods_per_year: 1,
  payments_in_advance: false,
  guaranteed_residual: 0,
  annual_rate_percent: 10,
  direct_costs: 0,
  useful_life_months: 60,
  ownership_transfers: false,
  asset_account: '1227',
  accumulated_depreciation_account: '1229',
  liability_account: '2399',
  lease_cost_account: '5220',
  interest_account: '8419',
  accrued_interest_account: '2960',
  depreciation_account: '7836',
  direct_cost_account: null,
  initial_entry_id: null,
})

async function issueCodes(input: { leases: ReturnType<typeof lease>[]; chosen?: boolean; framework?: 'k2' | 'k3' }): Promise<string[]> {
  const tables = reportBooks('aktiebolag')
  tables.fiscal_period_frameworks = [
    { company_id: BOOKS_COMPANY_ID, fiscal_period_id: 'fp-2024', framework: 'k2', source: 'election' },
    { company_id: BOOKS_COMPANY_ID, fiscal_period_id: 'fp-2025', framework: input.framework ?? 'k3', source: 'election' },
  ]
  tables.company_settings = tables.company_settings.map((row) => ({ ...row, finance_lease_capitalisation: input.chosen ?? true }))
  tables.finance_leases = input.leases
  const db = createLedgerFakeDb({ companyId: BOOKS_COMPANY_ID, tables })
  const model = await buildCanonicalAnnualReport(db.supabase as never, BOOKS_COMPANY_ID, 'fp-2025', {
    generatedAt: '2026-02-01T10:00:00.000Z',
    todayIso: '2026-02-01',
  })
  return model.validation.issues.map((issue) => issue.code)
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-02-01T10:00:00Z'))
  vi.stubEnv('NEXT_PUBLIC_FINANCE_LEASE_ENABLED', 'true')
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('the first K3 year after K2 and the leases its opening balance misses', () => {
  it('is refused when a lease that began before the transition is not booked', async () => {
    expect(await issueCodes({ leases: [lease('2024-07-01')] })).toContain(CODE)
  })

  it('is not refused without a lease, or for one that begins on the transition date or later', async () => {
    expect(await issueCodes({ leases: [] })).not.toContain(CODE)
    expect(await issueCodes({ leases: [lease('2025-01-01')] })).not.toContain(CODE)
    expect(await issueCodes({ leases: [lease('2025-03-01')] })).not.toContain(CODE)
  })

  it('is not refused under the relief of K3 20.29, or while the register is switched off', async () => {
    expect(await issueCodes({ leases: [lease('2024-07-01')], chosen: false })).not.toContain(CODE)
    vi.stubEnv('NEXT_PUBLIC_FINANCE_LEASE_ENABLED', '')
    expect(await issueCodes({ leases: [lease('2024-07-01')] })).not.toContain(CODE)
  })

  it('leaves a K2 year as it is: every lease is operational there', async () => {
    const k2 = await issueCodes({ leases: [lease('2024-07-01')], framework: 'k2' })
    expect(k2).not.toContain(CODE)
    expect(k2).toEqual(await issueCodes({ leases: [], framework: 'k2' }))
  })
})
