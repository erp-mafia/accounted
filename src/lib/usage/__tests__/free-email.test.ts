import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

const hasCapabilityMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/entitlements/has-capability', () => ({
  hasCapability: (...args: unknown[]) => hasCapabilityMock(...args),
}))
const companyPaysMock = vi.hoisted(() => vi.fn())
vi.mock('../paying', () => ({
  readCompanyPays: (...args: unknown[]) => companyPaysMock(...args),
}))

import { CAPABILITY } from '@/lib/entitlements/keys'
import {
  claimFreeEmails,
  countFreeEmails,
  FREE_EMAILS_PER_MONTH,
  freeEmailLimitMessage,
  freeEmailLimitRefusal,
  readFreeEmailAllowance,
  releaseFreeEmails,
} from '../free-email'
import { FREE_EMAILS_PER_MONTH as REGISTRY_FREE_EMAILS } from '../kinds'

const COMPANY = 'c0000000-0000-4000-8000-000000000001'

/**
 * The service client as these functions use it: the month's row in
 * company_free_email_months, and the claim and release functions. `sent` is
 * the row's count (null: no row yet); `claim` answers claim_free_emails.
 */
function fakeService(state: { sent: number | null; claim?: number | null; readError?: string; rpcError?: string }) {
  const filters: Array<[string, unknown]> = []
  const rpc = vi.fn(async (name: string, _args: Record<string, unknown>) => {
    if (state.rpcError) return { data: null, error: { message: state.rpcError } }
    return { data: name === 'claim_free_emails' ? (state.claim ?? null) : null, error: null }
  })
  const query = {
    select: () => query,
    eq: (column: string, value: unknown) => {
      filters.push([column, value])
      return query
    },
    maybeSingle: async () =>
      state.readError ? { data: null, error: { message: state.readError } } : { data: state.sent === null ? null : { sent: state.sent }, error: null },
  }
  const from = vi.fn(() => query)
  return { client: { from, rpc } as unknown as SupabaseClient, from, rpc, filters }
}

beforeEach(() => {
  vi.clearAllMocks()
  hasCapabilityMock.mockResolvedValue(false)
  companyPaysMock.mockResolvedValue(false)
})

describe('the free plan emails', () => {
  it('includes 25 a month, one figure for the screens and the gate', () => {
    expect(FREE_EMAILS_PER_MONTH).toBe(25)
    expect(FREE_EMAILS_PER_MONTH).toBe(REGISTRY_FREE_EMAILS)
  })

  it('counts the month\'s claims for the company, none without a row', async () => {
    const service = fakeService({ sent: 18 })
    expect(await countFreeEmails(service.client, COMPANY, '2026-12')).toBe(18)
    expect(service.from).toHaveBeenCalledWith('company_free_email_months')
    expect(service.filters).toEqual([
      ['company_id', COMPANY],
      ['period', '2026-12'],
    ])
    expect(await countFreeEmails(fakeService({ sent: null }).client, COMPANY, '2026-12')).toBe(0)
  })

  it('throws when the count cannot be read', async () => {
    await expect(countFreeEmails(fakeService({ sent: 0, readError: 'boom' }).client, COMPANY, '2026-12')).rejects.toThrow('boom')
  })
})

describe('readFreeEmailAllowance', () => {
  it('reads no limit and counts nothing for a company with email_send', async () => {
    hasCapabilityMock.mockResolvedValue(true)
    const service = fakeService({ sent: 40 })
    expect(await readFreeEmailAllowance(service.client, COMPANY, { period: '2026-12' })).toEqual({ period: '2026-12', included: null, used: 0, left: null })
    expect(hasCapabilityMock).toHaveBeenCalledWith(service.client, COMPANY, CAPABILITY.email_send)
    expect(service.from).not.toHaveBeenCalled()
  })

  it('reads no limit and counts nothing for a company that pays, even when its email_send grant is missing', async () => {
    companyPaysMock.mockResolvedValue(true)
    const service = fakeService({ sent: 40 })
    expect(await readFreeEmailAllowance(service.client, COMPANY, { period: '2026-12' })).toEqual({ period: '2026-12', included: null, used: 0, left: null })
    expect(companyPaysMock).toHaveBeenCalledWith(service.client, COMPANY)
    expect(service.from).not.toHaveBeenCalled()
  })

  it('throws when whether the company pays cannot be read', async () => {
    companyPaysMock.mockRejectedValue(new Error('company_subscriptions read failed: boom'))
    await expect(readFreeEmailAllowance(fakeService({ sent: 0 }).client, COMPANY)).rejects.toThrow('boom')
  })

  it('reads what is left of the month for a company without it, never below zero', async () => {
    expect(await readFreeEmailAllowance(fakeService({ sent: 20 }).client, COMPANY, { period: '2026-12' })).toEqual({
      period: '2026-12',
      included: 25,
      used: 20,
      left: 5,
    })
    expect(await readFreeEmailAllowance(fakeService({ sent: 30 }).client, COMPANY, { period: '2026-12' })).toMatchObject({ used: 30, left: 0 })
  })
})

