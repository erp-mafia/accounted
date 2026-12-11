import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import {
  checkPeppolSendPermission,
  countPeppolSends,
  getPeppolAccessSummary,
  PEPPOL_SENDS_SAFETY_CEILING,
  peppolConnectionState,
  peppolReceivingOn,
  peppolSendPeriodStart,
  requestPeppolAccess,
  setPeppolAccess,
  summarizePeppolAccess,
  type PeppolAccessRow,
} from '@/lib/invoices/peppol-access'
import { PEPPOL_MONTHLY_SENDS } from '@/lib/invoices/peppol-plan-rule'
import { USAGE_PRICES } from '@/lib/usage/kinds'

const { supabase: mockService, enqueue, reset, calls } = createQueuedMockSupabase()
const service = mockService as unknown as SupabaseClient

function row(overrides: Partial<PeppolAccessRow> = {}): PeppolAccessRow {
  return {
    company_id: 'company-1',
    status: 'enabled',
    max_sends: 50,
    receive_enabled: false,
    requested_at: '2026-08-21T15:00:00.000Z',
    requested_by: 'user-1',
    request_note: null,
    enabled_at: '2026-08-21T16:00:00.000Z',
    enabled_by: 'anna',
    disabled_at: null,
    note: null,
    created_at: '2026-08-21T15:00:00.000Z',
    updated_at: '2026-08-21T16:00:00.000Z',
    ...overrides,
  }
}

describe('summarizePeppolAccess', () => {
  it('is locked without a row and reports sends only when enabled', () => {
    expect(summarizePeppolAccess(null, 0)).toMatchObject({ status: 'none', send_enabled: false, receive_enabled: false, remaining_sends: null })
    expect(summarizePeppolAccess(row({ status: 'requested' }), 0)).toMatchObject({ status: 'requested', send_enabled: false })
    expect(summarizePeppolAccess(row(), 12)).toMatchObject({ send_enabled: true, max_sends: 50, sent_count: 12, remaining_sends: 38 })
    expect(summarizePeppolAccess(row({ max_sends: null }), 12)).toMatchObject({ max_sends: null, remaining_sends: null })
    expect(summarizePeppolAccess(row({ receive_enabled: true }), 0).receive_enabled).toBe(true)
    expect(summarizePeppolAccess(row({ status: 'disabled', receive_enabled: true, disabled_at: 'x' }), 0).receive_enabled).toBe(false)
  })
})

describe('checkPeppolSendPermission', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
  })

  it('refuses a company without a grant before counting anything', async () => {
    enqueue({ data: null, error: null })
    const result = await checkPeppolSendPermission({ service, companyId: 'company-1' })
    expect(result).toMatchObject({ ok: false, code: 'PEPPOL_ACCESS_REQUIRED' })
    expect(calls.filter((c) => c.table === 'peppol_deliveries')).toHaveLength(0)
  })

  it('refuses a requested or disabled company', async () => {
    enqueue({ data: row({ status: 'requested', enabled_at: null }), error: null })
    expect(await checkPeppolSendPermission({ service, companyId: 'company-1' })).toMatchObject({ ok: false, code: 'PEPPOL_ACCESS_REQUIRED' })
    enqueue({ data: row({ status: 'disabled', disabled_at: 'x' }), error: null })
    expect(await checkPeppolSendPermission({ service, companyId: 'company-1' })).toMatchObject({ ok: false, code: 'PEPPOL_ACCESS_REQUIRED' })
  })

  it('allows an enabled company under its cap and refuses at the cap', async () => {
    enqueue({ data: row({ max_sends: 3 }), error: null })
    enqueue({ data: null, error: null, count: 2 })
    enqueue({ data: null, error: null, count: 0 })
    expect(await checkPeppolSendPermission({ service, companyId: 'company-1' })).toEqual({ ok: true, remaining: 1 })

    enqueue({ data: row({ max_sends: 3 }), error: null })
    enqueue({ data: null, error: null, count: 2 })
    enqueue({ data: null, error: null, count: 1 })
    expect(await checkPeppolSendPermission({ service, companyId: 'company-1' })).toMatchObject({ ok: false, code: 'PEPPOL_SEND_LIMIT_REACHED' })
  })

  it('treats a null cap as unlimited', async () => {
    enqueue({ data: row({ max_sends: null }), error: null })
    enqueue({ data: null, error: null, count: 999 })
    enqueue({ data: null, error: null, count: 0 })
    expect(await checkPeppolSendPermission({ service, companyId: 'company-1' })).toEqual({ ok: true, remaining: null })
  })
})

