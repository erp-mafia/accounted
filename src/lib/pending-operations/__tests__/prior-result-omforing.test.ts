import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

const lockMock = vi.fn()
vi.mock('@/lib/core/bookkeeping/period-status', () => ({
  resolvePeriodLockForDate: (...args: unknown[]) => lockMock(...args),
}))
const previousOpenMock = vi.fn()
vi.mock('@/lib/core/bookkeeping/previous-year-open', () => ({
  previousYearStillOpen: (...args: unknown[]) => previousOpenMock(...args),
}))
const planMock = vi.fn()
vi.mock('@/lib/core/bookkeeping/result-appropriation-service', () => ({
  planResultAppropriation: (...args: unknown[]) => planMock(...args),
  resultAppropriationDescription: (plan: { resultAccount: string; priorResultAccount: string }) =>
    `Omföring av föregående års resultat (${plan.resultAccount} → ${plan.priorResultAccount})`,
}))
const seriesMock = vi.fn()
vi.mock('@/lib/bookkeeping/entry-preview', () => ({
  stagedVoucherSeries: (...args: unknown[]) => seriesMock(...args),
}))

const trialBalanceMock = vi.fn()
vi.mock('@/lib/reports/trial-balance', () => ({
  generateTrialBalance: (...args: unknown[]) => trialBalanceMock(...args),
}))

import { movesPriorResult, preparePriorResultOmforing, priorResultOmforingRefusal } from '../prior-result-omforing'

const PERIOD = { id: 'fy-2026', name: 'Räkenskapsår 2026', period_start: '2026-01-01', previous_period_id: null }
const OPEN = { status: { period_id: 'fy-2026', status: 'open', lock_date: null }, layer: null }
const PLAN = {
  periodId: 'fy-2026',
  periodName: 'Räkenskapsår 2026',
  periodStart: '2026-01-01',
  resultAccount: '2099',
  priorResultAccount: '2098',
  net: 1000.5,
  amount: 1000.5,
  direction: 'profit',
  lines: [
    { account_number: '2099', debit_amount: 1000.5, credit_amount: 0, line_description: 'Omföring av föregående års resultat' },
    { account_number: '2098', debit_amount: 0, credit_amount: 1000.5, line_description: 'Föregående års resultat' },
  ],
}

/** 2099 holds `credit`; 899x is untouched. */
const on2099 = (credit: number) => ({ rows: [{ account_number: '2099', closing_debit: 0, closing_credit: credit }] })

const { supabase, enqueue, reset, findCall } = createQueuedMockSupabase()
const prepare = () => preparePriorResultOmforing(supabase as never, 'company-1', 'fy-2026')

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  lockMock.mockResolvedValue(OPEN)
  previousOpenMock.mockResolvedValue(null)
  planMock.mockResolvedValue(PLAN)
  seriesMock.mockResolvedValue('I')
  trialBalanceMock.mockResolvedValue(on2099(1000.5))
})

