import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../trial-balance', () => ({
  generateTrialBalance: vi.fn(),
}))

import { findUntransferredResults, buildImbalanceDiagnosis } from '../imbalance-diagnosis'
import { generateTrialBalance } from '../trial-balance'
import { createQueuedMockSupabase } from '@/tests/helpers'
import type { TrialBalanceRow } from '@/types'

const mockTrialBalance = vi.mocked(generateTrialBalance)

beforeEach(() => {
  vi.clearAllMocks()
})

function makeRow(overrides: Partial<TrialBalanceRow>): TrialBalanceRow {
  return {
    account_number: '1930',
    account_name: 'Bank',
    account_class: 1,
    opening_debit: 0,
    opening_credit: 0,
    period_debit: 0,
    period_credit: 0,
    closing_debit: 0,
    closing_credit: 0,
    ...overrides,
  }
}

function tb(rows: TrialBalanceRow[]) {
  return { rows, totalDebit: 0, totalCredit: 0, isBalanced: true }
}

const PERIODS = [
  { id: 'p1', name: 'Räkenskapsår 2023/2024', period_start: '2023-03-01' },
  { id: 'p2', name: 'Räkenskapsår 2024/2025', period_start: '2024-03-01' },
  { id: 'p3', name: 'Räkenskapsår 2025/2026', period_start: '2025-03-01' },
]

