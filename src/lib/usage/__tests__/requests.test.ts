import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import type { CompanyRole } from '@/types'
import type { UsageKind } from '../kinds'

const mail = vi.hoisted(() => ({ isConfigured: vi.fn(), sendEmail: vi.fn() }))
vi.mock('@/lib/email/service', () => ({ getEmailService: vi.fn().mockResolvedValue(mail) }))
const countMock = vi.hoisted(() => vi.fn())
const waitingMock = vi.hoisted(() => vi.fn())
vi.mock('../counters', () => ({
  countCompanyUsage: (...args: unknown[]) => countMock(...args),
  countCompanyWaitingUsage: (...args: unknown[]) => waitingMock(...args),
}))
// The mails to the people who decide have their own test (charge-mails.test.ts): here, who gets which.
const askMock = vi.hoisted(() => vi.fn())
const receiptMock = vi.hoisted(() => vi.fn())
vi.mock('../charge-mails', () => ({
  sendUsageChargeMail: (...args: unknown[]) => askMock(...args),
  sendUsageChargeReceipt: (...args: unknown[]) => receiptMock(...args),
}))
const planRuleMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/invoices/peppol-plan-rule', () => ({ applyPeppolPlanRule: (...args: unknown[]) => planRuleMock(...args) }))
// The company's price is the real one unless a test sets another (a kind whose price is gone).
const priceOverride = vi.hoisted(() => ({ value: undefined as number | null | undefined }))
vi.mock('../peppol-addon', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../peppol-addon')>()
  return {
    ...actual,
    companyUnitPriceOre: (...args: Parameters<typeof actual.companyUnitPriceOre>) =>
      priceOverride.value === undefined ? actual.companyUnitPriceOre(...args) : Promise.resolve(priceOverride.value),
  }
})

import { USAGE_CHARGE_ON_PER_DAY } from '../consent'
import { mayOpenUsageCharge } from '../openers'
import { askForMoreUsage, closeUsageCharge, requestMoreUsage } from '../requests'