describe('preparePriorResultOmforing', () => {
  it("stages the close's own omföring: its lines, date, text and series", async () => {
    enqueue({ data: PERIOD })
    enqueue({ data: [{ account_number: '2099', account_name: 'Årets resultat' }] })

    const prepared = await prepare()

    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return
    expect(prepared.title.text).toBe('Omföring av föregående års resultat: Räkenskapsår 2026')
    expect(prepared.params).toEqual({
      entry_date: '2026-01-01',
      description: 'Omföring av föregående års resultat (2099 → 2098)',
      fiscal_period_id: 'fy-2026',
      voucher_series: 'I',
      lines: PLAN.lines,
      moves_prior_result: true,
    })
    expect(prepared.preview).toMatchObject({
      entry_date: '2026-01-01',
      voucher_series: 'I',
      total_debit: 1000.5,
      total_credit: 1000.5,
      lines: [
        { account_number: '2099', account_name: 'Årets resultat', debit_amount: 1000.5, credit_amount: 0 },
        // Not in the chart yet: named from the BAS chart.
        { account_number: '2098', account_name: expect.stringMatching(/föregående år/), debit_amount: 0, credit_amount: 1000.5 },
      ],
    })
    expect(seriesMock).toHaveBeenCalledWith(supabase, 'company-1', 'result_appropriation')
    expect(lockMock).toHaveBeenCalledWith(supabase, 'company-1', '2026-01-01')
    expect(findCall('fiscal_periods', 'eq')).toEqual(['id', 'fy-2026'])
  })

  it('answers no period of the company', async () => {
    enqueue({ data: null })
    expect(await prepare()).toEqual({ ok: false, code: 'PERIOD_NOT_FOUND' })
  })

  it('points to the year before while it still takes verifikat', async () => {
    enqueue({ data: PERIOD })
    previousOpenMock.mockResolvedValue({ id: 'fy-2025', period_start: '2025-01-01', period_end: '2025-12-31' })
    expect(await prepare()).toEqual({ ok: false, code: 'PRIOR_RESULT_PREVIOUS_YEAR_OPEN' })
    expect(planMock).not.toHaveBeenCalled()
  })

  it.each([
    ['company_lock_date', 'locked', 'PRIOR_RESULT_COMPANY_LOCK_DATE'],
    ['fiscal_period', 'locked', 'PERIOD_LOCKED'],
    ['fiscal_period', 'closed', 'TARGET_PERIOD_CLOSED'],
  ])("refuses when the year's first day is behind a %s (%s)", async (layer, status, code) => {
    enqueue({ data: PERIOD })
    lockMock.mockResolvedValue({ status: { period_id: 'fy-2026', status, lock_date: '2026-03-31' }, layer })
    expect(await prepare()).toEqual({ ok: false, code })
    expect(planMock).not.toHaveBeenCalled()
  })

  it('answers a lock state that could not be read as retryable, never as open', async () => {
    enqueue({ data: PERIOD })
    previousOpenMock.mockResolvedValueOnce('unknown')
    expect(await prepare()).toEqual({ ok: false, code: 'TRANSIENT_ERROR' })

    enqueue({ data: PERIOD })
    lockMock.mockResolvedValueOnce({ status: { period_id: null, status: 'locked', lock_date: null, lookup_failed: true }, layer: null })
    expect(await prepare()).toEqual({ ok: false, code: 'TRANSIENT_ERROR' })
  })

  it('says so when the omföring is booked, or the form has none (enskild firma)', async () => {
    enqueue({ data: PERIOD })
    planMock.mockResolvedValue(null)
    expect(await prepare()).toEqual({ ok: false, code: 'PRIOR_RESULT_NOTHING_TO_MOVE' })
  })

  // Opening 2099 credit 1000.50, then a dividend Dr 2099 400 / Cr 2898 400:
  // the plan still moves the whole carry, the account holds 600.50.
  it('prepares nothing when part of the result left the account directly', async () => {
    enqueue({ data: PERIOD })
    trialBalanceMock.mockResolvedValue(on2099(600.5))
    expect(await prepare()).toEqual({ ok: false, code: 'PRIOR_RESULT_PARTLY_MOVED' })
    expect(trialBalanceMock).toHaveBeenCalledWith(supabase, 'company-1', 'fy-2026', { closingEntry: 'include' })
  })

  it("counts out this year's result closed onto the account by hand", async () => {
    enqueue({ data: PERIOD })
    enqueue({ data: [] })
    trialBalanceMock.mockResolvedValue({
      rows: [
        { account_number: '2099', closing_debit: 0, closing_credit: 1300.5 },
        { account_number: '8999', closing_debit: 300, closing_credit: 0 },
      ],
    })
    expect((await prepare()).ok).toBe(true)
  })

  it('throws on a failed read: no period is not the answer', async () => {
    enqueue({ data: null, error: { message: 'timeout' } })
    await expect(prepare()).rejects.toThrow(/timeout/)
  })
})

describe('priorResultOmforingRefusal (asked at approval)', () => {
  const refusal = (over: Partial<{ entryDate: string; lines: typeof PLAN.lines }> = {}) =>
    priorResultOmforingRefusal(supabase as never, 'company-1', {
      fiscalPeriodId: 'fy-2026',
      entryDate: '2026-01-01',
      lines: PLAN.lines,
      ...over,
    })
  const CHANGED = 'PRIOR_RESULT_OMFORING_CHANGED'

  it('is null while the books still ask for exactly the staged omföring', async () => {
    expect(await refusal()).toBeNull()
    expect(previousOpenMock).toHaveBeenCalledWith(supabase, 'company-1', { period_start: '2026-01-01' })
  })

  it('refuses once the result is moved', async () => {
    planMock.mockResolvedValue(null)
    expect(await refusal()).toBe(CHANGED)
  })

  it('refuses a proposal staged before part of the result left the account directly', async () => {
    trialBalanceMock.mockResolvedValue(on2099(600.5))
    expect(await refusal()).toBe(CHANGED)
  })

  it('refuses another amount, account or date', async () => {
    expect(await refusal({ entryDate: '2026-02-01' })).toBe(CHANGED)
    expect(await refusal({ lines: [PLAN.lines[0], { ...PLAN.lines[1], account_number: '2091' }] })).toBe(CHANGED)
    planMock.mockResolvedValue({ ...PLAN, net: 900, lines: PLAN.lines.map((l) => ({ ...l, debit_amount: l.debit_amount && 900 })) })
    trialBalanceMock.mockResolvedValue(on2099(900))
    expect(await refusal()).toBe(CHANGED)
  })

  it('refuses while the year before takes verifikat again', async () => {
    previousOpenMock.mockResolvedValue({ id: 'fy-2025', period_start: '2025-01-01', period_end: '2025-12-31' })
    expect(await refusal()).toBe('PRIOR_RESULT_PREVIOUS_YEAR_OPEN')
    previousOpenMock.mockResolvedValue('unknown')
    expect(await refusal()).toBe('TRANSIENT_ERROR')
  })
})

it('only the typed flag marks a proposal as the omföring', () => {
  expect(movesPriorResult({ moves_prior_result: true })).toBe(true)
  expect(movesPriorResult({ moves_prior_result: 'true' })).toBe(false)
  expect(movesPriorResult({ lines: PLAN.lines })).toBe(false)
})
