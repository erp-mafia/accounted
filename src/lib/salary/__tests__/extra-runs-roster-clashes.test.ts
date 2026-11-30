/**
 * Whether an employee is already on another run of the period or payout month
 * (findRosterClashes, extra-runs.ts). Creation passes every eligible employee,
 * the MCP preview every active one: in one .in() list a large roster passes a
 * gateway's URL limit, so the employees go in slices of ID_READ_CHUNK.
 */
import { describe, expect, it } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { findRosterClashes, type SiblingRun } from '../extra-runs'

const COMPANY_ID = 'company-1'

const SIBLING: SiblingRun = {
  id: 'run-b',
  status: 'draft',
  period_year: 2026,
  period_month: 11,
  payment_date: '2026-11-25',
  run_number: 1,
  corrects_run_id: null,
}

const employeeIds = (n: number) => Array.from({ length: n }, (_, i) => `emp-${String(i).padStart(3, '0')}`)

describe('findRosterClashes', () => {
  it('reads a large roster in slices of ID_READ_CHUNK employees and combines the clashes', async () => {
    const { supabase, enqueueMany, findCalls } = createQueuedMockSupabase()
    enqueueMany([
      { data: [{ employee_id: 'emp-007', salary_run_id: 'run-b' }] },
      { data: [] },
      { data: [{ employee_id: 'emp-249', salary_run_id: 'run-b' }] },
    ])

    const result = await findRosterClashes(supabase as never, COMPANY_ID, [SIBLING], employeeIds(250))

    expect(result).toEqual({
      ok: true,
      clashes: [
        { employee_id: 'emp-007', run: SIBLING },
        { employee_id: 'emp-249', run: SIBLING },
      ],
    })
    const sliceSizes = findCalls('salary_run_employees', 'in')
      .filter(([column]) => column === 'employee_id')
      .map(([, ids]) => (ids as string[]).length)
    expect(sliceSizes).toEqual([ID_READ_CHUNK, ID_READ_CHUNK, 50])
  })

  it('answers a failed slice as an error, never as no clash', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([{ data: [] }, { error: { message: 'boom' } }])

    const result = await findRosterClashes(supabase as never, COMPANY_ID, [SIBLING], employeeIds(150))

    expect(result.ok).toBe(false)
  })

  it('reads nothing without a sibling run or an employee', async () => {
    const { supabase } = createQueuedMockSupabase()

    expect(await findRosterClashes(supabase as never, COMPANY_ID, [], employeeIds(3))).toEqual({ ok: true, clashes: [] })
    expect(await findRosterClashes(supabase as never, COMPANY_ID, [SIBLING], [])).toEqual({ ok: true, clashes: [] })
    expect(supabase.from).not.toHaveBeenCalled()
  })
})