const COMPANY = 'c0000000-0000-4000-8000-000000000001'
const USER = 'u0000000-0000-4000-8000-000000000001'
const NOW = new Date('2026-11-14T10:00:00.000Z')
const AT = NOW.toISOString()
const PAYING = {
  company_subscriptions: { data: { status: 'active', stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_1' } },
  company_settings: { data: { is_sandbox: false } },
}
/** No subscription, no byrå, no agreement: nobody pays for the company. */
const NOT_PAYING = {
  company_subscriptions: { data: null },
  company_settings: { data: { is_sandbox: false } },
}
/** A charge that is not open yet: the open read, the day's count, the close, the insert. */
const NO_CHARGE = [{ data: [] }, { count: 0 }, { data: null }, { data: null }]
/** The requests of an opening: earlier ones marked handled, then the press stored. */
const opened = (id: string) => [{ data: null }, { data: { id, created_at: AT } }]

function log() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}

/** The person who pressed: an owner when no role is given (a role given as undefined stays undefined: a door that did not say). */
function actor(...given: [] | [CompanyRole | null | undefined] | [CompanyRole | null | undefined, ReturnType<typeof log>]) {
  const role = given.length === 0 ? 'owner' : given[0]
  const logger = given.length === 2 ? given[1] : log()
  return { companyId: COMPANY, userId: USER, email: 'anna@bygg.se', log: logger as never, role }
}

/** A press that opens: the kind and the unit price the screen stated. */
const press = (kind: UsageKind, unitPriceOre: number) => ({ kind, message: null, unitPriceOre })

/** The mock as the service-role client the functions take. */
const sb = (db: { supabase: unknown }) => db.supabase as unknown as SupabaseClient

type TableMock = ReturnType<typeof createTableMockSupabase>
const WRITES = ['insert', 'update', 'delete', 'upsert']
const wroteTo = (db: TableMock, table: string) => WRITES.flatMap((method) => db.payloads(table, method))

beforeEach(() => {
  vi.clearAllMocks()
  priceOverride.value = undefined
  mail.isConfigured.mockReturnValue(true)
  mail.sendEmail.mockResolvedValue({ success: true, messageId: 'm-1' })
  countMock.mockResolvedValue(3)
  waitingMock.mockResolvedValue(0)
  planRuleMock.mockResolvedValue({ enabled: [], paused: [], failed: [] })
  askMock.mockResolvedValue(true)
  receiptMock.mockResolvedValue(undefined)
})

describe('mayOpenUsageCharge', () => {
  it('lets an owner and an admin accept a price for the company, and nobody else', () => {
    expect(mayOpenUsageCharge('owner')).toBe(true)
    expect(mayOpenUsageCharge('admin')).toBe(true)
    for (const role of ['member', 'viewer', 'invoicer', null, undefined] as const) expect(mayOpenUsageCharge(role)).toBe(false)
  })
})

describe('requestMoreUsage by an owner or an admin of a company with a payer', () => {
  it.each(['owner', 'admin'] as const)('opens the charge at once for an %s: the row at the stated price and included amount, and the press stored as handled', async (role) => {
    const db = createTableMockSupabase({
      usage_consents: NO_CHARGE,
      usage_requests: opened('r-1'),
      companies: { data: { name: 'Bygg AB', org_number: '556677-8899' } },
      ...PAYING,
    })
    const result = await requestMoreUsage(sb(db), actor(role), press('signing', 1000), NOW)

    expect(result).toEqual({ ok: true, created: true, data: { request_id: 'r-1', created_at: AT, opened: true } })
    expect(db.payloads('usage_consents', 'insert')).toEqual([
      { company_id: COMPANY, kind: 'signing', unit_price_ore: 1000, included: 3, accepted_by: USER, accepted_at: AT },
    ])
    // Every unanswered request of the company and kind is answered by the opening.
    expect(db.payloads('usage_requests', 'update')).toEqual([{ handled_at: AT }])
    expect(db.findCalls('usage_requests', 'eq')).toEqual(expect.arrayContaining([['company_id', COMPANY], ['kind', 'signing']]))
    expect(db.findCalls('usage_requests', 'is')).toContainEqual(['handled_at', null])
    // Who opened what and when.
    expect(db.payloads('usage_requests', 'insert')).toEqual([
      { company_id: COMPANY, kind: 'signing', requested_by: USER, message: null, created_at: AT, handled_at: AT },
    ])
    expect(planRuleMock).not.toHaveBeenCalled()
    // The people who decide are told what it costs.
    expect(receiptMock).toHaveBeenCalledWith(db.supabase, expect.objectContaining({ userId: USER }), 'on', { kind: 'signing', included: 3, unitPriceOre: 1000 }, { kind: 'subscription' })
  })

  it('closes an open row at an older, lower price before it writes the new one, and never a row that covers today\'s price', async () => {
    const cheaper = { company_id: COMPANY, kind: 'kivra_send', unit_price_ore: 200, included: 0, accepted_by: 'op-1', accepted_at: '2026-10-01T08:00:00Z' }
    const db = createTableMockSupabase({
      usage_consents: [{ data: [cheaper] }, { count: 1 }, { data: null }, { data: null }],
      usage_requests: opened('r-2'),
      companies: { data: { name: 'Bygg AB', org_number: '556677-8899' } },
      ...PAYING,
    })
    const result = await requestMoreUsage(sb(db), actor(), press('kivra_send', 300), NOW)

    expect(result).toMatchObject({ ok: true, data: { opened: true } })
    expect(db.payloads('usage_consents', 'update')).toEqual([{ revoked_at: AT, revoked_by: USER }])
    expect(db.findCalls('usage_consents', 'eq')).toEqual(expect.arrayContaining([['company_id', COMPANY], ['kind', 'kivra_send']]))
    // The close is limited to rows below today's price: a covering row another press just wrote is left open.
    expect(db.findCalls('usage_consents', 'lt')).toEqual([['unit_price_ore', 300]])
    const writes = db.calls.filter((c) => c.table === 'usage_consents' && (c.method === 'update' || c.method === 'insert')).map((c) => c.method)
    expect(writes).toEqual(['update', 'insert'])
    expect(db.payloads('usage_consents', 'insert')).toEqual([
      { company_id: COMPANY, kind: 'kivra_send', unit_price_ore: 300, included: 0, accepted_by: USER, accepted_at: AT },
    ])
  })

  it('writes nothing when the charge is open already at a price that covers today\'s, and answers it as open', async () => {
    const open = { company_id: COMPANY, kind: 'bank_account', unit_price_ore: 2000, included: 2, accepted_by: 'op-1', accepted_at: '2026-11-02T08:00:00Z' }
    const db = createTableMockSupabase({ usage_consents: { data: [open] }, ...PAYING })
    const result = await requestMoreUsage(sb(db), actor(), press('bank_account', 2000), NOW)

    expect(result).toEqual({ ok: true, data: { request_id: null, created_at: '2026-11-02T08:00:00Z', opened: true } })
    expect(wroteTo(db, 'usage_consents')).toEqual([])
    expect(db.tables()).not.toContain('usage_requests')
    expect(mail.sendEmail).not.toHaveBeenCalled()
  })

  // Two presses at once: both read no open row, one insert wins, the other meets the one-open-row index.
  it('answers the press that loses a race as open, and writes nothing more for it', async () => {
    const db = createTableMockSupabase({
      usage_consents: [{ data: [] }, { count: 0 }, { data: null }, { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "usage_consents_one_open"' } }],
      usage_requests: opened('r-race'),
      ...PAYING,
    })
    const result = await requestMoreUsage(sb(db), actor(), press('signing', 1000), NOW)

    expect(result).toEqual({ ok: true, data: { request_id: null, created_at: AT, opened: true } })
    expect(db.tables()).not.toContain('usage_requests')
    expect(planRuleMock).not.toHaveBeenCalled()
    expect(mail.sendEmail).not.toHaveBeenCalled()
  })

  it('turns a charge on only so many times a day: nothing is written and nobody is mailed after that', async () => {
    const tables = (count: number) => ({ usage_consents: [{ data: [] }, { count }, { data: null }, { data: null }], usage_requests: opened('r-l'), companies: { data: { name: 'Bygg AB', org_number: null } }, ...PAYING })
    const last = createTableMockSupabase(tables(USAGE_CHARGE_ON_PER_DAY - 1))
    expect(await requestMoreUsage(sb(last), actor(), press('signing', 1000), NOW)).toMatchObject({ ok: true, data: { opened: true } })
    // Counted over the last 24 hours, per company and kind, charges turned off since included.
    expect(last.findCalls('usage_consents', 'gte')).toEqual([['accepted_at', '2026-11-13T10:00:00.000Z']])

    receiptMock.mockClear()
    mail.sendEmail.mockClear()
    const over = createTableMockSupabase(tables(USAGE_CHARGE_ON_PER_DAY))
    expect(await requestMoreUsage(sb(over), actor(), press('signing', 1000), NOW)).toMatchObject({ ok: false, code: 'RATE_LIMITED' })
    expect(wroteTo(over, 'usage_consents')).toEqual([])
    expect(receiptMock).not.toHaveBeenCalled()
    expect(mail.sendEmail).not.toHaveBeenCalled()
  })

  it('fails the request when the row cannot be written for another reason, and stores no press', async () => {
    const db = createTableMockSupabase({
      usage_consents: [{ data: [] }, { count: 0 }, { data: null }, { data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } }],
      usage_requests: opened('r-7'),
      ...PAYING,
    })
    await expect(requestMoreUsage(sb(db), actor(), press('signing', 1000), NOW)).rejects.toMatchObject({ code: '57014' })
    expect(db.tables()).not.toContain('usage_requests')
  })

  // The charge is open once its row is written: what follows is bookkeeping, and may not turn the answer into a failure.
  it.each([
    ['the earlier requests cannot be marked handled', [{ data: null, error: { message: 'down', code: '57P03' } }, { data: { id: 'r-8', created_at: AT } }], 'r-8'],
    ['the press cannot be stored', [{ data: null }, { data: null, error: { message: 'down', code: '57P03' } }], null],
  ] as const)('still answers opened when %s', async (_name, requests, requestId) => {
    const logger = log()
    const db = createTableMockSupabase({
      usage_consents: NO_CHARGE,
      usage_requests: [...requests],
      companies: { data: { name: 'Bygg AB', org_number: '556677-8899' } },
      ...PAYING,
    })
    const result = await requestMoreUsage(sb(db), actor('owner', logger), press('peppol_addon', 4900), NOW)

    expect(result).toEqual({ ok: true, created: true, data: { request_id: requestId, created_at: AT, opened: true } })
    expect(db.payloads('usage_consents', 'insert')).toHaveLength(1)
    expect(logger.error).toHaveBeenCalled()
    // What depends on the open charge still runs: Peppol is switched on, and support is told.
    expect(planRuleMock).toHaveBeenCalledTimes(1)
    expect(mail.sendEmail).toHaveBeenCalledTimes(1)
  })

  it('opens a Peppol send charge at the company\'s own price: 1 kr where Peppol is part of its plan, 2 kr where it is the add-on', async () => {
    countMock.mockResolvedValue(10)
    for (const [includedInPlan, price] of [[true, 100], [false, 200]] as const) {
      const db = createTableMockSupabase({
        usage_consents: NO_CHARGE,
        usage_requests: opened('r-p'),
        companies: { data: { name: 'Faktura AB', org_number: '556611-2233' } },
        peppol_access: { data: { company_id: COMPANY, status: 'enabled', included_in_plan: includedInPlan } },
        ...PAYING,
      })
      await requestMoreUsage(sb(db), actor(), press('peppol_send', price), NOW)
      expect(db.payloads('usage_consents', 'insert')).toEqual([expect.objectContaining({ kind: 'peppol_send', unit_price_ore: price, included: 10 })])
    }
  })

  // The price the screen stated is the price that opens: one that moved since opens nothing.
  it.each([
    ['a company whose Peppol is part of its plan, shown the add-on price', true, 200, 100],
    ['a company whose Peppol is the add-on, shown the in-plan price', false, 100, 200],
    ['a screen that had no price to state', false, 0, 200],
  ] as const)('opens nothing for %s, and answers today\'s price', async (_name, includedInPlan, stated, today) => {
    const db = createTableMockSupabase({
      usage_consents: NO_CHARGE,
      usage_requests: opened('r-x'),
      peppol_access: { data: { company_id: COMPANY, status: 'enabled', included_in_plan: includedInPlan } },
      ...PAYING,
    })
    const result = await requestMoreUsage(sb(db), actor(), press('peppol_send', stated), NOW)

    expect(result).toEqual({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'unit_price_ore', reason: 'price_changed', unit_price_ore: today } })
    expect(db.tables()).not.toContain('usage_consents')
    expect(db.tables()).not.toContain('usage_requests')
    expect(mail.sendEmail).not.toHaveBeenCalled()
  })

  it('tells support what opened, with nothing left to do, and names the byrå that pays for a byrå client', async () => {
    countMock.mockResolvedValue(2)
    const db = createTableMockSupabase({
      usage_consents: NO_CHARGE,
      usage_requests: opened('r-3'),
      companies: { data: { name: 'Klient AB', org_number: '556600-0000', team_id: 'team-1' } },
      team_members: { data: [{ user_id: USER }] },
      company_subscriptions: { data: null },
      company_settings: { data: { is_sandbox: false } },
      teams: { data: { name: 'Byrån AB', kind: 'byra' } },
      capability_grants: { data: [{ expires_at: null }] },
    })
    const result = await requestMoreUsage(sb(db), actor('admin'), press('bank_account', 2000), NOW)

    expect(result).toMatchObject({ ok: true, data: { opened: true } })
    expect(mail.sendEmail).toHaveBeenCalledTimes(1)
    const sent = mail.sendEmail.mock.calls[0]![0] as { subject: string; text: string; html: string; replyTo?: string }
    expect(sent.subject).toContain('Kopplade bankkonton, öppnat: Klient AB')
    expect(sent.replyTo).toBe('anna@bygg.se')
    for (const part of ['Klient AB', '556600-0000', 'Öppnat av: anna@bygg.se', 'av 2 som ingår', 'byrån Byrån AB, faktureras för hand', 'Förfrågan: r-3']) {
      expect(sent.text).toContain(part)
    }
    expect(sent.text).toContain('Avgiften öppnades direkt: 20,00 kr st i månaden över 2 som ingår. Inget att göra.')
    // A notice, never the SQL an operator would run: the row is written.
    expect(sent.text).not.toContain('insert into usage_consents')
    expect(sent.html).not.toContain('insert into usage_consents')
  })

  describe('who pays, for a client its byrå pays for on a subscription of its own', () => {
    const teamSubscription = (status: string) => ({
      data: [{ team_id: 'team-1', status, stripe_customer_id: 'cus_t', stripe_subscription_id: 'sub_t', stripe_price_id: 'price_b' }],
    })
    const byraClient = (extra: Record<string, unknown>) =>
      createTableMockSupabase({
        usage_consents: NO_CHARGE,
        usage_requests: opened('r-5'),
        companies: { data: { name: 'Klient AB', org_number: '556600-0000', team_id: 'team-1' } },
        team_members: { data: [{ user_id: USER }] },
        company_subscriptions: { data: null },
        company_settings: { data: { is_sandbox: false } },
        teams: { data: { name: 'Byrån AB', kind: 'byra' } },
        capability_grants: { data: [{ expires_at: '2099-01-01T00:00:00Z' }] },
        byra_company_payers: { data: [{ company_id: COMPANY, team_id: 'team-1' }] },
        ...extra,
      })
    const payerOf = () => {
      const sent = mail.sendEmail.mock.calls[0]![0] as { text: string }
      return sent.text.split('\n').find((line) => line.startsWith('Betalas av: '))
    }

    it("says the byrå's subscription, and that one renewing once a year is billed by hand", async () => {
      const db = byraClient({ team_subscriptions: teamSubscription('active') })
      const result = await requestMoreUsage(sb(db), actor('admin'), press('bank_account', 2000), NOW)

      expect(result).toMatchObject({ ok: true, data: { opened: true } })
      expect(payerOf()).toBe('Betalas av: byrån Byrån AB, på byråns abonnemang (ett årsabonnemang faktureras för hand)')
      expect(db.findCalls('byra_company_payers', 'eq')).toContainEqual(['payer', 'byra'])
    })

    it("says the first payment while the byrå subscription's first charge is still to come", async () => {
      const db = byraClient({ team_subscriptions: teamSubscription('trialing') })
      await requestMoreUsage(sb(db), actor('admin'), press('bank_account', 2000), NOW)

      expect(payerOf()).toBe('Betalas av: byrån Byrån AB, på byråns abonnemang, dras med dess första betalning')
    })

    it('says by hand for a byrå subscription that is behind on a payment, as for an agreement', async () => {
      const db = byraClient({ team_subscriptions: teamSubscription('past_due') })
      await requestMoreUsage(sb(db), actor('admin'), press('bank_account', 2000), NOW)

      expect(payerOf()).toBe('Betalas av: byrån Byrån AB, faktureras för hand')
    })

    it('opens the charge and words the line as before when the byrå subscription cannot be read', async () => {
      const logger = log()
      const db = byraClient({ byra_company_payers: { data: null, error: { code: '42501', message: 'permission denied' } } })
      const result = await requestMoreUsage(sb(db), actor('admin', logger), press('bank_account', 2000), NOW)

      expect(result).toMatchObject({ ok: true, data: { opened: true } })
      expect(payerOf()).toBe('Betalas av: byrån Byrån AB, faktureras för hand')
      expect(logger.warn).toHaveBeenCalledWith('byrå subscription not read for the usage mail', expect.objectContaining({ companyId: COMPANY }))
    })

    it('asks nothing about a byrå for a company that pays for itself', async () => {
      const db = createTableMockSupabase({
        usage_consents: NO_CHARGE,
        usage_requests: opened('r-6'),
        companies: { data: { name: 'Bygg AB', org_number: null, team_id: 'team-1' } },
        ...PAYING,
      })
      await requestMoreUsage(sb(db), actor('owner'), press('signing', 1000), NOW)

      expect(payerOf()).toBe('Betalas av: eget abonnemang')
      expect(db.tables()).not.toContain('byra_company_payers')
    })
  })

  it('opens the charge whatever happens to the notice: a mail that fails or throws, or no mail service at all', async () => {
    const tables = () => ({
      usage_consents: NO_CHARGE,
      usage_requests: opened('r-4'),
      companies: { data: { name: 'Bygg AB', org_number: null } },
      ...PAYING,
    })
    const expected = { ok: true, created: true, data: { request_id: 'r-4', created_at: AT, opened: true } }

    mail.sendEmail.mockResolvedValue({ success: false, error: 'smtp down' })
    const failing = log()
    const first = createTableMockSupabase(tables())
    expect(await requestMoreUsage(sb(first), actor('owner', failing), press('kivra_send', 300), NOW)).toEqual(expected)
    expect(failing.warn).toHaveBeenCalledWith('usage charge notice not sent', expect.objectContaining({ requestId: 'r-4' }))
    // Nothing is taken back: the request row of an opening is its record.
    expect(first.payloads('usage_requests', 'delete')).toEqual([])

    mail.sendEmail.mockRejectedValue(new Error('provider down'))
    expect(await requestMoreUsage(sb(createTableMockSupabase(tables())), actor(), press('kivra_send', 300), NOW)).toEqual(expected)

    mail.isConfigured.mockReturnValue(false)
    mail.sendEmail.mockClear()
    expect(await requestMoreUsage(sb(createTableMockSupabase(tables())), actor(), press('kivra_send', 300), NOW)).toEqual(expected)
    expect(mail.sendEmail).not.toHaveBeenCalled()
  })

  it('applies the Peppol plan rule at once when the add-on opens, and leaves a failed run to the cron', async () => {
    const tables = () => ({
      usage_consents: NO_CHARGE,
      usage_requests: opened('r-5'),
      companies: { data: { name: 'Faktura AB', org_number: '556611-2233' } },
      ...PAYING,
    })
    const db = createTableMockSupabase(tables())
    const result = await requestMoreUsage(sb(db), actor(), press('peppol_addon', 4900), NOW)
    expect(result).toMatchObject({ ok: true, data: { opened: true } })
    expect(db.payloads('usage_consents', 'insert')).toEqual([expect.objectContaining({ kind: 'peppol_addon', unit_price_ore: 4900, included: 0 })])
    expect(planRuleMock).toHaveBeenCalledWith({ service: db.supabase, companyIds: [COMPANY], now: NOW })
    expect((mail.sendEmail.mock.calls[0]![0] as { text: string }).text).toContain('Avgiften öppnades direkt: 49,00 kr i månaden. Inget att göra.')

    planRuleMock.mockRejectedValue(new Error('down'))
    const logger = log()
    const again = await requestMoreUsage(sb(createTableMockSupabase(tables())), actor('owner', logger), press('peppol_addon', 4900), NOW)
    expect(again).toMatchObject({ ok: true, data: { opened: true } })
    expect(logger.error).toHaveBeenCalledWith('peppol plan rule failed after the add-on opened', expect.any(Error), { companyId: COMPANY })
  })

  it.each([
    ['a price that is gone', 'signing', null],
    ['a price of nothing', 'signing', 0],
    ['bank payments, which open through their own door', 'bank_payment', undefined],
    ['a kind that is always included', 'billo_send', undefined],
    ['documents read by AI, always included', 'ai_document', undefined],
  ] as const)('refuses %s and writes no row', async (_name, kind, price) => {
    priceOverride.value = price
    const db = createTableMockSupabase({ usage_consents: NO_CHARGE, usage_requests: opened('r-6'), ...PAYING })
    const result = await requestMoreUsage(sb(db), actor(), press(kind, 1000), NOW)
    expect(result).toEqual({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'kind', reason: 'not_requestable' } })
    expect(db.payloads('usage_consents', 'insert')).toEqual([])
    expect(db.payloads('usage_requests', 'insert')).toEqual([])
    expect(mail.sendEmail).not.toHaveBeenCalled()
  })
})

