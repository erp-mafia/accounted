import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: vi.fn() }))

import { getActiveCompanyId } from '@/lib/company/context'
import { dbError } from '@/lib/errors/db-error'
import { failedForCompanyContext, refusedByCompanyContext } from '../company-context-refusal'

const mockActiveCompany = vi.mocked(getActiveCompanyId)
const supabase = {} as SupabaseClient

// What a write policy answers once the session's active company is another.
const policyRefusal = { code: '42501', message: 'new row violates row-level security policy for table "customers"' }

describe('refusedByCompanyContext', () => {
  it('reads a refusal of the session as the company context, wrapped or as PostgREST answers it', () => {
    expect(refusedByCompanyContext(policyRefusal)).toBe(true)
    expect(refusedByCompanyContext(dbError(policyRefusal, 'Failed to create document record'))).toBe(true)
  })

  it('reads no other answer that way', () => {
    for (const code of ['23505', '23514', 'P0001', 'PGRST116', '57014']) {
      expect(refusedByCompanyContext({ code, message: 'x' })).toBe(false)
    }
    expect(refusedByCompanyContext(new Error('boom'))).toBe(false)
    expect(refusedByCompanyContext(null)).toBe(false)
    expect(refusedByCompanyContext(undefined)).toBe(false)
    expect(refusedByCompanyContext('42501')).toBe(false)
  })
})

describe('failedForCompanyContext', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('takes a refusal of the session without asking which company is active', async () => {
    expect(await failedForCompanyContext(supabase, 'user-1', 'company-1', policyRefusal)).toBe(true)
    expect(mockActiveCompany).not.toHaveBeenCalled()
  })

  it('asks after any other failed write, and stops when the session is in another company now', async () => {
    mockActiveCompany.mockResolvedValue('company-2')
    const noRow = { code: 'PGRST116', message: 'Cannot coerce the result to a single JSON object' }

    expect(await failedForCompanyContext(supabase, 'user-1', 'company-1', noRow)).toBe(true)
    expect(mockActiveCompany).toHaveBeenCalledWith(supabase, 'user-1')
  })

  it('stops when the session has no company left', async () => {
    mockActiveCompany.mockResolvedValue(null)

    expect(await failedForCompanyContext(supabase, 'user-1', 'company-1', { code: 'PGRST116' })).toBe(true)
  })

  it('leaves the row failed when the session is still in the company', async () => {
    mockActiveCompany.mockResolvedValue('company-1')

    expect(await failedForCompanyContext(supabase, 'user-1', 'company-1', { code: '23514' })).toBe(false)
  })

  it('leaves the row failed when the lookup itself fails', async () => {
    mockActiveCompany.mockRejectedValue(new Error('resolution failed'))

    expect(await failedForCompanyContext(supabase, 'user-1', 'company-1', { code: '23514' })).toBe(false)
  })
})