describe('the standard monthly cap once the charge for more is open', () => {
  const consent = (unitPriceOre: number) => ({
    data: [{ company_id: 'company-1', kind: 'peppol_send', unit_price_ore: unitPriceOre, included: 10, accepted_by: 'user-0', accepted_at: '2026-12-01T08:00:00Z' }],
    error: null,
  })
  /** Ten (or `sent`) sent this month by a company with the cap, open charges and subscription given, in the order they are read. */
  function tenSent(overrides: Partial<PeppolAccessRow>, consents: { data: unknown[]; error: null }, subscription: 'active' | 'past_due' = 'active', sent = 10) {
    enqueue({ data: row(overrides), error: null })
    enqueue({ data: null, error: null, count: sent })
    enqueue({ data: null, error: null, count: 0 })
    enqueue(consents)
    enqueue({ data: { status: subscription, stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_1' }, error: null })
  }
  const check = () => checkPeppolSendPermission({ service, companyId: 'company-1' })

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    vi.stubEnv('USAGE_BILLING_KINDS', 'peppol_send')
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('is the cap the plan rule sets: what a month includes', () => {
    expect(PEPPOL_MONTHLY_SENDS).toBe(USAGE_PRICES.peppol_send.includedPerMonth)
  })

  it('stops at 10 while the charge is not open', async () => {
    tenSent({ max_sends: PEPPOL_MONTHLY_SENDS }, { data: [], error: null })
    expect(await check()).toMatchObject({ ok: false, code: 'PEPPOL_SEND_LIMIT_REACHED', summary: { max_sends: 10, remaining_sends: 0 } })
  })

  it('no longer stops at 10 once it is open, at the price of a company with Peppol in its plan and of one with the add-on', async () => {
    tenSent({ max_sends: PEPPOL_MONTHLY_SENDS, included_in_plan: true }, consent(100))
    expect(await check()).toEqual({ ok: true, remaining: PEPPOL_SENDS_SAFETY_CEILING - 10 })
    reset()
    tenSent({ max_sends: PEPPOL_MONTHLY_SENDS, included_in_plan: false }, consent(200))
    expect(await check()).toEqual({ ok: true, remaining: PEPPOL_SENDS_SAFETY_CEILING - 10 })
  })

  it('shows the safety ceiling once it is open, so the editor and a bulk send plan past 10', async () => {
    tenSent({ max_sends: PEPPOL_MONTHLY_SENDS }, consent(100))
    expect(await getPeppolAccessSummary({ supabase: service, service, companyId: 'company-1' }))
      .toMatchObject({ send_enabled: true, max_sends: PEPPOL_SENDS_SAFETY_CEILING, sent_count: 10, remaining_sends: PEPPOL_SENDS_SAFETY_CEILING - 10 })
  })

  it('stops at the safety ceiling', async () => {
    tenSent({ max_sends: PEPPOL_MONTHLY_SENDS }, consent(100), 'active', PEPPOL_SENDS_SAFETY_CEILING)
    expect(await check()).toMatchObject({ ok: false, code: 'PEPPOL_SEND_LIMIT_REACHED', summary: { max_sends: PEPPOL_SENDS_SAFETY_CEILING, remaining_sends: 0 } })
  })

  it('still stops when the charge was opened at less than today\'s price', async () => {
    tenSent({ max_sends: PEPPOL_MONTHLY_SENDS, included_in_plan: false }, consent(100))
    expect(await check()).toMatchObject({ ok: false, code: 'PEPPOL_SEND_LIMIT_REACHED' })
  })

  it('still stops while e-invoices are not billed', async () => {
    vi.stubEnv('USAGE_BILLING_KINDS', '')
    tenSent({ max_sends: PEPPOL_MONTHLY_SENDS }, consent(100))
    expect(await check()).toMatchObject({ ok: false, code: 'PEPPOL_SEND_LIMIT_REACHED' })
  })

  it('still stops a company nobody pays for, so a bulk send emails instead of planning a refused e-invoice', async () => {
    tenSent({ max_sends: PEPPOL_MONTHLY_SENDS }, consent(100), 'past_due')
    expect(await check()).toMatchObject({ ok: false, code: 'PEPPOL_SEND_LIMIT_REACHED', summary: { remaining_sends: 0 } })
  })

  it('holds a cap the operators set to something else, open charge or not', async () => {
    for (const cap of [0, 5]) {
      for (const consents of [consent(100), { data: [], error: null }]) {
        reset()
        tenSent({ max_sends: cap }, consents)
        expect(await check()).toMatchObject({ ok: false, code: 'PEPPOL_SEND_LIMIT_REACHED', summary: { max_sends: cap } })
      }
    }
  })
})

describe('peppolSendPeriodStart', () => {
  it('starts the period at midnight on the 1st in Stockholm, summer and winter time', () => {
    expect(peppolSendPeriodStart(new Date('2026-10-18T10:00:00Z'))).toBe('2026-09-30T22:00:00.000Z')
    expect(peppolSendPeriodStart(new Date('2026-11-18T10:00:00Z'))).toBe('2026-10-31T23:00:00.000Z')
  })

  it('follows the Stockholm calendar near midnight on the 1st', () => {
    // 23:30Z on 31 October is already 00:30 on 1 November in Stockholm.
    expect(peppolSendPeriodStart(new Date('2026-10-31T23:30:00Z'))).toBe('2026-10-31T23:00:00.000Z')
    // 22:30Z on 31 October is still October in Stockholm.
    expect(peppolSendPeriodStart(new Date('2026-10-31T22:30:00Z'))).toBe('2026-09-30T22:00:00.000Z')
  })
})

describe('countPeppolSends', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
  })

  it('counts transmissions submitted this calendar month, plus unstamped ones created this month', async () => {
    enqueue({ data: null, error: null, count: 4 })
    enqueue({ data: null, error: null, count: 1 })
    const count = await countPeppolSends(service, 'company-1', new Date('2026-10-18T10:00:00Z'))
    expect(count).toBe(5)
    const query = calls.filter((c) => c.table === 'peppol_deliveries')
    expect(query.filter((c) => c.method === 'eq').map((c) => c.args)).toEqual([['company_id', 'company-1'], ['company_id', 'company-1']])
    expect(query.filter((c) => c.method === 'not').map((c) => c.args)).toEqual([['provider_submission_id', 'is', null], ['provider_submission_id', 'is', null]])
    expect(query.filter((c) => c.method === 'gte').map((c) => c.args)).toEqual([
      ['submitted_at', '2026-09-30T22:00:00.000Z'],
      ['created_at', '2026-09-30T22:00:00.000Z'],
    ])
    expect(query.find((c) => c.method === 'is')?.args).toEqual(['submitted_at', null])
  })

  it('throws when either count fails', async () => {
    enqueue({ data: null, error: { message: 'boom' } })
    await expect(countPeppolSends(service, 'company-1')).rejects.toThrow('boom')
  })

  it('names the code or HTTP status when a refused count carries no message (crm#1641)', async () => {
    // A count is a HEAD request: a refusal has no body, so PostgREST's message is empty.
    enqueue({ data: null, error: { message: '', code: '42501' } })
    await expect(countPeppolSends(service, 'company-1')).rejects.toThrow('Failed to count Peppol sends: 42501')
    reset()
    enqueue({ data: null, error: { message: '', code: '' } })
    await expect(countPeppolSends(service, 'company-1')).rejects.toThrow(/^Failed to count Peppol sends: HTTP \S+$/)
  })
})