describe('requestMoreUsage by anyone who does not accept a price for the company', () => {
  // The company pays, the price is right, and still nothing opens: accepting it is an owner's or an admin's.
  it.each(['member', 'invoicer', 'viewer', null, undefined] as const)('asks for a press by role %s: no row is written, and support is mailed how to open it when nobody who decides can be reached', async (role) => {
    const db = createTableMockSupabase({
      usage_requests: [{ data: [] }, { data: { id: 'r-m', created_at: AT } }],
      companies: { data: { name: 'Bygg AB', org_number: '556677-8899' } },
      ...PAYING,
    })
    const result = await requestMoreUsage(sb(db), actor(role), { kind: 'kivra_send', message: 'Vi skickar lönebesked', unitPriceOre: 300 }, NOW)

    expect(result).toEqual({ ok: true, created: true, data: { request_id: 'r-m', created_at: AT, opened: false, asked: 'support' } })
    expect(db.tables()).not.toContain('usage_consents')
    expect(db.payloads('usage_requests', 'insert')).toEqual([{ company_id: COMPANY, kind: 'kivra_send', requested_by: USER, message: 'Vi skickar lönebesked' }])
    const sent = mail.sendEmail.mock.calls[0]![0] as { subject: string; text: string }
    expect(sent.subject).toContain('Utskick till Kivra: Bygg AB')
    expect(sent.text).toContain('Begärt av: anna@bygg.se')
    expect(sent.text).toContain('Betalas av: eget abonnemang')
    expect(sent.text).toContain(`('${COMPANY}', 'kivra_send', 300, 0,`)
  })

  it('asks for an owner whose screen stated no price: nothing opens at a price nobody saw', async () => {
    for (const unitPriceOre of [null, undefined]) {
      const db = createTableMockSupabase({
        usage_requests: [{ data: [] }, { data: { id: 'r-n', created_at: AT } }],
        companies: { data: { name: 'Bygg AB', org_number: '556677-8899' } },
        ...PAYING,
      })
      const result = await requestMoreUsage(sb(db), actor('owner'), { kind: 'signing', message: null, unitPriceOre }, NOW)
      expect(result).toEqual({ ok: true, created: true, data: { request_id: 'r-n', created_at: AT, opened: false, asked: 'support' } })
      expect(db.tables()).not.toContain('usage_consents')
    }
  })
})

