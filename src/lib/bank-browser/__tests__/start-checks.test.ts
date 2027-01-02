import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'

const sandbox = vi.fn()
const stored = vi.fn()
vi.mock('@/lib/sandbox/guard', () => ({ guardSandbox: (...args: unknown[]) => sandbox(...args) }))
vi.mock('@/lib/company/org-number', () => ({ companyOrgNumber: (...args: unknown[]) => stored(...args) }))
import { bankSessionOrganizationNumber } from '../start-checks'

const supabase = {} as never
beforeEach(() => {
  vi.clearAllMocks()
  sandbox.mockResolvedValue(null)
  stored.mockResolvedValue('5566778899')
})

describe('bankSessionOrganizationNumber', () => {
  it('answers the company number read by the shared reader', async () => {
    expect(await bankSessionOrganizationNumber(supabase, 'company-1')).toBe('5566778899')
    expect(stored).toHaveBeenCalledWith(supabase, 'company-1')
  })

  it('refuses a sandbox company before reading anything', async () => {
    sandbox.mockResolvedValue(NextResponse.json({ sandbox_blocked: true }, { status: 403 }))
    const result = await bankSessionOrganizationNumber(supabase, 'company-1')
    expect(result).toBeInstanceOf(Response)
    expect((result as Response).status).toBe(403)
    expect(stored).not.toHaveBeenCalled()
  })

  it('refuses a missing number and one with a wrong check digit', async () => {
    for (const value of [null, '5566778898']) {
      stored.mockResolvedValue(value)
      const result = await bankSessionOrganizationNumber(supabase, 'company-1')
      expect((result as Response).status).toBe(400)
      expect(await (result as Response).json()).toEqual({ error: 'COMPANY_NUMBER_REQUIRED' })
    }
  })

  it('answers 500 when the number cannot be read', async () => {
    stored.mockRejectedValue(new Error('db down'))
    const result = await bankSessionOrganizationNumber(supabase, 'company-1')
    expect((result as Response).status).toBe(500)
  })
})
