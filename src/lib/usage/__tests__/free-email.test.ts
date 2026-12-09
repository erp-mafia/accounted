import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

const hasCapabilityMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/entitlements/has-capability', () => ({
  hasCapability: (...args: unknown[]) => hasCapabilityMock(...args),
}))
const countSourceRowsMock = vi.hoisted(() => vi.fn())
vi.mock('../counters', () => ({
  countSourceRows: (...args: unknown[]) => countSourceRowsMock(...args),
}))

import { CAPABILITY } from '@/lib/entitlements/keys'
import {
  countFreeEmails,
  FREE_EMAIL_SOURCES,
  FREE_EMAILS_PER_MONTH,
  freeEmailLimitMessage,
  freeEmailLimitRefusal,
  readFreeEmailAllowance,
} from '../free-email'
import { FREE_EMAILS_PER_MONTH as REGISTRY_FREE_EMAILS } from '../kinds'

const COMPANY = 'c0000000-0000-4000-8000-000000000001'
const service = {} as SupabaseClient

/** `perSource` emails in each of the four logs. */
function sent(perSource: number[]) {
  countSourceRowsMock.mockImplementation(async (_db: unknown, _company: string, source: { table: string }) => {
    const index = FREE_EMAIL_SOURCES.findIndex((s) => s.table === source.table)
    return perSource[index] ?? 0
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  hasCapabilityMock.mockResolvedValue(false)
  sent([0, 0, 0, 0])
})

describe('the free plan emails', () => {
  it('includes 25 a month, one figure for the screens and the gate', () => {
    expect(FREE_EMAILS_PER_MONTH).toBe(25)
    expect(FREE_EMAILS_PER_MONTH).toBe(REGISTRY_FREE_EMAILS)
  })

  it('counts every kind of customer email from the log its send keeps, sent rows only', () => {
    expect(FREE_EMAIL_SOURCES).toEqual([
      { table: 'invoice_deliveries', at: 'sent_at', eq: { channel: 'email', status: 'sent' } },
      { table: 'invoice_reminders', at: 'sent_at', eq: { status: 'sent' } },
      { table: 'salary_payslip_deliveries', at: 'created_at', eq: { provider: 'resend', status: 'sent' } },
      { table: 'invoice_payment_confirmation_sends', at: 'sent_at' },
    ])
  })

  it('adds the four logs together for the company and month', async () => {
    sent([10, 2, 5, 1])
    expect(await countFreeEmails(service, COMPANY, '2026-12')).toBe(18)
    for (const source of FREE_EMAIL_SOURCES) {
      expect(countSourceRowsMock).toHaveBeenCalledWith(service, COMPANY, source, '2026-12')
    }
  })
})

describe('readFreeEmailAllowance', () => {
  it('reads no limit and counts nothing for a company with email_send', async () => {
    hasCapabilityMock.mockResolvedValue(true)
    expect(await readFreeEmailAllowance(service, COMPANY, { period: '2026-12' })).toEqual({ period: '2026-12', included: null, used: 0, left: null })
    expect(hasCapabilityMock).toHaveBeenCalledWith(service, COMPANY, CAPABILITY.email_send)
    expect(countSourceRowsMock).not.toHaveBeenCalled()
  })

  it('reads what is left of the month for a company without it, never below zero', async () => {
    sent([20, 0, 0, 0])
    expect(await readFreeEmailAllowance(service, COMPANY, { period: '2026-12' })).toEqual({ period: '2026-12', included: 25, used: 20, left: 5 })
    sent([30, 0, 0, 0])
    expect(await readFreeEmailAllowance(service, COMPANY, { period: '2026-12' })).toMatchObject({ used: 30, left: 0 })
  })
})

describe('freeEmailLimitRefusal', () => {
  it('never stops a company with email_send', async () => {
    hasCapabilityMock.mockResolvedValue(true)
    expect(await freeEmailLimitRefusal(COMPANY, { requested: 500, service })).toBeNull()
  })

  it('lets the last included email go', async () => {
    sent([20, 2, 2, 0])
    expect(await freeEmailLimitRefusal(COMPANY, { period: '2026-12', service })).toBeNull()
  })

  it('stops the 26th email of the month, with the numbers and both ways on', async () => {
    sent([20, 2, 2, 1])
    expect(await freeEmailLimitRefusal(COMPANY, { period: '2026-12', service })).toEqual({
      ok: false,
      code: 'EMAIL_FREE_LIMIT_REACHED',
      details: { period: '2026-12', included: 25, used: 25, left: 0, requested: 1 },
      messageSv:
        'Månadens 25 mejl som ingår utan abonnemang är skickade. Fler går att skicka nästa månad, eller utan gräns med ett abonnemang under Inställningar, Abonnemang.',
    })
  })

  it('stops a run of payslips or reminders that needs more than is left, whole, and says how many are left', async () => {
    sent([22, 0, 0, 0])
    const refusal = await freeEmailLimitRefusal(COMPANY, { requested: 8, period: '2026-12', service })
    expect(refusal).toMatchObject({ code: 'EMAIL_FREE_LIMIT_REACHED', details: { used: 22, left: 3, requested: 8 } })
    expect(refusal?.messageSv).toBe(
      'Det här skickar 8 mejl, och 3 av månadens 25 som ingår utan abonnemang är kvar. Skicka färre, eller utan gräns med ett abonnemang under Inställningar, Abonnemang.',
    )
    expect(await freeEmailLimitRefusal(COMPANY, { requested: 3, period: '2026-12', service })).toBeNull()
  })

  it('asks for nothing when nothing is to be sent', async () => {
    expect(await freeEmailLimitRefusal(COMPANY, { requested: 0, service })).toBeNull()
    expect(hasCapabilityMock).not.toHaveBeenCalled()
  })

  it('throws when a log cannot be read, so no send goes out uncounted', async () => {
    countSourceRowsMock.mockRejectedValue(new Error('usage count (invoice_reminders) failed: boom'))
    await expect(freeEmailLimitRefusal(COMPANY, { service })).rejects.toThrow('boom')
  })
})

describe('freeEmailLimitMessage', () => {
  it('names the month as used up when nothing is left', () => {
    expect(freeEmailLimitMessage({ included: 25, left: 0, requested: 1 })).toContain('Månadens 25 mejl som ingår utan abonnemang är skickade.')
  })
})