describe('requestMoreUsage for a company without a payer', () => {
  it('opens nothing for its owner: the request is stored and support is mailed with the company, the use so far, the price, who pays and how to open it', async () => {
    // Signed documents are included once: two in earlier months and one this month make 3 in all.
    countMock.mockImplementation(async (_db: unknown, _company: string, _kind: string, _period: string, options?: { before?: boolean }) =>
      options?.before ? 2 : 1,
    )
    const db = createTableMockSupabase({
      usage_requests: [{ data: [] }, { data: { id: 'r-1', created_at: AT } }],
      companies: { data: { name: 'Bygg AB', org_number: '556677-8899' } },
      ...NOT_PAYING,
    })
    const result = await requestMoreUsage(sb(db), actor('owner'), { kind: 'signing', message: 'Vi signerar <många> avtal', unitPriceOre: 1000 }, NOW)
    expect(result).toEqual({ ok: true, created: true, data: { request_id: 'r-1', created_at: AT, opened: false, asked: 'support' } })
    expect(db.payloads('usage_requests', 'insert')).toEqual([{ company_id: COMPANY, kind: 'signing', requested_by: USER, message: 'Vi signerar <många> avtal' }])
    expect(db.tables()).not.toContain('usage_consents')
    // Only an open request for the same kind younger than a day stops a new one.
    expect(db.findCall('usage_requests', 'is')).toEqual(['handled_at', null])
    expect(db.findCall('usage_requests', 'gte')).toEqual(['created_at', '2026-11-13T10:00:00.000Z'])
    const sent = mail.sendEmail.mock.calls[0]![0] as { subject: string; text: string; html: string; replyTo?: string }
    expect(sent.replyTo).toBe('anna@bygg.se')
    expect(sent.subject).toContain('Signerade dokument med BankID: Bygg AB')
    for (const part of [
      'Bygg AB',
      '556677-8899',
      'Begärt av: anna@bygg.se',
      'Signerade dokument med BankID',
      'Använt totalt: 3 av 3 som ingår',
      '10,00 kr',
      'ingen (provperiod eller utan abonnemang)',
    ]) {
      expect(sent.text).toContain(part)
    }
    expect(sent.text).toContain(`('${COMPANY}', 'signing', 1000, 3,`)
    expect(sent.html).toContain('&lt;många&gt;')
    expect(sent.html).not.toContain('<många>')
    expect(sent.text).not.toContain('Väntar på underskrift')
  })

  it('tells support when documents out for signature hold the places, so a company with none signed is not told it has three left', async () => {
    countMock.mockResolvedValue(0)
    waitingMock.mockResolvedValue(3)
    const db = createTableMockSupabase({
      usage_requests: [{ data: [] }, { data: { id: 'r-w', created_at: AT } }],
      companies: { data: { name: 'Bygg AB', org_number: '556677-8899' } },
      ...NOT_PAYING,
    })
    await requestMoreUsage(sb(db), actor(), press('signing', 1000), NOW)
    const sent = mail.sendEmail.mock.calls[0]![0] as { text: string }
    expect(sent.text).toContain('Använt totalt: 0 av 3 som ingår')
    expect(sent.text).toContain('Väntar på underskrift: 3 dokument, räknas mot det som ingår')
    expect(waitingMock).toHaveBeenCalledWith(expect.anything(), COMPANY, 'signing')
  })

  it('refuses a second request for the kind while one is unanswered, and sends nothing', async () => {
    const db = createTableMockSupabase({ usage_requests: { data: [{ id: 'r-0', created_at: '2026-11-14T08:00:00.000Z' }] } })
    const result = await requestMoreUsage(sb(db), actor(), press('peppol_send', 200), NOW)
    expect(result).toEqual({ ok: false, code: 'USAGE_REQUEST_OPEN', details: { requested_at: '2026-11-14T08:00:00.000Z' } })
    expect(db.findCalls('usage_requests', 'eq')).toContainEqual(['kind', 'peppol_send'])
    expect(mail.sendEmail).not.toHaveBeenCalled()
  })

  it('removes the row again when the mail cannot be sent, so the person can ask later', async () => {
    mail.sendEmail.mockResolvedValue({ success: false, error: 'smtp down' })
    const db = createTableMockSupabase({
      usage_requests: [{ data: [] }, { data: { id: 'r-3', created_at: AT } }, { data: null }],
      companies: { data: { name: 'Bygg AB', org_number: null } },
      ...NOT_PAYING,
    })
    const result = await requestMoreUsage(sb(db), actor(), press('kivra_send', 300), NOW)
    expect(result).toEqual({ ok: false, code: 'USAGE_REQUEST_NOT_SENT' })
    expect(db.findCall('usage_requests', 'delete')).toBeDefined()
  })

  it('stores nothing without a mail service', async () => {
    mail.isConfigured.mockReturnValue(false)
    const db = createTableMockSupabase({ usage_requests: { data: [] } })
    const result = await requestMoreUsage(sb(db), actor(), press('signing', 1000), NOW)
    expect(result).toEqual({ ok: false, code: 'USAGE_REQUEST_NOT_SENT' })
    expect(db.payloads('usage_requests', 'insert')).toEqual([])
  })
})

