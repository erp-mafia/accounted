import { beforeEach, describe, expect, it, vi } from 'vitest'

const buildMock = vi.fn()
vi.mock('../../build-data', () => ({
  buildArsredovisningReport: (...args: unknown[]) => buildMock(...args),
}))
const chartMock = vi.fn()
const trialBalanceMock = vi.fn()
vi.mock('@/lib/reports/trial-balance', () => ({
  fetchTrialBalanceChart: (...args: unknown[]) => chartMock(...args),
  generateTrialBalance: (...args: unknown[]) => trialBalanceMock(...args),
}))
const balanceFileMock = vi.fn()
vi.mock('../../balance-file-year', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../balance-file-year')>()),
  loadBalanceFileYears: (...args: unknown[]) => balanceFileMock(...args),
}))
const rowAccountsMock = vi.fn()
vi.mock('../row-accounts', () => ({
  annualReportRowAccounts: (...args: unknown[]) => rowAccountsMock(...args),
}))

import { loadAnnualReportRowAccounts } from '../load-row-accounts'

const supabase = {} as never
const row = (account: string, periodDebit: number) => ({
  account_number: account,
  account_name: account,
  closing_debit: 100,
  closing_credit: 0,
  period_debit: periodDebit,
  period_credit: 0,
})

/** Each period's two trial balances, told apart by the period and the variant. */
function trialBalances(rowsFor: (periodId: string, variant: string) => unknown[]) {
  trialBalanceMock.mockImplementation(async (_supabase, _company, periodId: string, options: { closingEntry: string }) => ({
    rows: rowsFor(periodId, options.closingEntry),
  }))
}

const COMPARISON = { id: 'fp-2025', period_start: '2025-01-01', period_end: '2025-12-31', loaded: true }

function built(comparison: typeof COMPARISON | null) {
  buildMock.mockResolvedValue({ data: { resultatrakning: [] }, statements: { mapping: { legalForm: 'aktiebolag' }, comparison } })
}

beforeEach(() => {
  vi.clearAllMocks()
  chartMock.mockReturnValue(Promise.resolve([]))
  rowAccountsMock.mockReturnValue({ income_statement: [], assets: [], equity_liabilities: [], previous_available: true })
})

describe('loadAnnualReportRowAccounts', () => {
  it('reads both trial balances of the year and of its comparison year, on one read of the chart', async () => {
    built(COMPARISON)
    trialBalances((periodId, variant) => [{ ...row('1930', 5), account_name: `${periodId}:${variant}` }])

    await loadAnnualReportRowAccounts(supabase, 'company-1', 'fp-2026')

    expect(buildMock).toHaveBeenCalledWith(supabase, 'company-1', 'fp-2026')
    expect(chartMock).toHaveBeenCalledTimes(1)
    const input = rowAccountsMock.mock.calls[0][0]
    expect(input.data).toEqual({ resultatrakning: [] })
    expect(input.mapping).toEqual({ legalForm: 'aktiebolag' })
    const names = (rows: Array<{ account_name: string }>) => rows.map((r) => r.account_name)
    expect(names(input.trialBalances.current.full)).toEqual(['fp-2026:include'])
    expect(names(input.trialBalances.current.preClosing)).toEqual(['fp-2026:exclude-final'])
    expect(names(input.trialBalances.previous.full)).toEqual(['fp-2025:include'])
    expect(names(input.trialBalances.previous.preClosing)).toEqual(['fp-2025:exclude-final'])
    expect(balanceFileMock).not.toHaveBeenCalled()
  })

  it('reads a comparison year holding only opening balances from its imported SIE file', async () => {
    built(COMPARISON)
    trialBalances((periodId) => [row('1930', periodId === 'fp-2025' ? 0 : 5)])
    const filePair = { full: [row('1930', 7)], preClosing: [row('3041', 7)] }
    balanceFileMock.mockResolvedValue(new Map([['fp-2025', { kind: 'read', filename: 'f.se', pair: filePair }]]))

    await loadAnnualReportRowAccounts(supabase, 'company-1', 'fp-2026')

    expect(balanceFileMock).toHaveBeenCalledWith(supabase, 'company-1', [
      { periodId: 'fp-2025', period_start: '2025-01-01', period_end: '2025-12-31', booksRows: [row('1930', 0)] },
    ])
    expect(rowAccountsMock.mock.calls[0][0].trialBalances.previous).toBe(filePair)
  })

  it('keeps the books when the SIE file is not used for the year', async () => {
    built(COMPARISON)
    trialBalances(() => [row('1930', 0)])
    balanceFileMock.mockResolvedValue(new Map([['fp-2025', { kind: 'not_used', filename: 'f.se', reason: 'x' }]]))

    await loadAnnualReportRowAccounts(supabase, 'company-1', 'fp-2026')

    expect(rowAccountsMock.mock.calls[0][0].trialBalances.previous.full).toEqual([row('1930', 0)])
  })

  it('reads no comparison year when the report has none, and leaves it out when it cannot be read', async () => {
    built(null)
    trialBalances(() => [row('1930', 5)])
    await loadAnnualReportRowAccounts(supabase, 'company-1', 'fp-2026')
    expect(rowAccountsMock.mock.calls[0][0].trialBalances.previous).toBeNull()
    expect(trialBalanceMock).toHaveBeenCalledTimes(2)

    built({ ...COMPARISON, loaded: false })
    await loadAnnualReportRowAccounts(supabase, 'company-1', 'fp-2026')
    expect(rowAccountsMock.mock.calls[1][0].trialBalances.previous).toBeNull()

    built(COMPARISON)
    trialBalanceMock.mockImplementation(async (_s, _c, periodId: string) => {
      if (periodId === 'fp-2025') throw new Error('boom')
      return { rows: [row('1930', 5)] }
    })
    await loadAnnualReportRowAccounts(supabase, 'company-1', 'fp-2026')
    expect(rowAccountsMock.mock.calls[2][0].trialBalances.previous).toBeNull()
  })

  it('fails when the report cannot be built', async () => {
    buildMock.mockRejectedValue(new Error('Fiscal period not found'))
    trialBalances(() => [])
    await expect(loadAnnualReportRowAccounts(supabase, 'company-1', 'fp-2026')).rejects.toThrow('Fiscal period not found')
  })
})