describe('requestPeppolAccess / setPeppolAccess', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
  })

  it('creates a request with the receiving choice, is idempotent on a second ask, and refuses when already enabled', async () => {
    enqueue({ data: null, error: null })
    enqueue({ data: row({ status: 'requested', enabled_at: null }), error: null })
    const first = await requestPeppolAccess({ service, companyId: 'company-1', userId: 'user-1', note: 'offentlig sektor', wantsReceiving: true })
    expect(first).toMatchObject({ ok: true, created: true })
    const upsert = calls.find((c) => c.method === 'upsert')?.args[0] as Record<string, unknown>
    expect(upsert).toMatchObject({
      company_id: 'company-1',
      status: 'requested',
      requested_by: 'user-1',
      request_note: 'offentlig sektor',
      receive_enabled: true,
    })

    enqueue({ data: row({ status: 'requested', enabled_at: null }), error: null })
    expect(await requestPeppolAccess({ service, companyId: 'company-1', userId: 'user-1', note: null, wantsReceiving: false })).toMatchObject({ ok: true, created: false })

    enqueue({ data: row(), error: null })
    expect(await requestPeppolAccess({ service, companyId: 'company-1', userId: 'user-1', note: null, wantsReceiving: false })).toEqual({ ok: false, code: 'PEPPOL_ACCESS_ALREADY_ENABLED' })
  })

  it('keeps a row the operators disabled disabled: asking again goes through support', async () => {
    enqueue({ data: row({ status: 'disabled', disabled_at: '2026-11-14T10:00:00.000Z' }), error: null })
    expect(await requestPeppolAccess({ service, companyId: 'company-1', userId: 'user-1', note: null, wantsReceiving: false }))
      .toEqual({ ok: false, code: 'PEPPOL_ACCESS_DISABLED' })
    expect(calls.some((c) => c.method === 'upsert')).toBe(false)
  })

  it('grants with a cap and receiving flag, and disables without touching the cap', async () => {
    enqueue({ data: row({ max_sends: 25, receive_enabled: true }), error: null })
    await setPeppolAccess({ service, companyId: 'company-1', status: 'enabled', maxSends: 25, receiveEnabled: true, by: 'anna' })
    const granted = calls.find((c) => c.method === 'upsert')?.args[0] as Record<string, unknown>
    expect(granted).toMatchObject({ status: 'enabled', max_sends: 25, receive_enabled: true, enabled_by: 'anna', disabled_at: null })
    expect(typeof granted.enabled_at).toBe('string')

    reset()
    enqueue({ data: row({ status: 'disabled', disabled_at: 'x' }), error: null })
    await setPeppolAccess({ service, companyId: 'company-1', status: 'disabled', by: 'anna' })
    const disabled = calls.find((c) => c.method === 'upsert')?.args[0] as Record<string, unknown>
    expect(disabled.status).toBe('disabled')
    expect(disabled.max_sends).toBeUndefined()
    expect(typeof disabled.disabled_at).toBe('string')
  })
})