describe('askForMoreUsage', () => {
  // The door of an API key or an agent: the company pays, an owner's key asks, and still nothing opens.
  it('asks for a company with a payer too: no row is written, and the mail carries the price and the SQL that opens it', async () => {
    countMock.mockResolvedValue(10)
    for (const [includedInPlan, price, shown] of [[true, 100, '1,00 kr'], [false, 200, '2,00 kr']] as const) {
      mail.sendEmail.mockClear()
      const db = createTableMockSupabase({
        usage_requests: [{ data: [] }, { data: { id: 'r-p', created_at: AT } }],
        companies: { data: { name: 'Faktura AB', org_number: '556611-2233' } },
        peppol_access: { data: { company_id: COMPANY, status: 'enabled', included_in_plan: includedInPlan } },
        ...PAYING,
      })
      const result = await askForMoreUsage(sb(db), actor('owner'), press('peppol_send', price), NOW)
      expect(result).toEqual({ ok: true, created: true, data: { request_id: 'r-p', created_at: AT, opened: false, asked: 'support' } })
      expect(db.tables()).not.toContain('usage_consents')
      const sent = mail.sendEmail.mock.calls[0]![0] as { text: string }
      expect(sent.text).toContain(`Pris därutöver: ${shown}`)
      expect(sent.text).toContain('Betalas av: eget abonnemang')
      expect(sent.text).toContain(`('${COMPANY}', 'peppol_send', ${price}, 10,`)
    }
  })

  it('refuses a second request while one is unanswered, like any ask', async () => {
    const db = createTableMockSupabase({ usage_requests: { data: [{ id: 'r-0', created_at: '2026-11-14T08:00:00.000Z' }] }, ...PAYING })
    const result = await askForMoreUsage(sb(db), actor(), { kind: 'peppol_addon', message: null }, NOW)
    expect(result).toEqual({ ok: false, code: 'USAGE_REQUEST_OPEN', details: { requested_at: '2026-11-14T08:00:00.000Z' } })
    expect(mail.sendEmail).not.toHaveBeenCalled()
  })
})

