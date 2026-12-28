import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import { countSalariesNotPaidOut } from '../not-paid-out'

type Row = Record<string, unknown>
const COMPANY = 'company-1'
const run = (id: string, status: string): Row & { id: string; status: string } => ({ id, status, company_id: COMPANY, payment_date: '2026-11-25', payment_file_generated_at: null, salary_entry_id: null })
/** Refused by the bank. */
const refused = (runId: string, employee: string): Row => ({
  id: `${runId}-${employee}`, company_id: COMPANY, purpose: 'salary', salary_run_id: runId, employee_id: employee, payee_name: employee, status: 'failed', amount: 28291, currency: 'SEK', cash_account_id: 'acct-1',
  requested_execution_date: '2026-11-25', provider_payment_id: null, provider_error_code: 'SWEDBANK_CLEARING_FIVE_DIGITS', outcome_unknown_at: null, batch_id: 'signing-1', signing: { status: 'failed' }, supplier_invoice: null, cancelled_by: null,
  created_at: '2026-11-24T08:00:00Z', updated_at: '2026-11-24T08:01:00Z',
})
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
        // Taken off the run since, and one with nothing to get any more.
        refused('booked', 'cecilia'),
        refused('booked', 'david'),
        unsigned('approved', 'anna'),
        // Taken back: what it pays is not decided.
        refused('draft', 'anna'),
      ],
      salary_run_employees: [onRun('booked', 'anna'), onRun('booked', 'bertil'), onRun('booked', 'david', 0), onRun('approved', 'anna'), onRun('draft', 'anna')],
      transactions: [],
    })
    const counts = await countSalariesNotPaidOut(db.supabase as unknown as SupabaseClient, COMPANY, runs)
    expect([...counts]).toEqual([['booked', 2], ['approved', 1]])
  })

  it('reads nothing for runs that cannot be paid yet', async () => {
    const db = createTableMockSupabase()
    expect(await countSalariesNotPaidOut(db.supabase as unknown as SupabaseClient, COMPANY, [run('draft', 'draft')])).toEqual(new Map())
    expect(db.tables()).toEqual([])
  })
})
