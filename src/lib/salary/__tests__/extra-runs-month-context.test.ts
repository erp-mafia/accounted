/**
 * The 2731 share of a run in a month with several runs reads the roster of
 * the month's other booked runs (loadMonthAvgifterContext). PostgREST answers
 * at most 1000 rows per request without saying so, so the read pages: a
 * truncated roster would misstate the share.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { loadMonthAvgifterContext } from '../extra-runs'

const COMPANY_ID = 'company-1'
const rolloutBefore = process.env.SALARY_EXTRA_RUNS_COMPANY_IDS

beforeEach(() => {
  process.env.SALARY_EXTRA_RUNS_COMPANY_IDS = COMPANY_ID
})

afterEach(() => {
  if (rolloutBefore === undefined) delete process.env.SALARY_EXTRA_RUNS_COMPANY_IDS
  else process.env.SALARY_EXTRA_RUNS_COMPANY_IDS = rolloutBefore
})

const rosterRow = (n: number) => ({
  id: `sre-${String(n).padStart(4, '0')}`,
  avgifter_basis: 10000,
  avgifter_basis_override: null,
  avgifter_amount_override: null,
  avgifter_rate: 0.3142,
  avgifter_category: 'standard',
  removed_from_agi: false,
  employee: { f_skatt_status: 'a_skatt' },
})

describe('loadMonthAvgifterContext', () => {
  it("reads every roster row of the month's other booked runs, past one page", async () => {
    const { supabase, enqueueMany, findCalls } = createQueuedMockSupabase()
    enqueueMany([
      // The month's other runs: one booked.
      {
        data: [
          { id: 'run-b', status: 'booked', period_year: 2026, period_month: 11, payment_date: '2026-11-25', corrects_run_id: null },
        ],
      },
      // Its frozen rates and avgifter verifikat.
      { data: [{ id: 'run-b', calculation_params: {}, avgifter_entry_id: 'je-b' }] },
      // Its roster: a full page, then the rest.
      { data: Array.from({ length: 1000 }, (_, i) => rosterRow(i)) },
      { data: [rosterRow(1000)] },
      // What it posted on 2731.
      { data: [{ debit_amount: 0, credit_amount: 314200 }] },
    ])

    const result = await loadMonthAvgifterContext(supabase as never, COMPANY_ID, {
      id: 'run-a',
      period_year: 2026,
      period_month: 11,
      payment_date: '2026-11-06',
      corrects_run_id: null,
      calculation_params: {},
    })

    expect(result).toMatchObject({ ok: true })
    if (!result.ok || !result.context) throw new Error('expected a month context')
    expect(result.context.otherRows).toHaveLength(1001)
    expect(result.context.otherPostedLiability).toBe(314200)
    // Paged on a unique column, so no row is skipped or read twice.
    expect(findCalls('salary_run_employees', 'order')).toContainEqual(['id', { ascending: true }])
  })

  it("adds the other runs' FoU-avdrag back, so this run's share is of the avgift before it", async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      {
        data: [
          { id: 'run-b', status: 'booked', period_year: 2026, period_month: 11, payment_date: '2026-11-25', corrects_run_id: null },
        ],
      },
      {
        data: [
          {
            id: 'run-b',
            calculation_params: { salary_rd_deduction: { employee_ids: ['emp-1'], percent: 20, max_per_month: 3_000_000 } },
            avgifter_entry_id: 'je-b',
          },
        ],
      },
      { data: [{ ...rosterRow(1), salary_run_id: 'run-b', employee_id: 'emp-1' }] },
      // 10 000 at 31.42 % less 20 %.
      { data: [{ debit_amount: 0, credit_amount: 1142 }] },
    ])
    const result = await loadMonthAvgifterContext(supabase as never, COMPANY_ID, {
      id: 'run-a',
      period_year: 2026,
      period_month: 11,
      payment_date: '2026-11-06',
      corrects_run_id: null,
      calculation_params: {},
    })
    expect(result).toMatchObject({ ok: true, context: { otherPostedLiability: 3142 } })
  })

  it('answers the read error as before', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      {
        data: [
          { id: 'run-b', status: 'booked', period_year: 2026, period_month: 11, payment_date: '2026-11-25', corrects_run_id: null },
        ],
      },
      { data: [{ id: 'run-b', calculation_params: {}, avgifter_entry_id: 'je-b' }] },
      { error: { message: 'boom' } },
    ])

    const result = await loadMonthAvgifterContext(supabase as never, COMPANY_ID, {
      id: 'run-a',
      period_year: 2026,
      period_month: 11,
      payment_date: '2026-11-06',
      corrects_run_id: null,
      calculation_params: {},
    })

    expect(result.ok).toBe(false)
  })
})
