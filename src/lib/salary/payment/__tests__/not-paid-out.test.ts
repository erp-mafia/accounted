import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import { SALARY_PAYOUT_WINDOW_DAYS } from '@/lib/dates/debit-window'
import { addDaysIso } from '@/lib/dates/iso'
import { countSalariesNotPaidOut } from '../not-paid-out'

type Row = Record<string, unknown>
const COMPANY = 'company-1'
const PAYDAY = '2026-11-25'
const run = (id: string, status: string, overrides: Row = {}): Row & { id: string; status: string } => ({ id, status, company_id: COMPANY, payment_date: PAYDAY, payment_file_generated_at: null, salary_entry_id: null, ...overrides })
/** Refused by the bank. */
const refused = (runId: string, employee: string): Row => ({
  id: `${runId}-${employee}`, company_id: COMPANY, purpose: 'salary', salary_run_id: runId, employee_id: employee, payee_name: employee, status: 'failed', amount: 28291, currency: 'SEK', cash_account_id: 'acct-1',
  requested_execution_date: PAYDAY, provider_payment_id: null, provider_error_code: 'SWEDBANK_CLEARING_FIVE_DIGITS', outcome_unknown_at: null, batch_id: 'signing-1', signing: { status: 'failed' }, supplier_invoice: null, cancelled_by: null,
  created_at: '2026-11-24T08:00:00Z', updated_at: '2026-11-24T08:01:00Z',
})
/** Cancelled by a person: at the bank, or before the bank had it, in no signing. */
const cancelled = (runId: string, employee: string, signing: string | null): Row => ({ ...refused(runId, employee), status: 'cancelled', provider_error_code: null, cancelled_by: 'user-1', batch_id: signing })
/** Unsigned at the bank, in a signing that stopped. */
const unsigned = (runId: string, employee: string): Row => ({ ...refused(runId, employee), status: 'submitted', provider_payment_id: 'bank-1' })
const onRun = (runId: string, employee: string, net = 28291): Row => ({ id: `row-${runId}-${employee}`, company_id: COMPANY, salary_run_id: runId, employee_id: employee, net_salary: net, tax_withheld: 9000, tax_withheld_override: null })

describe('countSalariesNotPaidOut', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-25T10:00:00Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('counts them by run, whatever its status says, and only those the run still owes', async () => {
    const runs = [run('booked', 'booked'), run('approved', 'approved'), run('draft', 'draft')]
    const db = createRowsMockSupabase({
      salary_runs: runs,
      payment_orders: [
        refused('booked', 'anna'),
        unsigned('booked', 'bertil'),
        cancelled('booked', 'erik', 'signing-1'),
        // Taken off the run since, and one with nothing to get any more.
        refused('booked', 'cecilia'),
        refused('booked', 'david'),
        unsigned('approved', 'anna'),
        // Taken back: what it pays is not decided.
        refused('draft', 'anna'),
      ],
      salary_run_employees: [onRun('booked', 'anna'), onRun('booked', 'bertil'), onRun('booked', 'erik'), onRun('booked', 'david', 0), onRun('approved', 'anna'), onRun('draft', 'anna')],
      transactions: [],
    })
    const counts = await countSalariesNotPaidOut(db.supabase as unknown as SupabaseClient, COMPANY, runs)
    expect([...counts]).toEqual([['booked', 3], ['approved', 1]])
  })

  it.each<[string, { payments?: Row[]; run?: Row; today?: string }]>([
    ['paid again by a payment under way', { payments: [refused('booked', 'anna'), { ...refused('booked', 'anna'), id: 'again', status: 'accepted', created_at: '2026-11-24T09:00:00Z' }] }],
    ['in a payment file made since', { run: { payment_file_generated_at: '2026-11-24T09:00:00Z' } }],
    ['when no later bank row is read as the pay', { today: addDaysIso(PAYDAY, SALARY_PAYOUT_WINDOW_DAYS + 1) }],
    ['cancelled by a person before the bank had it', { payments: [cancelled('booked', 'anna', null)] }],
  ])('counts no salary %s', async (_, { payments = [refused('booked', 'anna')], run: overrides, today = PAYDAY }) => {
    const count = async (orders: Row[], booked: ReturnType<typeof run>, day: string) => {
      const db = createRowsMockSupabase({ salary_runs: [booked], payment_orders: orders, salary_run_employees: [onRun('booked', 'anna')], transactions: [] })
      return (await countSalariesNotPaidOut(db.supabase as unknown as SupabaseClient, COMPANY, [booked], day)).get('booked')
    }
    expect(await count([refused('booked', 'anna')], run('booked', 'booked'), PAYDAY)).toBe(1)
    expect(await count(payments, run('booked', 'booked', overrides), today)).toBeUndefined()
  })

  it('counts the refused difference of a correction until somebody has said there that the employee has got all of it', async () => {
    // The salary on the run it corrects was paid by hand.
    const correction = run('correction', 'booked', { corrects_run_id: 'before' })
    const counted = async (got: number) => {
      const db = createRowsMockSupabase({
        salary_runs: [run('before', 'corrected', { corrects_run_id: null }), correction],
        payment_orders: [{ ...refused('correction', 'anna'), amount: 1000 }],
        payment_order_events: [
          {
            id: 'answer', company_id: COMPANY, payment_order_id: null, event_type: 'earlier_pay_answered', occurred_at: '2026-11-25T09:00:00Z',
            detail: { salary_run_id: 'correction', employee_id: 'anna', amount: got }, 'detail->>salary_run_id': 'correction',
          },
        ],
        salary_run_employees: [onRun('before', 'anna', 28291), onRun('correction', 'anna', 29291)],
        transactions: [],
      })
      return (await countSalariesNotPaidOut(db.supabase as unknown as SupabaseClient, COMPANY, [correction])).get('correction')
    }
    expect(await counted(28291)).toBe(1)
    expect(await counted(29291)).toBeUndefined()
  })

  it('reads nothing for runs that cannot be paid yet', async () => {
    const db = createTableMockSupabase()
    expect(await countSalariesNotPaidOut(db.supabase as unknown as SupabaseClient, COMPANY, [run('draft', 'draft')])).toEqual(new Map())
    expect(db.tables()).toEqual([])
  })
})