describe('peppolConnectionState', () => {
  it('reads send-only access without a registration as sending, not off (the Kopplingar row)', () => {
    const access = summarizePeppolAccess(row({ status: 'enabled', receive_enabled: false, max_sends: 10 }), 0)
    expect(peppolConnectionState(access, null)).toBe('sending')
  })

  it('reads a published or publishing registration as receiving', () => {
    const access = summarizePeppolAccess(row({ receive_enabled: true }), 0)
    expect(peppolConnectionState(access, 'registered')).toBe('receiving')
    expect(peppolConnectionState(access, 'pending')).toBe('receiving')
  })

  it('reads send and receive access before the registration as sending', () => {
    const access = summarizePeppolAccess(row({ receive_enabled: true }), 0)
    expect(peppolConnectionState(access, null)).toBe('sending')
    expect(peppolConnectionState(access, 'deregistered')).toBe('sending')
  })

  it('reads no, requested or disabled access as off', () => {
    expect(peppolConnectionState(null, null)).toBe('off')
    expect(peppolConnectionState(summarizePeppolAccess(null, 0), null)).toBe('off')
    expect(peppolConnectionState(summarizePeppolAccess(row({ status: 'requested' }), 0), null)).toBe('off')
    expect(peppolConnectionState(summarizePeppolAccess(row({ status: 'disabled' }), 0), 'failed')).toBe('off')
  })

  it('peppolReceivingOn is true only for registered and pending', () => {
    expect(peppolReceivingOn('registered')).toBe(true)
    expect(peppolReceivingOn('pending')).toBe(true)
    expect(peppolReceivingOn('failed')).toBe(false)
    expect(peppolReceivingOn(null)).toBe(false)
  })
})
