import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: vi.fn() }))

import { getActiveCompanyId } from '@/lib/company/context'
import { registerRowFailures } from '../register-row-failures'

const mockActiveCompany = vi.mocked(getActiveCompanyId)
const supabase = {} as SupabaseClient

describe('registerRowFailures', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockActiveCompany.mockResolvedValue('company-1')
  })

  it('counts a row the database refused for its own reason, with that reason, and goes on', async () => {
    const failures = registerRowFailures(supabase, 'user-1', 'company-1')

    const stops = await failures.stopsAt({ row_index: 3, name: 'Beta AB' }, { code: '23514', message: 'check violation' })

    expect(stops).toBe(false)
    expect(failures.errors).toEqual([{ row_index: 3, name: 'Beta AB', reason: expect.any(String) }])
    expect(failures.stoppedAtRow).toBeNull()
  })

  it('stops at a row the session may no longer write, without counting it', async () => {
    const failures = registerRowFailures(supabase, 'user-1', 'company-1')

    const stops = await failures.stopsAt(
      { row_index: 4, name: 'Gamma AB' },
      { code: '42501', message: 'new row violates row-level security policy for table "suppliers"' },
    )

    expect(stops).toBe(true)
    expect(failures.errors).toEqual([])
    expect(failures.stoppedAtRow).toBe(4)
  })

  it('stops at an update that found no row once the session names another company', async () => {
    mockActiveCompany.mockResolvedValue('company-2')
    const failures = registerRowFailures(supabase, 'user-1', 'company-1')

    expect(await failures.stopsAt({ row_index: 5, name: 'Delta AB' }, { code: 'PGRST116' })).toBe(true)
    expect(failures.stoppedAtRow).toBe(5)
  })
})
