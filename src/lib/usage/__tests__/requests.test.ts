import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'

const mail = vi.hoisted(() => ({ isConfigured: vi.fn(), sendEmail: vi.fn() }))
vi.mock('@/lib/email/service', () => ({ getEmailService: vi.fn().mockResolvedValue(mail) }))
const countMock = vi.hoisted(() => vi.fn())
const waitingMock = vi.hoisted(() => vi.fn())
vi.mock('../counters', () => ({
  countCompanyUsage: (...args: unknown[]) => countMock(...args),
  countCompanyWaitingUsage: (...args: unknown[]) => waitingMock(...args),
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

import { askForMoreUsage, requestMoreUsage } from '../requests'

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
/** A charge that is not open yet: the open read, the close, the insert. */
const NO_CHARGE = [{ data: [] }, { data: null }, { data: null }]
/** The requests of an opening: earlier ones marked handled, then the press stored. */
const opened = (id: string) => [{ data: null }, { data: { id, created_at: AT } }]

function log() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}

function actor(logger = log()) {
  return { companyId: COMPANY, userId: USER, email: 'anna@bygg.se', log: logger as never }
}

/** The mock as the service-role client the functions take. */
const sb = (db: { supabase: unknown }) => db.supabase as unknown as SupabaseClient

beforeEach(() => {
  vi.clearAllMocks()
  priceOverride.value = undefined
  mail.isConfigured.mockReturnValue(true)
  mail.sendEmail.mockResolvedValue({ success: true, messageId: 'm-1' })
  countMock.mockResolvedValue(3)
  waitingMock.mockResolvedValue(0)
  planRuleMock.mockResolvedValue({ enabled: [], paused: [], failed: [] })
})

describe('requestMoreUsage for a company with a payer', () => {
  it('opens the charge at once: the row at the price and included amount, accepted by the person, and the press stored as handled', async () => {
    const db = createTableMockSupabase({
      usage_consents: NO_CHARGE,
      usage_requests: opened('r-1'),
      companies: { data: { name: 'Bygg AB', org_number: '556677-8899' } },
      ...PAYING,
    })
    const result = await requestMoreUsage(sb(db), actor(), { kind: 'signing', message: null }, NOW)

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
  })

  it('closes an open row at an older, lower price before it writes the new one: one open row per company and kind', async () => {
    const cheaper = { company_id: COMPANY, kind: 'kivra_send', unit_price_ore: 200, included: 0, accepted_by: 'op-1', accepted_at: '2026-10-01T08:00:00Z' }
    const db = createTableMockSupabase({
      usage_consents: [{ data: [cheaper] }, { data: null }, { data: null }],
      usage_requests: opened('r-2'),
      companies: { data: { name: 'Bygg AB', org_number: '556677-8899' } },
      ...PAYING,
    })
    const result = await requestMoreUsage(sb(db), actor(), { kind: 'kivra_send', message: null }, NOW)

    expect(result).toMatchObject({ ok: true, data: { opened: true } })
    expect(db.payloads('usage_consents', 'update')).toEqual([{ revoked_at: AT, revoked_by: USER }])
    expect(db.findCalls('usage_consents', 'eq')).toEqual(expect.arrayContaining([['company_id', COMPANY], ['kind', 'kivra_send']]))
    const writes = db.calls.filter((c) => c.table === 'usage_consents' && (c.method === 'update' || c.method === 'insert')).map((c) => c.method)
    expect(writes).toEqual(['update', 'insert'])
    expect(db.payloads('usage_consents', 'insert')).toEqual([
      { company_id: COMPANY, kind: 'kivra_send', unit_price_ore: 300, included: 0, accepted_by: USER, accepted_at: AT },
    ])
  })

  it('writes nothing when the charge is open already at a price that covers today\'s, and answers it as open', async () => {
    const open = { company_id: COMPANY, kind: 'bank_account', unit_price_ore: 2000, included: 2, accepted_by: 'op-1', accepted_at: '2026-11-02T08:00:00Z' }
    const db = createTableMockSupabase({ usage_consents: { data: [open] }, ...PAYING })
    const result = await requestMoreUsage(sb(db), actor(), { kind: 'bank_account', message: null }, NOW)

    expect(result).toEqual({ ok: true, data: { request_id: null, created_at: '2026-11-02T08:00:00Z', opened: true } })
    for (const method of ['insert', 'update', 'delete']) {
      expect(db.payloads('usage_consents', method)).toEqual([])
      expect(db.payloads('usage_requests', method)).toEqual([])
    }
    expect(db.tables()).not.toContain('usage_requests')
    expect(mail.sendEmail).not.toHaveBeenCalled()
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
      await requestMoreUsage(sb(db), actor(), { kind: 'peppol_send', message: null }, NOW)
      expect(db.payloads('usage_consents', 'insert')).toEqual([expect.objectContaining({ kind: 'peppol_send', unit_price_ore: price, included: 10 })])
    }
  })

  it('tells support what opened, with nothing left to do, and names the byrå that pays for a byrå client', async () => {
    countMock.mockResolvedValue(2)
    const db = createTableMockSupabase({
      usage_consents: NO_CHARGE,
      usage_requests: opened('r-3'),
      companies: { data: { name: 'Klient AB', org_number: '556600-0000', team_id: 'team-1' } },
      company_subscriptions: { data: null },
      company_settings: { data: { is_sandbox: false } },
      teams: { data: { name: 'Byrån AB', kind: 'byra' } },
      capability_grants: { data: [{ expires_at: null }] },
    })
    const result = await requestMoreUsage(sb(db), actor(), { kind: 'bank_account', message: null }, NOW)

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
    expect(await requestMoreUsage(sb(first), actor(failing), { kind: 'kivra_send', message: null }, NOW)).toEqual(expected)
    expect(failing.warn).toHaveBeenCalledWith('usage charge notice not sent', expect.objectContaining({ requestId: 'r-4' }))
    // Nothing is taken back: the request row of an opening is its record.
    expect(first.payloads('usage_requests', 'delete')).toEqual([])

    mail.sendEmail.mockRejectedValue(new Error('provider down'))
    expect(await requestMoreUsage(sb(createTableMockSupabase(tables())), actor(), { kind: 'kivra_send', message: null }, NOW)).toEqual(expected)

    mail.isConfigured.mockReturnValue(false)
    mail.sendEmail.mockClear()
    expect(await requestMoreUsage(sb(createTableMockSupabase(tables())), actor(), { kind: 'kivra_send', message: null }, NOW)).toEqual(expected)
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
    const result = await requestMoreUsage(sb(db), actor(), { kind: 'peppol_addon', message: null }, NOW)
    expect(result).toMatchObject({ ok: true, data: { opened: true } })
    expect(db.payloads('usage_consents', 'insert')).toEqual([expect.objectContaining({ kind: 'peppol_addon', unit_price_ore: 4900, included: 0 })])
    expect(planRuleMock).toHaveBeenCalledWith({ service: db.supabase, companyIds: [COMPANY], now: NOW })
    expect((mail.sendEmail.mock.calls[0]![0] as { text: string }).text).toContain('Avgiften öppnades direkt: 49,00 kr i månaden. Inget att göra.')

    planRuleMock.mockRejectedValue(new Error('down'))
    const logger = log()
    const again = await requestMoreUsage(sb(createTableMockSupabase(tables())), actor(logger), { kind: 'peppol_addon', message: null }, NOW)
    expect(again).toMatchObject({ ok: true, data: { opened: true } })
    expect(logger.error).toHaveBeenCalledWith('peppol plan rule failed after the add-on opened', expect.any(Error), { companyId: COMPANY })
  })

  it.each([
    ['a price that is gone', 'signing', null],
    ['a price of nothing', 'signing', 0],
    ['bank payments, which open through their own door', 'bank_payment', undefined],
    ['a kind that is always included', 'billo_send', undefined],
    ['a kind that is only counted', 'ai_document', undefined],
  ] as const)('refuses %s and writes no row', async (_name, kind, price) => {
    priceOverride.value = price
    const db = createTableMockSupabase({ usage_consents: NO_CHARGE, usage_requests: opened('r-6'), ...PAYING })
    const result = await requestMoreUsage(sb(db), actor(), { kind, message: null }, NOW)
    expect(result).toEqual({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'kind', reason: 'not_requestable' } })
    expect(db.payloads('usage_consents', 'insert')).toEqual([])
    expect(db.payloads('usage_requests', 'insert')).toEqual([])
    expect(mail.sendEmail).not.toHaveBeenCalled()
  })

  it('fails the request when the row cannot be written, and stores no press', async () => {
    const db = createTableMockSupabase({
      usage_consents: [{ data: [] }, { data: null }, { data: null, error: { message: 'duplicate key', code: '23505' } }],
      usage_requests: opened('r-7'),
      ...PAYING,
    })
    await expect(requestMoreUsage(sb(db), actor(), { kind: 'signing', message: null }, NOW)).rejects.toMatchObject({ code: '23505' })
    expect(db.payloads('usage_requests', 'insert')).toEqual([])
  })
})

