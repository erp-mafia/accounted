/**
 * Unit tests for lib/salary/employee-names.ts: the names on the employer's
 * lists of what employees reported, read in batches of ids so no read meets
 * PostgREST's row cap or an overlong URL.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { withEmployeeNames } from '@/lib/salary/employee-names'

let mock: ReturnType<typeof createQueuedMockSupabase>

beforeEach(() => {
  vi.clearAllMocks()
  mock = createQueuedMockSupabase()
})

describe('withEmployeeNames', () => {
  it('reads nothing for no rows', async () => {
    const result = await withEmployeeNames(mock.supabase as unknown as SupabaseClient, 'company-1', [])
    expect(result).toEqual({ ok: true, data: [] })
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })

  it('reads the names in batches of ids and names every row', async () => {
    const rows = Array.from({ length: 450 }, (_, i) => ({ id: `r-${i}`, employee_id: `e-${i}` }))
    for (const batch of [rows.slice(0, 200), rows.slice(200, 400), rows.slice(400)]) {
      mock.enqueue({ data: batch.map((r) => ({ id: r.employee_id, first_name: 'Anna', last_name: r.employee_id })) })
    }
    const result = await withEmployeeNames(mock.supabase as unknown as SupabaseClient, 'company-1', rows)
    expect(result.ok && result.data.every((r) => r.employee_name === `Anna ${r.employee_id}`)).toBe(true)
    const batches = mock.findCalls('employees', 'in').map((args) => (args[1] as string[]).length)
    expect(batches).toEqual([200, 200, 50])
    expect(mock.findCalls('employees', 'eq')).toEqual([
      ['company_id', 'company-1'],
      ['company_id', 'company-1'],
      ['company_id', 'company-1'],
    ])
  })

  it('a failed read answers INTERNAL_ERROR', async () => {
    mock.enqueue({ data: null, error: { message: 'connection reset' } })
    const result = await withEmployeeNames(mock.supabase as unknown as SupabaseClient, 'company-1', [
      { employee_id: 'e-1' },
    ])
    expect(result).toEqual({ ok: false, code: 'INTERNAL_ERROR' })
  })
})