describe('findUntransferredResults', () => {
  it('flags a non-latest year whose P&L does not net to zero', async () => {
    const q = createQueuedMockSupabase()
    q.enqueue({ data: PERIODS })

    // p1: P&L nets to zero (result was transferred)
    mockTrialBalance.mockResolvedValueOnce(
      tb([
        makeRow({ account_number: '3001', account_class: 3, closing_credit: 1000 }),
        makeRow({ account_number: '8999', account_class: 8, closing_debit: 1000 }),
      ])
    )
    // p2: 97 kr profit left on P&L accounts (omföring missing)
    mockTrialBalance.mockResolvedValueOnce(
      tb([
        makeRow({ account_number: '3001', account_class: 3, closing_credit: 197 }),
        makeRow({ account_number: '5010', account_class: 5, closing_debit: 100 }),
      ])
    )

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await findUntransferredResults(q.supabase as any, 'company-1')

    expect(mockTrialBalance).toHaveBeenCalledTimes(2)
    expect(result).toEqual([
      { fiscal_period_id: 'p2', period_name: 'Räkenskapsår 2024/2025', pl_net: 97 },
    ])
  })

  it('never flags the chronologically last period (running year)', async () => {
    const q = createQueuedMockSupabase()
    q.enqueue({ data: PERIODS })

    // Both candidates (p1, p2) net to zero; p3 is never checked even though
    // a running year always carries its result on class 3-8.
    mockTrialBalance.mockResolvedValue(tb([]))

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await findUntransferredResults(q.supabase as any, 'company-1')

    expect(result).toEqual([])
    expect(mockTrialBalance).toHaveBeenCalledTimes(2)
    const checkedPeriodIds = mockTrialBalance.mock.calls.map((c) => c[2])
    expect(checkedPeriodIds).toEqual(['p1', 'p2'])
  })

  it('respects the beforePeriodStart cutoff', async () => {
    const q = createQueuedMockSupabase()
    q.enqueue({ data: PERIODS })

    mockTrialBalance.mockResolvedValue(tb([]))

    // Diagnosing p2 → only p1 can affect its opening balance.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await findUntransferredResults(q.supabase as any, 'company-1', {
      beforePeriodStart: '2024-03-01',
    })

    expect(mockTrialBalance).toHaveBeenCalledTimes(1)
    expect(mockTrialBalance.mock.calls[0][2]).toBe('p1')
  })

  it('ignores residuals below the öre tolerance', async () => {
    const q = createQueuedMockSupabase()
    q.enqueue({ data: [PERIODS[0], PERIODS[1]] })

    mockTrialBalance.mockResolvedValueOnce(
      tb([makeRow({ account_number: '3001', account_class: 3, closing_credit: 0.004 })])
    )

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await findUntransferredResults(q.supabase as any, 'company-1')

    expect(result).toEqual([])
  })

  it('returns empty without checking anything when fewer than two periods exist', async () => {
    const q = createQueuedMockSupabase()
    q.enqueue({ data: [PERIODS[0]] })

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await findUntransferredResults(q.supabase as any, 'company-1')

    expect(result).toEqual([])
    expect(mockTrialBalance).not.toHaveBeenCalled()
  })

  it('throws when the years cannot be read, instead of finding none', async () => {
    const q = createQueuedMockSupabase()
    q.enqueue({ data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } })

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expect(findUntransferredResults(q.supabase as any, 'company-1')).rejects.toThrow('statement timeout')
    expect(mockTrialBalance).not.toHaveBeenCalled()
  })

  it('counts class 9 with the result, as a source system that closed the year with it did', async () => {
    const q = createQueuedMockSupabase()
    q.enqueue({ data: [PERIODS[0], PERIODS[1]] })
    mockTrialBalance.mockResolvedValueOnce(
      tb([
        makeRow({ account_number: '3001', account_class: 3, closing_credit: 3000 }),
        makeRow({ account_number: '8999', account_class: 8, closing_debit: 3250 }),
        makeRow({ account_number: '9090', account_class: 9, closing_credit: 250 }),
      ])
    )

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(await findUntransferredResults(q.supabase as any, 'company-1')).toEqual([])
  })

  it('tells a year closed without its class 9 from one whose result is not in equity', async () => {
    const q = createQueuedMockSupabase()
    q.enqueue({ data: PERIODS })
    const year = (booked8999: number) => tb([
      makeRow({ account_number: '3001', account_class: 3, closing_credit: 3250 }),
      makeRow({ account_number: '8999', account_class: 8, closing_debit: booked8999 }),
      makeRow({ account_number: '9010', account_class: 9, closing_debit: 250 }),
    ])
    mockTrialBalance.mockResolvedValueOnce(year(0)).mockResolvedValueOnce(year(3250))

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(await findUntransferredResults(q.supabase as any, 'company-1')).toEqual([
      { fiscal_period_id: 'p1', period_name: 'Räkenskapsår 2023/2024', pl_net: 3000 },
      { fiscal_period_id: 'p2', period_name: 'Räkenskapsår 2024/2025', pl_net: -250, class_9_only: true },
    ])

    // Class 9 left outside the result is said to the year right after, not to every later one.
    q.enqueue({ data: PERIODS })
    mockTrialBalance.mockResolvedValueOnce(year(3250)).mockResolvedValueOnce(tb([]))
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(await findUntransferredResults(q.supabase as any, 'company-1')).toEqual([])

    // Nor when that year opens on an IB verifikat of its own, which does not hold the amount.
    q.enqueue({ data: [PERIODS[0], { ...PERIODS[1], opening_balance_entry_id: 'ib-2' }] })
    mockTrialBalance.mockResolvedValueOnce(year(3250))
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(await findUntransferredResults(q.supabase as any, 'company-1')).toEqual([])
  })

  it('leaves the balance-sheet classes out of the residual', async () => {
    const q = createQueuedMockSupabase()
    q.enqueue({ data: [PERIODS[0], PERIODS[1]] })

    mockTrialBalance.mockResolvedValueOnce(
      tb([
        makeRow({ account_number: '1930', account_class: 1, closing_debit: 5000 }),
        makeRow({ account_number: '2440', account_class: 2, closing_credit: 5000 }),
        makeRow({ account_number: '3001', account_class: 3, closing_credit: 97 }),
      ])
    )

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await findUntransferredResults(q.supabase as any, 'company-1')

    expect(result).toHaveLength(1)
    expect(result[0].pl_net).toBe(97)
  })
})

describe('buildImbalanceDiagnosis', () => {
  it('returns null when the differens is below one öre', () => {
    expect(buildImbalanceDiagnosis(0.004)).toBeNull()
    expect(buildImbalanceDiagnosis(0)).toBeNull()
  })

  it('names the differens and never blames an untransferred result, which the opening balance now carries', () => {
    const diagnosis = buildImbalanceDiagnosis(-97)

    expect(diagnosis).not.toBeNull()
    expect(diagnosis!.differens).toBe(-97)
    expect(diagnosis!.message).toContain('97,00')
    expect(diagnosis!.message).toContain('Ingen orsak kunde fastställas automatiskt')
    expect(diagnosis!.message).not.toContain('förts om till eget kapital')
  })
})