describe('requestMoreUsage for a company without a payer', () => {
  it('opens nothing: the request is stored and support is mailed with the company, the use so far, the price, who pays and how to open it', async () => {
    // Signed documents are included once: two in earlier months and one this month make 3 in all.
    countMock.mockImplementation(async (_db: unknown, _company: string, _kind: string, _period: string, options?: { before?: boolean }) =>
      options?.before ? 2 : 1,
    )
    const db = createTableMockSupabase({
      usage_requests: [{ data: [] }, { data: { id: 'r-1', created_at: AT } }],
      companies: { data: { name: 'Bygg AB', org_number: '556677-8899' } },
      ...NOT_PAYING,
    })
    const result = await requestMoreUsage(sb(db), actor(), { kind: 'signing', message: 'Vi signerar <många> avtal' }, NOW)
    expect(result).toEqual({ ok: true, created: true, data: { request_id: 'r-1', created_at: AT, opened: false } })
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
    await requestMoreUsage(sb(db), actor(), { kind: 'signing', message: null }, NOW)
    const sent = mail.sendEmail.mock.calls[0]![0] as { text: string }
    expect(sent.text).toContain('Använt totalt: 0 av 3 som ingår')
    expect(sent.text).toContain('Väntar på underskrift: 3 dokument, räknas mot det som ingår')
    expect(waitingMock).toHaveBeenCalledWith(expect.anything(), COMPANY, 'signing')
  })

  it('refuses a second request for the kind while one is unanswered, and sends nothing', async () => {
    const db = createTableMockSupabase({ usage_requests: { data: [{ id: 'r-0', created_at: '2026-11-14T08:00:00.000Z' }] } })
    const result = await requestMoreUsage(sb(db), actor(), { kind: 'peppol_send', message: null }, NOW)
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
    const result = await requestMoreUsage(sb(db), actor(), { kind: 'kivra_send', message: null }, NOW)
    expect(result).toEqual({ ok: false, code: 'USAGE_REQUEST_NOT_SENT' })
    expect(db.findCall('usage_requests', 'delete')).toBeDefined()
  })

  it('stores nothing without a mail service', async () => {
    mail.isConfigured.mockReturnValue(false)
    const db = createTableMockSupabase({ usage_requests: { data: [] } })
    const result = await requestMoreUsage(sb(db), actor(), { kind: 'signing', message: null }, NOW)
    expect(result).toEqual({ ok: false, code: 'USAGE_REQUEST_NOT_SENT' })
    expect(db.payloads('usage_requests', 'insert')).toEqual([])
  })
})

describe('askForMoreUsage', () => {
  // The door of an API key or an agent: the company pays, and still nothing opens.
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
      const result = await askForMoreUsage(sb(db), actor(), { kind: 'peppol_send', message: null }, NOW)
      expect(result).toEqual({ ok: true, created: true, data: { request_id: 'r-p', created_at: AT, opened: false } })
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