describe('freeEmailLimitRefusal', () => {
  it('never stops a company with email_send', async () => {
    hasCapabilityMock.mockResolvedValue(true)
    expect(await freeEmailLimitRefusal(COMPANY, { requested: 500, service: fakeService({ sent: 25 }).client })).toBeNull()
  })

  it('never stops a company that pays', async () => {
    companyPaysMock.mockResolvedValue(true)
    expect(await freeEmailLimitRefusal(COMPANY, { requested: 500, service: fakeService({ sent: 25 }).client })).toBeNull()
  })

  it('lets the last included email go', async () => {
    expect(await freeEmailLimitRefusal(COMPANY, { period: '2026-12', service: fakeService({ sent: 24 }).client })).toBeNull()
  })

  it('stops the 26th email of the month, with the numbers and both ways on', async () => {
    expect(await freeEmailLimitRefusal(COMPANY, { period: '2026-12', service: fakeService({ sent: 25 }).client })).toEqual({
      ok: false,
      code: 'EMAIL_FREE_LIMIT_REACHED',
      details: { period: '2026-12', included: 25, used: 25, left: 0, requested: 1 },
      messageSv:
        'Månadens 25 mejl som ingår utan abonnemang är skickade. Fler går att skicka nästa månad, eller utan gräns med ett abonnemang under Inställningar, Abonnemang.',
    })
  })

  it('stops a run of payslips or reminders that needs more than is left, whole, and says how many are left', async () => {
    const service = fakeService({ sent: 22 })
    const refusal = await freeEmailLimitRefusal(COMPANY, { requested: 8, period: '2026-12', service: service.client })
    expect(refusal).toMatchObject({ code: 'EMAIL_FREE_LIMIT_REACHED', details: { used: 22, left: 3, requested: 8 } })
    expect(refusal?.messageSv).toBe(
      'Det här skickar 8 mejl, och 3 av månadens 25 som ingår utan abonnemang är kvar. Skicka färre, eller utan gräns med ett abonnemang under Inställningar, Abonnemang.',
    )
    expect(await freeEmailLimitRefusal(COMPANY, { requested: 3, period: '2026-12', service: service.client })).toBeNull()
  })

  it('asks for nothing when nothing is to be sent', async () => {
    expect(await freeEmailLimitRefusal(COMPANY, { requested: 0, service: fakeService({ sent: 25 }).client })).toBeNull()
    expect(hasCapabilityMock).not.toHaveBeenCalled()
  })

  it('throws when the count cannot be read, so no send goes out uncounted', async () => {
    await expect(freeEmailLimitRefusal(COMPANY, { service: fakeService({ sent: 0, readError: 'boom' }).client })).rejects.toThrow('boom')
  })
})

describe('claimFreeEmails', () => {
  it('claims nothing for a company with email_send, and calls no function', async () => {
    hasCapabilityMock.mockResolvedValue(true)
    const service = fakeService({ sent: 25 })
    expect(await claimFreeEmails(COMPANY, 3, { period: '2026-12', service: service.client })).toEqual({
      ok: true,
      claim: { companyId: COMPANY, period: '2026-12', count: 0 },
    })
    expect(service.rpc).not.toHaveBeenCalled()
  })

  it('claims nothing for a company that pays, and calls no function', async () => {
    companyPaysMock.mockResolvedValue(true)
    const service = fakeService({ sent: 25 })
    expect(await claimFreeEmails(COMPANY, 3, { period: '2026-12', service: service.client })).toEqual({
      ok: true,
      claim: { companyId: COMPANY, period: '2026-12', count: 0 },
    })
    expect(service.rpc).not.toHaveBeenCalled()
  })

  it('claims its places through claim_free_emails with the month\'s limit', async () => {
    const service = fakeService({ sent: 4, claim: 7 })
    expect(await claimFreeEmails(COMPANY, 3, { period: '2026-12', service: service.client })).toEqual({
      ok: true,
      claim: { companyId: COMPANY, period: '2026-12', count: 3 },
    })
    expect(service.rpc).toHaveBeenCalledWith('claim_free_emails', { p_company_id: COMPANY, p_period: '2026-12', p_count: 3, p_included: 25 })
  })

  it('answers the limit when the month cannot hold the claim, with the count as it stands', async () => {
    const service = fakeService({ sent: 25, claim: null })
    expect(await claimFreeEmails(COMPANY, 1, { period: '2026-12', service: service.client })).toMatchObject({
      ok: false,
      code: 'EMAIL_FREE_LIMIT_REACHED',
      details: { used: 25, left: 0, requested: 1 },
    })
  })

  it('answers EMAIL_FREE_CLAIM_FAILED, never a throw, when the claim cannot be made', async () => {
    expect(await claimFreeEmails(COMPANY, 1, { service: fakeService({ sent: 0, rpcError: 'down' }).client })).toEqual({
      ok: false,
      code: 'EMAIL_FREE_CLAIM_FAILED',
      messageSv: 'Mejlet kunde inte skickas just nu. Försök igen om en stund.',
    })
  })
})

describe('releaseFreeEmails', () => {
  it('gives a claim back through release_free_emails', async () => {
    const service = fakeService({ sent: 5 })
    await releaseFreeEmails({ companyId: COMPANY, period: '2026-12', count: 2 }, { service: service.client })
    expect(service.rpc).toHaveBeenCalledWith('release_free_emails', { p_company_id: COMPANY, p_period: '2026-12', p_count: 2 })
  })

  it('gives nothing back for a claim of nothing, and never throws', async () => {
    const service = fakeService({ sent: 5, rpcError: 'down' })
    await releaseFreeEmails({ companyId: COMPANY, period: '2026-12', count: 0 }, { service: service.client })
    expect(service.rpc).not.toHaveBeenCalled()
    await expect(releaseFreeEmails({ companyId: COMPANY, period: '2026-12', count: 1 }, { service: service.client })).resolves.toBeUndefined()
  })
})

describe('freeEmailLimitMessage', () => {
  it('names the month as used up when nothing is left', () => {
    expect(freeEmailLimitMessage({ included: 25, left: 0, requested: 1 })).toContain('Månadens 25 mejl som ingår utan abonnemang är skickade.')
  })
})
