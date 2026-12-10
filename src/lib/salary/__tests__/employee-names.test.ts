/**
 * Unit tests for lib/salary/employee-names.ts: the names on the employer's
 * lists of what employees reported, read by id in slices of ID_READ_CHUNK so
 * no read meets PostgREST's row cap or an overlong URL.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { withEmployeeNames } from '@/lib/salary/employee-names'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'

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

  it('reads the names in slices of ids and names every row', async () => {
    const rows = Array.from({ length: 250 }, (_, i) => ({ id: `r-${i}`, employee_id: `e-${i}` }))
    for (let i = 0; i < rows.length; i += ID_READ_CHUNK) {
      const slice = rows.slice(i, i + ID_READ_CHUNK)
      mock.enqueue({ data: slice.map((r) => ({ id: r.employee_id, first_name: 'Anna', last_name: r.employee_id })) })
    }
    const result = await withEmployeeNames(mock.supabase as unknown as SupabaseClient, 'company-1', rows)
    expect(result.ok && result.data.every((r) => r.employee_name === `Anna ${r.employee_id}`)).toBe(true)
    const slices = mock.findCalls('employees', 'in').map((args) => (args[1] as string[]).length)
    expect(slices).toEqual([ID_READ_CHUNK, ID_READ_CHUNK, 250 - 2 * ID_READ_CHUNK])
    expect(mock.findCalls('employees', 'eq').every((args) => args[0] === 'company_id' && args[1] === 'company-1')).toBe(true)
  })

  it('a failed read answers INTERNAL_ERROR', async () => {
    mock.enqueue({ data: null, error: { message: 'connection reset' } })
    const result = await withEmployeeNames(mock.supabase as unknown as SupabaseClient, 'company-1', [
      { employee_id: 'e-1' },
    ])
    expect(result).toEqual({ ok: false, code: 'INTERNAL_ERROR' })
  })
})