describe('a question to the people who decide', () => {
  const ADMINS = {
    company_members: { data: [{ user_id: 'boss', role: 'owner' }, { user_id: 'client-owner', role: 'owner' }] },
    profiles: {
      data: [
        { id: 'boss', email: 'boss@byran.se', deleted_at: null },
        { id: 'client-owner', email: 'agare@klient.se', deleted_at: null },
      ],
    },
  }
  const ASKED = [{ data: [] }, { data: { id: 'r-q', created_at: AT } }]
  const BYGG = { companies: { data: { name: 'Bygg AB', org_number: null } } }

  it("goes to the company's owners and admins for a member, not to support", async () => {
    const db = createTableMockSupabase({ usage_requests: ASKED, ...BYGG, ...ADMINS, ...PAYING })
    const result = await requestMoreUsage(sb(db), actor('member'), press('signing', 1000), NOW)

    expect(result).toEqual({ ok: true, created: true, data: { request_id: 'r-q', created_at: AT, opened: false, asked: 'deciders' } })
    expect(askMock).toHaveBeenCalledWith(
      db.supabase,
      expect.objectContaining({
        mail: 'ask',
        kind: 'signing',
        included: 3,
        unitPriceOre: 1000,
        recipients: [
          { userId: 'boss', email: 'boss@byran.se' },
          { userId: 'client-owner', email: 'agare@klient.se' },
        ],
      }),
    )
    expect(mail.sendEmail).not.toHaveBeenCalled()
    expect(db.tables()).not.toContain('usage_consents')
  })

  it("goes to the byrå when the byrå pays, and the client's own owner opens nothing the byrå is billed for", async () => {
    const db = createTableMockSupabase({
      usage_requests: ASKED,
      ...ADMINS,
      company_subscriptions: { data: null },
      company_settings: { data: { is_sandbox: false } },
      companies: { data: { name: 'Klient AB', org_number: '556600-0000', team_id: 'team-1' } },
      teams: { data: { name: 'Byrån AB', kind: 'byra' } },
      capability_grants: { data: [{ expires_at: null }] },
      // The person who pressed is not on the byrå's team; of the company's owners, one is.
      team_members: [{ data: [] }, { data: [{ user_id: 'boss' }] }],
    })
    const result = await requestMoreUsage(sb(db), actor('owner'), press('signing', 1000), NOW)

    expect(result).toMatchObject({ ok: true, data: { opened: false, asked: 'deciders' } })
    expect(db.tables()).not.toContain('usage_consents')
    expect((askMock.mock.calls[0]![1] as { recipients: unknown }).recipients).toEqual([{ userId: 'boss', email: 'boss@byran.se' }])
    expect(receiptMock).not.toHaveBeenCalled()
  })

  it('falls back to support when the mail does not go out', async () => {
    askMock.mockResolvedValue(false)
    const db = createTableMockSupabase({ usage_requests: ASKED, ...BYGG, ...ADMINS, ...PAYING })
    expect(await requestMoreUsage(sb(db), actor('member'), press('signing', 1000), NOW)).toMatchObject({ ok: true, data: { opened: false, asked: 'support' } })
    expect(mail.sendEmail).toHaveBeenCalledTimes(1)
  })

  it('leaves the Peppol add-on with support, as its own page says', async () => {
    const db = createTableMockSupabase({ usage_requests: ASKED, ...BYGG, ...ADMINS, ...PAYING })
    expect(await requestMoreUsage(sb(db), actor('member'), press('peppol_addon', 4900), NOW)).toMatchObject({ ok: true, data: { asked: 'support' } })
    expect(askMock).not.toHaveBeenCalled()
  })
})

