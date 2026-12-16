import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'

const mail = vi.hoisted(() => ({ isConfigured: vi.fn(), sendEmail: vi.fn() }))
vi.mock('@/lib/email/service', () => ({ getEmailService: vi.fn().mockResolvedValue(mail) }))
const chargeMails = vi.hoisted(() => ({ sendUsageChargeMail: vi.fn(), sendUsageChargeReceipt: vi.fn() }))
vi.mock('@/lib/usage/charge-mails', () => chargeMails)

import { allowanceExceededMessage, bankPaymentsAllowanceRefusal, requestMoreBankPayments, swedishMonthName } from '../allowance'
import { createPayrollFakeDb } from '@/lib/salary/__tests__/payroll-fake-db'
import { BANK_PAYMENTS_SAFETY_CEILING } from '../usage'
import { paymentOrderRow } from './payment-order-row'

const COMPANY = 'c0000000-0000-4000-8000-000000000001'
const USER = 'u0000000-0000-4000-8000-000000000001'

function sent(n: number, prefix = 's') {
  return Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i}`, cash_account_id: 'a1' }))
}

function log() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never
}

describe('bankPaymentsAllowanceRefusal', () => {
  it('lets a signing under the cap and one that lands exactly on it through', async () => {
    const under = createTableMockSupabase({ payment_orders: { data: sent(5) } })
    expect(await bankPaymentsAllowanceRefusal(under.supabase as unknown as SupabaseClient, COMPANY, ['n1', 'n2'], '2026-10')).toBeNull()
    const at = createTableMockSupabase({ payment_orders: { data: sent(8) } })
    expect(await bankPaymentsAllowanceRefusal(at.supabase as unknown as SupabaseClient, COMPANY, ['n1', 'n2'], '2026-10')).toBeNull()
  })

  it('refuses a signing that passes the cap, with the numbers and the Swedish sentence', async () => {
    const db = createTableMockSupabase({ payment_orders: { data: sent(9) } })
    const refusal = await bankPaymentsAllowanceRefusal(db.supabase as unknown as SupabaseClient, COMPANY, ['n1', 'n2', 'n2'], '2026-10')
    expect(refusal).toEqual({
      ok: false,
      code: 'BANK_PAYMENTS_ALLOWANCE_EXCEEDED',
      details: { period: '2026-10', used: 9, included: 10, cap: 10, extra_offered: false, billed: false, subscription_required: false, subscription_starting: false, unit_price_ore: 200, remaining: 1, requested: 2 },
      messageSv: 'Ni har använt 9 av 10 betalningar som ingår i oktober. Välj högst 1 betalning, eller begär fler under Inställningar, Kopplingar, Betalningar via banken.',
    })
  })

  it('counts an order of this signing that already reached the bank once, as part of the signing (a restart)', async () => {
    // 10 sent this month, two of them the waiting payments being signed again.
    const db = createTableMockSupabase({ payment_orders: { data: [...sent(8), { id: 'w1', cash_account_id: 'a1' }, { id: 'w2', cash_account_id: 'a1' }] } })
    expect(await bankPaymentsAllowanceRefusal(db.supabase as unknown as SupabaseClient, COMPANY, ['w1', 'w2'], '2026-10')).toBeNull()
    const over = createTableMockSupabase({ payment_orders: { data: [...sent(9), { id: 'w1', cash_account_id: 'a1' }, { id: 'w2', cash_account_id: 'a1' }] } })
    expect(await bankPaymentsAllowanceRefusal(over.supabase as unknown as SupabaseClient, COMPANY, ['w1', 'w2'], '2026-10')).toMatchObject({
      code: 'BANK_PAYMENTS_ALLOWANCE_EXCEEDED',
      details: { used: 9, included: 10, remaining: 1, requested: 2 },
    })
  })

  it('counts the month\'s payments by when they were sent, so drafts from last month do not reopen the cap (#127)', async () => {
    // Ten drafted in October, all sent in November.
    const { supabase } = createPayrollFakeDb({
      payment_orders: Array.from({ length: 10 }, (_, i) =>
        paymentOrderRow(COMPANY, `s${i}`, { created: '2026-10-28T08:00:00.000Z', sent: `2026-11-0${(i % 5) + 1}T09:00:00.000Z` }),
      ),
    })
    expect(await bankPaymentsAllowanceRefusal(supabase, COMPANY, ['n1'], '2026-11')).toMatchObject({
      code: 'BANK_PAYMENTS_ALLOWANCE_EXCEEDED',
      details: { period: '2026-11', used: 10, included: 10, remaining: 0, requested: 1 },
    })
    // October sent none of them, so it still has room.
    expect(await bankPaymentsAllowanceRefusal(supabase, COMPANY, ['n1'], '2026-10')).toBeNull()
  })

  it('follows the company\'s own allowance, and an allowance of 0 refuses every payment', async () => {
    const raised = createTableMockSupabase({ payment_orders: { data: sent(30) }, company_bank_payment_allowances: { data: { monthly_payments: 40 } } })
    expect(await bankPaymentsAllowanceRefusal(raised.supabase as unknown as SupabaseClient, COMPANY, ['n1'], '2026-10')).toBeNull()
    const stopped = createTableMockSupabase({ payment_orders: { data: [] }, company_bank_payment_allowances: { data: { monthly_payments: 0 } } })
    const refusal = await bankPaymentsAllowanceRefusal(stopped.supabase as unknown as SupabaseClient, COMPANY, ['n1'], '2026-10')
    expect(refusal?.details).toEqual({ period: '2026-10', used: 0, included: 0, cap: 0, extra_offered: false, billed: false, subscription_required: false, subscription_starting: false, unit_price_ore: 200, remaining: 0, requested: 1 })
  })
})

describe('bankPaymentsAllowanceRefusal while extra payments are billed', () => {
  afterEach(() => {
    delete process.env.USAGE_BILLING_KINDS
  })

  const accepted = { data: [{ company_id: COMPANY, kind: 'bank_payment', unit_price_ore: 200, included: 10, accepted_by: 'u1', accepted_at: '2026-10-02T08:00:00Z' }] }
  // A subscription of its own: what lets more than what is included be accepted.
  const paying = {
    company_subscriptions: { data: { status: 'active', stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_1' } },
    company_settings: { data: { is_sandbox: false } },
  }

  it('stops at what is included until the charge is open, and says what more would cost and where to ask', async () => {
    process.env.USAGE_BILLING_KINDS = 'bank_payment'
    const db = createTableMockSupabase({ payment_orders: { data: sent(10) }, ...paying })
    const refusal = await bankPaymentsAllowanceRefusal(db.supabase as unknown as SupabaseClient, COMPANY, ['n1'], '2026-10')
    expect(refusal).toEqual({
      ok: false,
      code: 'BANK_PAYMENTS_ALLOWANCE_EXCEEDED',
      details: { period: '2026-10', used: 10, included: 10, cap: 10, extra_offered: true, billed: false, subscription_required: false, subscription_starting: false, unit_price_ore: 200, remaining: 0, requested: 1 },
      messageSv:
        'Ni har använt 10 av 10 betalningar som ingår i oktober. Fler kostar 2,00 kr st. Slå på fler under Inställningar, Kopplingar, Betalningar via banken.',
    })
  })

  it('lets payments above what is included through once the charge is open, up to the safety ceiling', async () => {
    process.env.USAGE_BILLING_KINDS = 'bank_payment'
    const db = createTableMockSupabase({ payment_orders: { data: sent(30) }, usage_consents: accepted, ...paying })
    expect(await bankPaymentsAllowanceRefusal(db.supabase as unknown as SupabaseClient, COMPANY, ['n1', 'n2'], '2026-10')).toBeNull()
  })

  it('refuses at the ceiling and says it is the ceiling, not what is included', async () => {
    process.env.USAGE_BILLING_KINDS = 'bank_payment'
    const db = createTableMockSupabase({ payment_orders: { data: sent(BANK_PAYMENTS_SAFETY_CEILING - 1) }, usage_consents: accepted, ...paying })
    const refusal = await bankPaymentsAllowanceRefusal(db.supabase as unknown as SupabaseClient, COMPANY, ['n1', 'n2'], '2026-10')
    expect(refusal).toMatchObject({
      code: 'BANK_PAYMENTS_ALLOWANCE_EXCEEDED',
      details: { used: 499, included: 10, cap: 500, extra_offered: true, billed: true, remaining: 1, requested: 2 },
      messageSv: 'Ni har skickat 499 betalningar i oktober, och taket är 500 i månaden. Välj högst 1 betalning, eller begär fler under Inställningar, Kopplingar, Betalningar via banken.',
    })
  })

  it('stops a company without a subscription of its own at what is included, accepted or not, and says a subscription is needed', async () => {
    process.env.USAGE_BILLING_KINDS = 'bank_payment'
    const trial = { company_subscriptions: { data: null }, company_settings: { data: { is_sandbox: false } } }
    const db = createTableMockSupabase({ payment_orders: { data: sent(10) }, usage_consents: accepted, ...trial })
    const refusal = await bankPaymentsAllowanceRefusal(db.supabase as unknown as SupabaseClient, COMPANY, ['n1'], '2026-10')
    expect(refusal).toEqual({
      ok: false,
      code: 'BANK_PAYMENTS_ALLOWANCE_EXCEEDED',
      details: {
        period: '2026-10',
        used: 10,
        included: 10,
        cap: 10,
        extra_offered: false,
        billed: false,
        subscription_required: true,
        subscription_starting: false,
        unit_price_ore: 200,
        remaining: 0,
        requested: 1,
      },
      messageSv: 'Ni har använt 10 av 10 betalningar som ingår i oktober. Fler kostar 2,00 kr st och kräver ett abonnemang. Starta det under Inställningar, Abonnemang.',
    })
  })

  it('lets a company whose subscription was started during the trial send past what is included once the charge is open', async () => {
    process.env.USAGE_BILLING_KINDS = 'bank_payment'
    // Started during the product trial: Stripe holds it trialing until the deferred first charge.
    const starting = {
      company_subscriptions: { data: { status: 'trialing', stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_1' } },
      company_settings: { data: { is_sandbox: false } },
    }
    const open = createTableMockSupabase({ payment_orders: { data: sent(10) }, usage_consents: accepted, ...starting })
    expect(await bankPaymentsAllowanceRefusal(open.supabase as unknown as SupabaseClient, COMPANY, ['n1'], '2026-10')).toBeNull()
    // Not open yet: it is asked to request more, like any paying company, never to start a subscription.
    const closed = createTableMockSupabase({ payment_orders: { data: sent(10) }, ...starting })
    const refusal = await bankPaymentsAllowanceRefusal(closed.supabase as unknown as SupabaseClient, COMPANY, ['n1'], '2026-10')
    expect(refusal?.details).toMatchObject({ extra_offered: true, billed: false, subscription_required: false, subscription_starting: false })
    expect(refusal?.messageSv).toBe(
      'Ni har använt 10 av 10 betalningar som ingår i oktober. Fler kostar 2,00 kr st. Slå på fler under Inställningar, Kopplingar, Betalningar via banken.',
    )
  })

  it('names the month in Swedish and drops the choice when nothing remains', () => {
    expect(swedishMonthName('2026-01')).toBe('januari')
    expect(swedishMonthName('2026-12')).toBe('december')
    expect(allowanceExceededMessage({ period: '2026-11', used: 10, included: 10, cap: 10, extra_offered: false, billed: false, subscription_required: false, subscription_starting: false, unit_price_ore: 200, remaining: 0, requested: 3 })).toBe(
      'Ni har använt 10 av 10 betalningar som ingår i november. Begär fler under Inställningar, Kopplingar, Betalningar via banken.',
    )
    expect(allowanceExceededMessage({ period: '2026-10', used: 6, included: 10, cap: 10, extra_offered: false, billed: false, subscription_required: false, subscription_starting: false, unit_price_ore: 200, remaining: 4, requested: 5 })).toBe(
      'Ni har använt 6 av 10 betalningar som ingår i oktober. Välj högst 4 betalningar, eller begär fler under Inställningar, Kopplingar, Betalningar via banken.',
    )
  })
})

describe('requestMoreBankPayments', () => {
  beforeEach(() => {
    mail.isConfigured.mockReset().mockReturnValue(true)
    mail.sendEmail.mockReset().mockResolvedValue({ success: true, messageId: 'm-1' })
  })

  it('stores the request and mails support with the company, the requester, the month and what is wanted', async () => {
    const db = createTableMockSupabase({
      bank_payment_allowance_requests: [{ data: [] }, { data: { id: 'r-1', created_at: '2026-10-14T10:00:00.000Z' } }],
      payment_orders: { data: sent(10) },
      companies: { data: { name: 'Bygg AB', org_number: '556677-8899' } },
    })
    const result = await requestMoreBankPayments(
      db.supabase as unknown as SupabaseClient,
      { companyId: COMPANY, userId: USER, email: 'anna@bygg.se', log: log() },
      { monthlyPaymentsWanted: 40, message: 'Vi betalar <många> leverantörer' },
      new Date('2026-10-14T10:00:00.000Z'),
    )
    expect(result).toEqual({ ok: true, created: true, data: { request_id: 'r-1', created_at: '2026-10-14T10:00:00.000Z', opened: false, asked: 'support' } })
    expect(db.payloads('bank_payment_allowance_requests', 'insert')).toEqual([
      { company_id: COMPANY, requested_by: USER, monthly_payments_wanted: 40, message: 'Vi betalar <många> leverantörer' },
    ])
    // Only an open request younger than a day stops a new one.
    expect(db.findCall('bank_payment_allowance_requests', 'is')).toEqual(['handled_at', null])
    expect(db.findCall('bank_payment_allowance_requests', 'gte')).toEqual(['created_at', '2026-10-13T10:00:00.000Z'])
    const sentMail = mail.sendEmail.mock.calls[0]![0] as { to: string; subject: string; text: string; html: string; replyTo?: string }
    expect(sentMail.replyTo).toBe('anna@bygg.se')
    expect(sentMail.subject).toContain('Bygg AB')
    for (const part of ['Bygg AB', '556677-8899', 'anna@bygg.se', '10 av 10', 'Önskat per månad: 40', 'Vi betalar <många> leverantörer']) {
      expect(sentMail.text).toContain(part)
    }
    expect(sentMail.html).toContain('&lt;många&gt;')
    expect(sentMail.html).not.toContain('<många>')
  })

  it('refuses a second request while an unanswered one is younger than a day, and sends nothing', async () => {
    const db = createTableMockSupabase({
      bank_payment_allowance_requests: { data: [{ id: 'r-0', created_at: '2026-10-14T08:00:00.000Z' }] },
    })
    const result = await requestMoreBankPayments(
      db.supabase as unknown as SupabaseClient,
      { companyId: COMPANY, userId: USER, email: 'anna@bygg.se', log: log() },
      { monthlyPaymentsWanted: 40, message: null },
    )
    expect(result).toEqual({ ok: false, code: 'BANK_PAYMENTS_ALLOWANCE_REQUEST_OPEN', details: { requested_at: '2026-10-14T08:00:00.000Z' } })
    expect(db.payloads('bank_payment_allowance_requests', 'insert')).toEqual([])
    expect(mail.sendEmail).not.toHaveBeenCalled()
  })

  it('removes the request again when the mail is not sent, so it can be asked again', async () => {
    mail.sendEmail.mockResolvedValue({ success: false, error: 'provider down' })
    const db = createTableMockSupabase({
      bank_payment_allowance_requests: [{ data: [] }, { data: { id: 'r-2', created_at: '2026-10-14T10:00:00.000Z' } }, { data: null }],
      payment_orders: { data: [] },
      companies: { data: { name: 'Bygg AB', org_number: '556677-8899' } },
    })
    const result = await requestMoreBankPayments(
      db.supabase as unknown as SupabaseClient,
      { companyId: COMPANY, userId: USER, email: null, log: log() },
      { monthlyPaymentsWanted: 20, message: null },
    )
    expect(result).toEqual({ ok: false, code: 'BANK_PAYMENTS_ALLOWANCE_REQUEST_NOT_SENT' })
    expect(db.findCalls('bank_payment_allowance_requests', 'delete')).toHaveLength(1)
    expect(db.findCalls('bank_payment_allowance_requests', 'eq')).toContainEqual(['id', 'r-2'])
  })

  it('writes nothing when no mail can be sent at all', async () => {
    mail.isConfigured.mockReturnValue(false)
    const db = createTableMockSupabase({ bank_payment_allowance_requests: { data: [] } })
    const result = await requestMoreBankPayments(
      db.supabase as unknown as SupabaseClient,
      { companyId: COMPANY, userId: USER, email: null, log: log() },
      { monthlyPaymentsWanted: 20, message: null },
    )
    expect(result).toEqual({ ok: false, code: 'BANK_PAYMENTS_ALLOWANCE_REQUEST_NOT_SENT' })
    expect(db.payloads('bank_payment_allowance_requests', 'insert')).toEqual([])
  })
})

describe('requestMoreBankPayments for a company with a payer', () => {
  afterEach(() => {
    delete process.env.USAGE_BILLING_KINDS
  })
  beforeEach(() => {
    process.env.USAGE_BILLING_KINDS = 'bank_payment'
    mail.isConfigured.mockReset().mockReturnValue(true)
    mail.sendEmail.mockReset().mockResolvedValue({ success: true, messageId: 'm-1' })
  })

  const NOW = new Date('2026-10-14T10:00:00.000Z')
  const paying = {
    company_subscriptions: { data: { status: 'active', stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_1' } },
    company_settings: { data: { is_sandbox: false } },
    companies: { data: { name: 'Bygg AB', org_number: '556677-8899' } },
  }
  const opened = { company_id: COMPANY, kind: 'bank_payment', unit_price_ore: 200, included: 10, accepted_by: USER, accepted_at: NOW.toISOString() }

  function db(overrides: Record<string, unknown> = {}) {
    return createTableMockSupabase({
      // The month's sent orders, and the count of those waiting for a signature.
      payment_orders: (calls) => (calls.some((c) => c.method === 'eq' && c.args[0] === 'status') ? { count: 0 } : { data: sent(10) }),
      // Read before (nothing open), the day's count, closed and written, read again after (open).
      usage_consents: [{ data: [] }, { count: 0 }, { data: null }, { data: null }, { data: [opened] }],
      bank_payment_allowance_requests: [{ data: null }, { data: { id: 'r-9', created_at: NOW.toISOString() } }],
      ...paying,
      ...overrides,
    })
  }

  it('opens the charge at once at today\'s price, names who accepted it, and stores the request as handled', async () => {
    const mock = db()
    const result = await requestMoreBankPayments(
      mock.supabase as unknown as SupabaseClient,
      { companyId: COMPANY, userId: USER, email: 'anna@bygg.se', log: log() },
      { monthlyPaymentsWanted: null, message: null },
      NOW,
    )
    expect(result).toMatchObject({ ok: true, created: true, data: { request_id: 'r-9', opened: true, usage: { billed_above_included: true, cap_payments: BANK_PAYMENTS_SAFETY_CEILING } } })
    expect(mock.payloads('usage_consents', 'insert')).toEqual([
      { company_id: COMPANY, kind: 'bank_payment', unit_price_ore: 200, included: 10, accepted_by: USER, accepted_at: NOW.toISOString() },
    ])
    // A row at an older price is closed first: one open row per company and kind.
    expect(mock.payloads('usage_consents', 'update')).toEqual([{ revoked_at: NOW.toISOString(), revoked_by: USER }])
    expect(mock.payloads('bank_payment_allowance_requests', 'update')).toEqual([{ handled_at: NOW.toISOString() }])
    expect(mock.payloads('bank_payment_allowance_requests', 'insert')).toEqual([
      { company_id: COMPANY, requested_by: USER, monthly_payments_wanted: null, message: null, created_at: NOW.toISOString(), handled_at: NOW.toISOString() },
    ])
    const notice = mail.sendEmail.mock.calls[0]![0] as { subject: string; text: string }
    expect(notice.subject).toContain('Fler betalningar öppnade')
    expect(chargeMails.sendUsageChargeReceipt).toHaveBeenCalledWith(mock.supabase, expect.objectContaining({ userId: USER }), 'on', { kind: 'bank_payment', included: 10, unitPriceOre: 200 }, { kind: 'subscription' })
    expect(notice.text).toContain('Avgiften öppnades direkt: 2,00 kr st över 10 i månaden. Inget att göra.')
  })

  it('opens even while an earlier request waits, and closes that one too', async () => {
    const mock = db()
    const result = await requestMoreBankPayments(
      mock.supabase as unknown as SupabaseClient,
      { companyId: COMPANY, userId: USER, email: null, log: log() },
      { monthlyPaymentsWanted: null, message: null },
      NOW,
    )
    expect(result).toMatchObject({ ok: true, data: { opened: true } })
    // The open-request check that refuses an asking company is not on this path.
    expect(mock.findCalls('bank_payment_allowance_requests', 'gte')).toEqual([])
    expect(mock.findCalls('bank_payment_allowance_requests', 'is')).toContainEqual(['handled_at', null])
  })

  it('turns the charge on only so many times a day', async () => {
    const mock = db({ usage_consents: [{ data: [] }, { count: 5 }] })
    const result = await requestMoreBankPayments(
      mock.supabase as unknown as SupabaseClient,
      { companyId: COMPANY, userId: USER, email: null, log: log() },
      { monthlyPaymentsWanted: null, message: null },
      NOW,
    )
    expect(result).toMatchObject({ ok: false, code: 'RATE_LIMITED' })
    expect(mock.payloads('usage_consents', 'insert')).toEqual([])
    expect(mock.payloads('usage_consents', 'update')).toEqual([])
  })

  it('keeps the charge open when the notice to support cannot be sent', async () => {
    mail.sendEmail.mockResolvedValue({ success: false, error: 'provider down' })
    const mock = db()
    const result = await requestMoreBankPayments(
      mock.supabase as unknown as SupabaseClient,
      { companyId: COMPANY, userId: USER, email: null, log: log() },
      { monthlyPaymentsWanted: null, message: null },
      NOW,
    )
    expect(result).toMatchObject({ ok: true, data: { opened: true } })
    expect(mock.findCalls('bank_payment_allowance_requests', 'delete')).toEqual([])
    expect(mock.findCalls('usage_consents', 'delete')).toEqual([])
  })

  it('opens without a mail service at all', async () => {
    mail.isConfigured.mockReturnValue(false)
    const mock = db()
    const result = await requestMoreBankPayments(
      mock.supabase as unknown as SupabaseClient,
      { companyId: COMPANY, userId: USER, email: null, log: log() },
      { monthlyPaymentsWanted: null, message: null },
      NOW,
    )
    expect(result).toMatchObject({ ok: true, data: { opened: true } })
    expect(mail.sendEmail).not.toHaveBeenCalled()
  })

  it('asks the byrå instead of opening when the byrå pays and the person is not one of its own', async () => {
    chargeMails.sendUsageChargeMail.mockReset().mockResolvedValue(true)
    const mock = db({
      company_subscriptions: { data: null },
      companies: { data: { name: 'Klient AB', org_number: null, team_id: 'team-1' } },
      teams: { data: { name: 'Byrån AB', kind: 'byra' } },
      capability_grants: { data: [{ expires_at: null }] },
      company_members: { data: [{ user_id: 'boss', role: 'admin' }] },
      profiles: { data: [{ id: 'boss', email: 'boss@byran.se', deleted_at: null }] },
      team_members: [{ data: [] }, { data: [{ user_id: 'boss' }] }],
      usage_consents: { data: [] },
      bank_payment_allowance_requests: [{ data: [] }, { data: { id: 'r-b', created_at: NOW.toISOString() } }],
    })
    const result = await requestMoreBankPayments(
      mock.supabase as unknown as SupabaseClient,
      { companyId: COMPANY, userId: USER, email: null, log: log() },
      { monthlyPaymentsWanted: null, message: null },
      NOW,
    )
    expect(result).toEqual({ ok: true, created: true, data: { request_id: 'r-b', created_at: NOW.toISOString(), opened: false, asked: 'deciders' } })
    expect(mock.payloads('usage_consents', 'insert')).toEqual([])
    expect(chargeMails.sendUsageChargeMail).toHaveBeenCalledWith(
      mock.supabase,
      expect.objectContaining({ mail: 'ask', kind: 'bank_payment', recipients: [{ userId: 'boss', email: 'boss@byran.se' }] }),
    )
    expect(mail.sendEmail).not.toHaveBeenCalled()
  })

  it('asks instead of opening for a company without a payer: nothing is opened and support is mailed', async () => {
    const mock = createTableMockSupabase({
      payment_orders: { data: sent(10) },
      company_subscriptions: { data: null },
      company_settings: { data: { is_sandbox: false } },
      companies: { data: { name: 'Bygg AB', org_number: '556677-8899' } },
      bank_payment_allowance_requests: [{ data: [] }, { data: { id: 'r-3', created_at: NOW.toISOString() } }],
    })
    const result = await requestMoreBankPayments(
      mock.supabase as unknown as SupabaseClient,
      { companyId: COMPANY, userId: USER, email: null, log: log() },
      { monthlyPaymentsWanted: 30, message: null },
      NOW,
    )
    expect(result).toEqual({ ok: true, created: true, data: { request_id: 'r-3', created_at: NOW.toISOString(), opened: false, asked: 'support' } })
    expect(mock.payloads('usage_consents', 'insert')).toEqual([])
    expect((mail.sendEmail.mock.calls[0]![0] as { text: string }).text).toContain('Höj taket i company_bank_payment_allowances')
  })
})