describe('closeUsageCharge', () => {
  const CLOSED = { data: [{ included: 3, unit_price_ore: 1000 }] }

  it('closes the open row for the person who decides, and tells them and the others', async () => {
    const db = createTableMockSupabase({ usage_consents: CLOSED, ...PAYING })
    expect(await closeUsageCharge(sb(db), actor('admin'), 'signing', NOW)).toEqual({ ok: true, data: { kind: 'signing', open: false } })

    expect(db.payloads('usage_consents', 'update')).toEqual([{ revoked_at: AT, revoked_by: USER }])
    expect(db.findCalls('usage_consents', 'eq')).toEqual([['company_id', COMPANY], ['kind', 'signing']])
    expect(db.findCalls('usage_consents', 'is')).toEqual([['revoked_at', null]])
    expect(receiptMock).toHaveBeenCalledWith(db.supabase, expect.anything(), 'off', { kind: 'signing', included: 3, unitPriceOre: 1000 }, { kind: 'subscription' })
  })

  it('answers the same for a charge that is off already, and tells nobody', async () => {
    const db = createTableMockSupabase({ usage_consents: { data: [] }, ...PAYING })
    expect(await closeUsageCharge(sb(db), actor(), 'signing', NOW)).toEqual({ ok: true, data: { kind: 'signing', open: false } })
    expect(receiptMock).not.toHaveBeenCalled()
  })

  it('closes after the payer is gone too', async () => {
    const db = createTableMockSupabase({ usage_consents: CLOSED, ...NOT_PAYING })
    expect(await closeUsageCharge(sb(db), actor(), 'signing', NOW)).toMatchObject({ ok: true })
  })

  it("refuses a member, and a client's owner where the byrå pays, and closes nothing", async () => {
    const member = createTableMockSupabase({ usage_consents: CLOSED, ...PAYING })
    expect(await closeUsageCharge(sb(member), actor('member'), 'signing', NOW)).toMatchObject({
      ok: false,
      code: 'FORBIDDEN',
      messageSv: 'En ägare eller administratör behöver stänga av det.',
    })
    expect(member.tables()).not.toContain('usage_consents')

    const client = createTableMockSupabase({
      usage_consents: CLOSED,
      company_subscriptions: { data: null },
      company_settings: { data: { is_sandbox: false } },
      companies: { data: { team_id: 'team-1' } },
      teams: { data: { name: 'Byrån AB', kind: 'byra' } },
      capability_grants: { data: [{ expires_at: null }] },
      team_members: { data: [] },
    })
    expect(await closeUsageCharge(sb(client), actor('owner'), 'signing', NOW)).toMatchObject({
      ok: false,
      code: 'FORBIDDEN',
      messageSv: 'Byrån AB betalar och behöver stänga av det.',
    })
    expect(client.tables()).not.toContain('usage_consents')
  })

  // Turned off alone, the account or Peppol would go on running unbilled.
  it.each(['bank_account', 'peppol_addon', 'billo_send', 'ai_document'] as const)('has nothing to turn off for %s', async (kind) => {
    const db = createTableMockSupabase({ usage_consents: CLOSED, ...PAYING })
    expect(await closeUsageCharge(sb(db), actor(), kind, NOW)).toEqual({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'kind', reason: 'not_closable' } })
    expect(db.tables()).not.toContain('usage_consents')
  })
})
