/**
 * The payment signing link's rules (../signing-links.ts): who may send one,
 * which orders it may cover, how its token resolves, where its basket stands
 * and what the page shows. The database is a table mock; the mail, the brand
 * base URL and the payments door are stubbed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import type { ApiKeyScope } from '@/lib/auth/scope-catalog'
import type { OperationContext } from '@/lib/operations/types'
import { hashInviteToken } from '@/lib/bank-feed/invites'
import { COMPANY, EXECUTION_DAY, order, USER } from './fixtures'

const mock = vi.hoisted(() => ({ supabase: null as unknown }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => mock.supabase }))
vi.mock('@/lib/email/brand-sender', () => ({ getBaseUrlForCompany: vi.fn().mockResolvedValue('https://app.accounted.se') }))
const mail = vi.hoisted(() => ({ sendPaymentSigningRequestMail: vi.fn() }))
vi.mock('@/lib/email/send-payment-signing-request', () => mail)
const door = vi.hoisted(() => ({ openPaymentsDoor: vi.fn() }))
vi.mock('../switched-on', () => door)

import {
  cancelPaymentSigningLink,
  consumePaymentSigningLink,
  describePaymentSigningLink,
  issuePaymentSigningLink,
  linkState,
  listOpenPaymentSigningLinks,
  previewPaymentSigningLink,
  resolvePaymentSigningLink,
  signingBelongsToLink,
  signingLinkDone,
  type PaymentSigningLinkRow,
} from '../signing-links'
import type { PaymentOrderBatchRow } from '../types'

const LINK_ID = '55555555-5555-4555-8555-555555555555'
const OTHER_USER = 'user-2'
const HOUR = 60 * 60 * 1000

let db: ReturnType<typeof createTableMockSupabase>
let ctx: OperationContext

function linkRow(overrides: Partial<PaymentSigningLinkRow> = {}): PaymentSigningLinkRow {
  return {
    id: LINK_ID,
    company_id: COMPANY,
    created_by: USER,
    recipient_email: 'anna@example.se',
    note: 'Oktober',
    order_ids: ['o1', 'o2'],
    total_amount: 1475,
    currency: 'SEK',
    expires_at: new Date(Date.now() + 72 * HOUR).toISOString(),
    mail_sent_at: null,
    batch_id: null,
    consumed_at: null,
    cancelled_at: null,
    created_at: new Date().toISOString(),
    ...overrides,
  }
}

const inserted = () => db.payloads('payment_signing_links', 'insert') as Array<Record<string, unknown>>

/** A Nordea personkonto number: the holder's personnummer, after clearing 3300. */
const PERSONKONTO = '9001012385'

/** An employee's net pay, to the account on the employee card. */
function employeeOrder(id: string) {
  return order(id, {
    purpose: 'salary',
    supplier_invoice_id: null,
    salary_run_id: 'run-1',
    employee_id: `emp-${id}`,
    payee_type: 'bank_account',
    payee_bankgiro: null,
    payee_clearing: '3300',
    payee_account: PERSONKONTO,
    payee_name: 'Anna Exempel',
    payee_source: 'employee',
    reference_type: 'message',
    reference: 'Lön 2026-10',
  })
}

/** A supplier paid to a bank account. */
const SUPPLIER_ACCOUNT = { payee_type: 'bank_account', payee_bankgiro: null, payee_clearing: '6000', payee_account: '123456789', payee_source: 'supplier', reference_type: 'message', reference: 'F-1001' } as const

beforeEach(() => {
  vi.clearAllMocks()
  db = createTableMockSupabase({
    company_members: { data: { role: 'owner' } },
    payment_orders: { data: [order('o1'), order('o2', { amount: 737.5 })] },
    payment_signing_links: { data: [] },
    companies: { data: { name: 'Bolaget AB', team_id: null } },
    profiles: { data: { full_name: 'Karin Byråsson' } },
  })
  mock.supabase = db.supabase
  ctx = { supabase: db.supabase as never, companyId: COMPANY, userId: USER, log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never }
  door.openPaymentsDoor.mockResolvedValue({ ok: true, provider: { id: 'open_payments' } })
  mail.sendPaymentSigningRequestMail.mockResolvedValue({ emailSent: true })
})

describe('issuePaymentSigningLink', () => {
  it('stores only the hash, covers exactly the orders, mails the link and answers the url once', async () => {
    db.setTable('payment_signing_links', [{ data: [] }, { data: { id: LINK_ID } }, { data: null }])
    const result = await issuePaymentSigningLink(ctx, { orderIds: ['o1', 'o2', 'o1'], recipientEmail: ' Anna@Example.se ', note: '  Oktober  ' })
    expect(result.ok).toBe(true)
    if (!result.ok || result.dryRun) throw new Error('unexpected')
    expect(result.data).toMatchObject({ signing_link_id: LINK_ID, email_sent: true, order_count: 2, total_amount: 1475, currency: 'SEK' })
    const token = result.data.url.split('/betala/')[1]!
    expect(result.data.url).toBe(`https://app.accounted.se/betala/${token}`)
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    const [row] = inserted()
    expect(row).toMatchObject({
      company_id: COMPANY,
      created_by: USER,
      token_hash: hashInviteToken(token),
      recipient_email: 'anna@example.se',
      note: 'Oktober',
      order_ids: ['o1', 'o2'],
      total_amount: 1475,
      currency: 'SEK',
    })
    expect(JSON.stringify(row)).not.toContain(token)
    const hours = (new Date(String(row!.expires_at)).getTime() - Date.now()) / HOUR
    expect(Math.round(hours)).toBe(72)
    expect(mail.sendPaymentSigningRequestMail).toHaveBeenCalledWith(
      expect.objectContaining({ email: 'anna@example.se', url: result.data.url, orderCount: 2, totalAmount: 1475, companyName: 'Bolaget AB', requester: 'Karin Byråsson', note: 'Oktober' }),
    )
    expect(db.payloads('payment_signing_links', 'update')).toEqual([expect.objectContaining({ mail_sent_at: expect.any(String) })])
  })

  it('answers the url with email_sent false when nobody is named or the mail fails', async () => {
    db.setTable('payment_signing_links', [{ data: [] }, { data: { id: LINK_ID } }])
    const plain = await issuePaymentSigningLink(ctx, { orderIds: ['o1', 'o2'] })
    expect(plain.ok && !plain.dryRun && plain.data.email_sent).toBe(false)
    expect(mail.sendPaymentSigningRequestMail).not.toHaveBeenCalled()

    db.setTable('payment_signing_links', [{ data: [] }, { data: { id: LINK_ID } }])
    mail.sendPaymentSigningRequestMail.mockResolvedValue({ emailSent: false })
    const failed = await issuePaymentSigningLink(ctx, { orderIds: ['o1', 'o2'], recipientEmail: 'anna@example.se' })
    expect(failed.ok && !failed.dryRun && failed.data.email_sent).toBe(false)
    expect(failed.ok && !failed.dryRun && failed.data.url).toContain('/betala/')
  })

  it("mails the number of payments and the total, never an employee's account", async () => {
    db.setTable('payment_orders', { data: [employeeOrder('o1'), employeeOrder('o2')] })
    db.setTable('payment_signing_links', [{ data: [] }, { data: { id: LINK_ID } }, { data: null }])
    const result = await issuePaymentSigningLink(ctx, { orderIds: ['o1', 'o2'], recipientEmail: 'anna@example.se' })
    expect(result.ok && !result.dryRun && result.data.email_sent).toBe(true)
    // The mail is made from these alone (send-payment-signing-request.ts), and it may be forwarded with the link.
    const [params] = mail.sendPaymentSigningRequestMail.mock.calls[0]!
    expect(params).toMatchObject({ orderCount: 2, totalAmount: 1475 })
    expect(JSON.stringify(params)).not.toContain(PERSONKONTO)
  })

  it.each([
    ['more than the bank takes with a BankID', 3_400_000, 3_000_000],
    ['no more than that', 1_475, null],
  ])('tells the mail what the bank takes with a BankID when the payments are %s', async (_, amount, bankIdLimit) => {
    const seb = { ...order('any').debtor_snapshot!, bic: 'ESSESESS' }
    db.setTable('payment_orders', { data: [order('o1', { amount, debtor_snapshot: seb })] })
    db.setTable('payment_signing_links', [{ data: [] }, { data: { id: LINK_ID } }, { data: null }])
    expect(await issuePaymentSigningLink(ctx, { orderIds: ['o1'], recipientEmail: 'anna@example.se' })).toMatchObject({ ok: true })
    expect(mail.sendPaymentSigningRequestMail).toHaveBeenCalledWith(expect.objectContaining({ bankIdLimit }))
  })

  it('covers approved orders only', async () => {
    db.setTable('payment_orders', { data: [order('o1'), order('o2', { status: 'submitted' })] })
    const result = await issuePaymentSigningLink(ctx, { orderIds: ['o1', 'o2'] })
    expect(result).toMatchObject({ ok: false, code: 'PAYMENT_ORDERS_WRONG_STATUS', details: { orders: [{ id: 'o2', status: 'submitted' }] } })
    db.setTable('payment_orders', { data: [order('o1'), order('o2', { status: 'draft' })] })
    expect(await issuePaymentSigningLink(ctx, { orderIds: ['o1', 'o2'] })).toMatchObject({ ok: false, code: 'PAYMENT_ORDERS_WRONG_STATUS' })
    expect(inserted()).toEqual([])
  })

  describe('for the second signature (SEB takes it through the API)', () => {
    const second = [order('o1', { status: 'awaiting_second_signer', batch_id: 'b-seb' }), order('o2', { status: 'awaiting_second_signer', batch_id: 'b-seb', amount: 737.5 })]
    const API = { second_signature_via_api: true }

    it('covers every order of one signing the bank holds for another signatory, and names that signing', async () => {
      db.setTable('payment_orders', { data: second })
      db.setTable('payment_order_events', { data: [{ payment_order_id: 'o1', detail: API }, { payment_order_id: 'o2', detail: API }] })
      db.setTable('payment_signing_links', [{ data: [] }, { data: { id: LINK_ID } }, { data: null }])

      const result = await issuePaymentSigningLink(ctx, { orderIds: ['o1', 'o2'], recipientEmail: 'anna@example.se' })

      expect(result).toMatchObject({ ok: true, data: { signing_link_id: LINK_ID, order_count: 2 } })
      expect(inserted()).toEqual([expect.objectContaining({ order_ids: ['o1', 'o2'], batch_id: 'b-seb' })])
      expect(await previewPaymentSigningLink(ctx, { orderIds: ['o1', 'o2'] })).toMatchObject({ ok: true, preview: { second_signature: true } })
    })

    it('refuses a bank that takes the second signature in its online bank: nothing to sign on the page', async () => {
      db.setTable('payment_orders', { data: second })
      db.setTable('payment_order_events', { data: [{ payment_order_id: 'o1', detail: {} }] })
      expect(await issuePaymentSigningLink(ctx, { orderIds: ['o1', 'o2'] })).toMatchObject({ ok: false, code: 'PAYMENT_SECOND_SIGNATURE_IN_ONLINE_BANK' })
      expect(inserted()).toEqual([])
    })

    it('names every payment of the signing that waits: the second signature signs the whole basket', async () => {
      db.setTable('payment_orders', [{ data: [second[0]!] }, { data: second }])
      db.setTable('payment_order_events', { data: [{ payment_order_id: 'o1', detail: API }] })
      expect(await issuePaymentSigningLink(ctx, { orderIds: ['o1'] })).toMatchObject({
        ok: false,
        code: 'PAYMENT_ORDERS_WRONG_STATUS',
        details: { reason: 'second_signature_names_every_payment', missing: ['o2'] },
      })
      expect(inserted()).toEqual([])
    })

    it.each([
      ['left out of the link', ['o1']],
      ['named in it', ['o1', 'o2']],
    ])('waits while the bank has not answered about a payment of the signing, which the same BankID signs: %s', async (_, orderIds) => {
      const signing = [second[0]!, { ...second[1]!, status: 'awaiting_signature' as const }]
      db.setTable('payment_orders', [{ data: signing.filter((o) => orderIds.includes(o.id)) }, { data: signing }])
      db.setTable('payment_order_events', { data: [{ payment_order_id: 'o1', detail: API }] })

      expect(await issuePaymentSigningLink(ctx, { orderIds })).toMatchObject({
        ok: false,
        code: 'PAYMENT_ORDERS_WRONG_STATUS',
        messageSv: expect.stringContaining('Banken har inte svarat om alla betalningar'),
        messageEn: expect.stringContaining('has not answered about every payment'),
        details: { bank_confirming: ['o2'] },
      })
      expect(inserted()).toEqual([])
    })

    it('names the online bank at once where it takes the second signature: no wait gives a link', async () => {
      db.setTable('payment_orders', [{ data: [second[0]!] }, { data: [second[0]!, { ...second[1]!, status: 'awaiting_signature' }] }])
      db.setTable('payment_order_events', { data: [{ payment_order_id: 'o1', detail: {} }] })
      expect(await issuePaymentSigningLink(ctx, { orderIds: ['o1'] })).toMatchObject({ ok: false, code: 'PAYMENT_SECOND_SIGNATURE_IN_ONLINE_BANK' })
    })

    it('leaves out a payment of the signing the bank took on one signature', async () => {
      db.setTable('payment_orders', [{ data: [second[0]!] }, { data: [second[0]!, { ...second[1]!, status: 'accepted' }] }])
      db.setTable('payment_order_events', { data: [{ payment_order_id: 'o1', detail: API }] })
      db.setTable('payment_signing_links', [{ data: [] }, { data: { id: LINK_ID } }])
      expect(await issuePaymentSigningLink(ctx, { orderIds: ['o1'] })).toMatchObject({ ok: true })
      expect(inserted()).toEqual([expect.objectContaining({ order_ids: ['o1'], batch_id: 'b-seb' })])
    })

    it('refuses a basket where the bank did not say the API for every payment', async () => {
      db.setTable('payment_orders', { data: second })
      db.setTable('payment_order_events', { data: [{ payment_order_id: 'o1', detail: API }, { payment_order_id: 'o2', detail: {} }] })
      expect(await issuePaymentSigningLink(ctx, { orderIds: ['o1', 'o2'] })).toMatchObject({ ok: false, code: 'PAYMENT_SECOND_SIGNATURE_IN_ONLINE_BANK' })
      expect(inserted()).toEqual([])
    })

    it('refuses orders from two signings, or not all waiting for the other signatory', async () => {
      db.setTable('payment_orders', { data: [second[0]!, { ...second[1]!, batch_id: 'b-other' }] })
      expect(await issuePaymentSigningLink(ctx, { orderIds: ['o1', 'o2'] })).toMatchObject({ ok: false, code: 'PAYMENT_ORDERS_WRONG_STATUS' })
      db.setTable('payment_orders', { data: [second[0]!, { ...second[1]!, status: 'accepted' }] })
      expect(await issuePaymentSigningLink(ctx, { orderIds: ['o1', 'o2'] })).toMatchObject({ ok: false, code: 'PAYMENT_ORDERS_WRONG_STATUS' })
      expect(inserted()).toEqual([])
    })
  })

  it('covers one account in one currency', async () => {
    db.setTable('payment_orders', { data: [order('o1'), order('o2', { cash_account_id: 'acct-2' })] })
    expect(await issuePaymentSigningLink(ctx, { orderIds: ['o1', 'o2'] })).toMatchObject({ ok: false, code: 'PAYMENT_ORDERS_MIXED_ACCOUNTS' })
    db.setTable('payment_orders', { data: [order('o1'), order('o2', { currency: 'EUR' })] })
    expect(await issuePaymentSigningLink(ctx, { orderIds: ['o1', 'o2'] })).toMatchObject({ ok: false, code: 'PAYMENT_ORDERS_MIXED_CURRENCY' })
    expect(inserted()).toEqual([])
  })

  it('answers PAYMENT_ORDER_NOT_FOUND for an order that is not the company\'s', async () => {
    db.setTable('payment_orders', { data: [order('o1')] })
    expect(await issuePaymentSigningLink(ctx, { orderIds: ['o1', 'o2'] })).toMatchObject({ ok: false, code: 'PAYMENT_ORDER_NOT_FOUND' })
  })

  it('lets owners, admins and the person who prepared every order send it; nobody else', async () => {
    db.setTable('payment_signing_links', [{ data: [] }, { data: { id: LINK_ID } }])
    db.setTable('company_members', { data: { role: 'admin' } })
    expect((await issuePaymentSigningLink({ ...ctx, userId: OTHER_USER }, { orderIds: ['o1', 'o2'] })).ok).toBe(true)

    db.setTable('company_members', { data: { role: 'member' } })
    const member = await issuePaymentSigningLink({ ...ctx, userId: OTHER_USER }, { orderIds: ['o1', 'o2'] })
    expect(member).toMatchObject({ ok: false, code: 'FORBIDDEN' })

    db.setTable('payment_signing_links', [{ data: [] }, { data: { id: LINK_ID } }])
    expect((await issuePaymentSigningLink(ctx, { orderIds: ['o1', 'o2'] })).ok).toBe(true) // the member prepared both

    db.setTable('payment_orders', { data: [order('o1'), order('o2', { user_id: OTHER_USER })] })
    expect(await issuePaymentSigningLink(ctx, { orderIds: ['o1', 'o2'] })).toMatchObject({ ok: false, code: 'FORBIDDEN' })

    db.setTable('payment_orders', { data: [order('o1'), order('o2')] })
    db.setTable('company_members', { data: { role: 'viewer' } })
    expect(await issuePaymentSigningLink(ctx, { orderIds: ['o1', 'o2'] })).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    db.setTable('company_members', { data: null })
    expect(await issuePaymentSigningLink(ctx, { orderIds: ['o1', 'o2'] })).toMatchObject({ ok: false, code: 'FORBIDDEN' })
  })

  it('sends no link over a payment further ahead than the bank takes, naming it', async () => {
    db.setTable('payment_orders', { data: [order('o1', { requested_execution_date: '2027-12-10' }), order('o2', { requested_execution_date: '2028-01-14' })] })
    expect(await issuePaymentSigningLink(ctx, { orderIds: ['o1', 'o2'], now: Date.parse('2026-12-17T09:00:00Z') })).toEqual({
      ok: false,
      code: 'PAYMENT_DATE_TOO_FAR_AHEAD',
      details: { execution_date: '2028-01-14', latest_execution_date: '2027-12-17', payment_order_ids: ['o2'] },
      messageSv: expect.stringContaining('efter 2027-12-17 kan inte signeras än'),
      messageEn: expect.stringContaining('after 2027-12-17 cannot be signed yet'),
    })
    expect(inserted()).toEqual([])
  })

  it('refuses orders another open link already covers', async () => {
    db.setTable('payment_signing_links', { data: [{ id: LINK_ID }] })
    expect(await issuePaymentSigningLink(ctx, { orderIds: ['o1', 'o2'] })).toMatchObject({ ok: false, code: 'PAYMENT_SIGNING_LINK_ALREADY_OPEN', details: { signing_link_ids: [LINK_ID] } })
    expect(db.findCall('payment_signing_links', 'overlaps')).toEqual(['order_ids', ['o1', 'o2']])
    expect(inserted()).toEqual([])
  })

  it('refuses when the company cannot pay through the bank, an empty selection and a long note', async () => {
    door.openPaymentsDoor.mockResolvedValue({ ok: false, reason: 'subscription' })
    expect(await issuePaymentSigningLink(ctx, { orderIds: ['o1'] })).toMatchObject({ ok: false, code: 'PAYMENTS_UNAVAILABLE', details: { reason: 'subscription' } })
    door.openPaymentsDoor.mockResolvedValue({ ok: true, provider: {} })
    expect(await issuePaymentSigningLink(ctx, { orderIds: [] })).toMatchObject({ ok: false, code: 'PAYMENT_ORDERS_EMPTY_SELECTION' })
    expect(await issuePaymentSigningLink(ctx, { orderIds: ['o1'], note: 'x'.repeat(501) })).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
    expect(inserted()).toEqual([])
  })
})

describe('previewPaymentSigningLink', () => {
  it('runs every rule and mints nothing: no row, no mail, no url', async () => {
    const preview = await previewPaymentSigningLink(ctx, { orderIds: ['o1', 'o2'], recipientEmail: 'anna@example.se' })
    expect(preview).toMatchObject({
      ok: true,
      dryRun: true,
      preview: { payment_order_ids: ['o1', 'o2'], order_count: 2, total_amount: 1475, currency: 'SEK', recipient_email: 'anna@example.se', email_will_be_sent: true, valid_hours: 72, url: null },
    })
    expect(inserted()).toEqual([])
    expect(mail.sendPaymentSigningRequestMail).not.toHaveBeenCalled()
    db.setTable('payment_orders', { data: [order('o1', { status: 'cancelled' }), order('o2')] })
    expect(await previewPaymentSigningLink(ctx, { orderIds: ['o1', 'o2'] })).toMatchObject({ ok: false, code: 'PAYMENT_ORDERS_WRONG_STATUS' })
  })
})

describe('a link over a payment to an employee', () => {
  const asked = { orderIds: ['o1', 'o2'], recipientEmail: 'anna@example.se' }
  const KEY: ApiKeyScope[] = ['suppliers:read', 'suppliers:write', 'payroll:write']
  beforeEach(() => db.setTable('payment_orders', { data: [order('o1'), employeeOrder('o2')] }))

  it('is refused a key without payroll:read, which names whom it is sent to: no row, no mail, no name', async () => {
    for (const refused of [await issuePaymentSigningLink({ ...ctx, keyScopes: KEY }, asked), await previewPaymentSigningLink({ ...ctx, keyScopes: KEY }, asked)]) {
      expect(refused).toMatchObject({ ok: false, code: 'INSUFFICIENT_SCOPE', details: { required_scope: 'payroll:read', payment_order_ids: ['o2'] } })
      expect(JSON.stringify(refused)).not.toMatch(/Anna|9001012385/)
    }
    expect(inserted()).toEqual([])
    expect(mail.sendPaymentSigningRequestMail).not.toHaveBeenCalled()
    // Without that payment it is made.
    db.setTable('payment_orders', { data: [order('o1')] })
    expect(await previewPaymentSigningLink({ ...ctx, keyScopes: KEY }, { ...asked, orderIds: ['o1'] })).toMatchObject({ ok: true })
  })

  it('is made by a key with payroll:read and by a person, and its preview says whose accounts are paid', async () => {
    for (const keyScopes of [[...KEY, 'payroll:read' as const], undefined]) {
      expect(await previewPaymentSigningLink({ ...ctx, keyScopes }, asked)).toMatchObject({
        ok: true,
        preview: {
          payees: ['Derome Bygg AB', 'Anna Exempel'],
          payment_orders: [{ payment_order_id: 'o1', payee_source: 'supplier' }, { payment_order_id: 'o2', payee_source: 'employee' }],
        },
      })
    }
  })
})

describe('resolvePaymentSigningLink', () => {
  const token = 'A'.repeat(43)

  it('refuses a malformed token without reading, and looks a token up by its hash', async () => {
    expect(await resolvePaymentSigningLink(db.supabase as never, 'short')).toEqual({ ok: false, reason: 'invalid_format' })
    expect(db.supabase.from).not.toHaveBeenCalled()
    db.setTable('payment_signing_links', { data: null })
    expect(await resolvePaymentSigningLink(db.supabase as never, token)).toEqual({ ok: false, reason: 'not_found' })
    expect(db.findCall('payment_signing_links', 'eq')).toEqual(['token_hash', hashInviteToken(token)])
    expect(db.findCall('payment_signing_links', 'select')?.[0]).not.toContain('token_hash')
  })

  it('throws a failed read instead of calling the link not found', async () => {
    db.setTable('payment_signing_links', { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })
    await expect(resolvePaymentSigningLink(db.supabase as never, token)).rejects.toMatchObject({
      code: 'TRANSIENT_ERROR',
      message: expect.stringContaining('statement timeout'),
    })
  })

  it('refuses an expired and a cancelled link', async () => {
    db.setTable('payment_signing_links', { data: linkRow({ expires_at: new Date(Date.now() - 1000).toISOString() }) })
    expect(await resolvePaymentSigningLink(db.supabase as never, token)).toEqual({ ok: false, reason: 'expired' })
    db.setTable('payment_signing_links', { data: linkRow({ cancelled_at: new Date().toISOString() }) })
    expect(await resolvePaymentSigningLink(db.supabase as never, token, { allowConsumedWithinMs: HOUR })).toEqual({ ok: false, reason: 'cancelled' })
  })

  it('answers a consumed link only within the grace window asked for', async () => {
    db.setTable('payment_signing_links', { data: linkRow({ consumed_at: new Date(Date.now() - 60_000).toISOString() }) })
    expect(await resolvePaymentSigningLink(db.supabase as never, token)).toEqual({ ok: false, reason: 'consumed' })
    expect((await resolvePaymentSigningLink(db.supabase as never, token, { allowConsumedWithinMs: HOUR })).ok).toBe(true)
    db.setTable('payment_signing_links', { data: linkRow({ consumed_at: new Date(Date.now() - 2 * HOUR).toISOString() }) })
    expect(await resolvePaymentSigningLink(db.supabase as never, token, { allowConsumedWithinMs: HOUR })).toEqual({ ok: false, reason: 'consumed' })
  })
})

describe('linkState', () => {
  const link = { order_ids: ['o1', 'o2'], batch_id: null, consumed_at: null, created_at: '2026-10-12T10:00:00Z' }
  /** A signing whose first BankID finalised; made before the link unless said otherwise. */
  const signing = (id: string, status: PaymentOrderBatchRow['status'], over: Partial<PaymentOrderBatchRow> = {}) => ({
    id,
    status,
    created_at: '2026-10-12T09:00:00Z',
    provider_authorisation_id: 'auth-1',
    signing_started_at: '2026-10-12T09:01:00Z',
    signed_at: '2026-10-12T09:02:00Z',
    ...over,
  })

  it('is ready while every order is approved', () => {
    expect(linkState(link, [order('o1'), order('o2')], null)).toBe('ready')
  })

  it('is changed when an order was cancelled, un-approved, signed elsewhere or is gone', () => {
    expect(linkState(link, [order('o1'), order('o2', { status: 'cancelled' })], null)).toBe('changed')
    expect(linkState(link, [order('o1'), order('o2', { status: 'draft' })], null)).toBe('changed')
    expect(linkState(link, [order('o1', { status: 'awaiting_signature', batch_id: 'b-dashboard' }), order('o2', { status: 'awaiting_signature', batch_id: 'b-dashboard' })], null)).toBe('changed')
    expect(linkState({ ...link, batch_id: 'b-link' }, [order('o1', { status: 'accepted', batch_id: 'b-dashboard' }), order('o2', { status: 'accepted', batch_id: 'b-dashboard' })], null)).toBe('changed')
    expect(linkState(link, [order('o1')], null)).toBe('changed')
  })

  it('is in_signing while the link\'s own signing holds every order unsigned, and done once it is past', () => {
    const own = { ...link, batch_id: 'b-link' }
    const waiting = [order('o1', { status: 'submitted', batch_id: 'b-link' }), order('o2', { status: 'submitted', batch_id: 'b-link' })]
    expect(linkState(own, waiting, signing('b-link', 'created'))).toBe('in_signing')
    expect(linkState(own, waiting, signing('b-link', 'awaiting_signature'))).toBe('in_signing')
    expect(linkState(own, waiting, signing('b-link', 'failed'))).toBe('changed')
    // Nobody knows what became of one of them at the bank: the sender looks, nothing is signed here.
    expect(linkState(own, [waiting[0]!, { ...waiting[1]!, outcome_unknown_at: '2026-10-12T15:00:00Z' }], signing('b-link', 'created'))).toBe('changed')
    // Its BankID finalised, and the bank has confirmed only one of them yet.
    const confirming = [order('o1', { status: 'accepted', batch_id: 'b-link' }), order('o2', { status: 'awaiting_signature', batch_id: 'b-link' })]
    expect(linkState(own, confirming, signing('b-link', 'signed'))).toBe('done')
    expect(linkState(own, [order('o1', { status: 'accepted', batch_id: 'b-link' }), order('o2', { status: 'executed', batch_id: 'b-link' })], null)).toBe('done')
    expect(linkState({ ...own, consumed_at: new Date().toISOString() }, waiting, null)).toBe('done')
  })

  it('is second_signature while its signing holds every order for another signatory, and done once that signature is given', () => {
    const own = { ...link, batch_id: 'b-seb' }
    const second = [order('o1', { status: 'awaiting_second_signer', batch_id: 'b-seb' }), order('o2', { status: 'awaiting_second_signer', batch_id: 'b-seb' })]
    expect(linkState(own, second, signing('b-seb', 'awaiting_second_signer'))).toBe('second_signature')
    expect(linkState({ ...own, consumed_at: new Date().toISOString() }, second, signing('b-seb', 'awaiting_second_signer'))).toBe('done')
    expect(linkState(own, second.map((o) => ({ ...o, status: 'accepted' as const })), signing('b-seb', 'signed'))).toBe('done')
  })

  it('is changed, never done, when the bank refused one payment and another still waits for the second signature', () => {
    const own = { ...link, batch_id: 'b-seb' }
    const at = (id: string, status: 'rejected' | 'accepted' | 'awaiting_second_signer') => order(id, { status, batch_id: 'b-seb' })
    const mixed = [at('o1', 'rejected'), at('o2', 'awaiting_second_signer')]
    const waiting = signing('b-seb', 'awaiting_second_signer')
    expect(linkState(own, mixed, waiting)).toBe('changed')
    // A second BankID that failed runs no more.
    expect(linkState(own, mixed, { ...waiting, provider_authorisation_id: 'auth-2', signing_started_at: null })).toBe('changed')
    // A second BankID is open, or its answer was never read: the next press follows it.
    expect(linkState(own, mixed, { ...waiting, provider_authorisation_id: 'auth-2', signing_started_at: '2026-10-12T11:00:00Z' })).toBe('done')
    // The first signatory's own link, older than the signing it started: they have signed.
    expect(linkState(own, mixed, { ...waiting, created_at: '2026-10-12T11:00:00Z' })).toBe('done')
    // Accepted: the signature is given, and the bank has not confirmed the other one yet.
    expect(linkState(own, [at('o1', 'accepted'), at('o2', 'awaiting_second_signer')], waiting)).toBe('done')
    expect(linkState({ ...own, order_ids: ['o1', 'o2', 'o3'] }, [at('o1', 'accepted'), ...mixed.map((o, i) => ({ ...o, id: `o${i + 2}` }))], waiting)).toBe('done')
    // Every one refused: nothing waits for a signature.
    expect(linkState(own, [at('o1', 'rejected'), at('o2', 'rejected')], waiting)).toBe('done')
  })
})

describe('signingLinkDone', () => {
  it('is the end of a finalised BankID, never of a second signature that failed', () => {
    expect(signingLinkDone({ status: 'signed', failure_code: null })).toBe(true)
    expect(signingLinkDone({ status: 'awaiting_second_signer', failure_code: null })).toBe(true)
    expect(signingLinkDone({ status: 'awaiting_second_signer', failure_code: 'USER_CANCEL' })).toBe(false)
    expect(signingLinkDone({ status: 'awaiting_signature', failure_code: null })).toBe(false)
  })
})

describe('signingBelongsToLink', () => {
  it('admits the link\'s own signing, or one holding only the link\'s orders; never another', async () => {
    expect(await signingBelongsToLink(db.supabase as never, linkRow({ batch_id: 'b-link' }), 'b-link')).toBe(true)
    db.setTable('payment_orders', { data: [{ id: 'o1' }, { id: 'o2' }] })
    expect(await signingBelongsToLink(db.supabase as never, linkRow({ batch_id: 'b-link' }), 'b-new')).toBe(true)
    db.setTable('payment_orders', { data: [{ id: 'o1' }, { id: 'o9' }] })
    expect(await signingBelongsToLink(db.supabase as never, linkRow(), 'b-other')).toBe(false)
    db.setTable('payment_orders', { data: [] })
    expect(await signingBelongsToLink(db.supabase as never, linkRow(), 'b-unknown')).toBe(false)
  })
})

describe('cancelPaymentSigningLink', () => {
  it('lets the sender cancel an open link, and answers the same twice', async () => {
    db.setTable('payment_signing_links', [{ data: linkRow() }, { data: [{ id: LINK_ID }] }])
    expect(await cancelPaymentSigningLink(ctx, { signingLinkId: LINK_ID })).toEqual({ ok: true, data: { signing_link_id: LINK_ID, cancelled: true } })
    expect(db.payloads('payment_signing_links', 'update')).toEqual([expect.objectContaining({ cancelled_at: expect.any(String) })])
    db.setTable('payment_signing_links', { data: linkRow({ cancelled_at: new Date().toISOString() }) })
    expect((await cancelPaymentSigningLink(ctx, { signingLinkId: LINK_ID })).ok).toBe(true)
  })

  it('refuses a member who did not send it, an unknown link and a consumed one', async () => {
    db.setTable('company_members', { data: { role: 'member' } })
    db.setTable('payment_signing_links', { data: linkRow() })
    expect(await cancelPaymentSigningLink({ ...ctx, userId: OTHER_USER }, { signingLinkId: LINK_ID })).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    db.setTable('payment_signing_links', { data: null })
    expect(await cancelPaymentSigningLink(ctx, { signingLinkId: LINK_ID })).toMatchObject({ ok: false, code: 'PAYMENT_SIGNING_LINK_NOT_FOUND' })
    db.setTable('payment_signing_links', { data: linkRow({ consumed_at: new Date().toISOString() }) })
    expect(await cancelPaymentSigningLink(ctx, { signingLinkId: LINK_ID })).toMatchObject({ ok: false, code: 'PAYMENT_SIGNING_LINK_NOT_OPEN' })
  })

  it.each([
    ['signed through', { consumed_at: '2026-12-01T10:00:00Z' }, { ok: false, code: 'PAYMENT_SIGNING_LINK_NOT_OPEN' }],
    ['cancelled by someone else', { cancelled_at: '2026-12-01T10:00:00Z' }, { ok: true, data: { signing_link_id: LINK_ID, cancelled: true } }],
  ])('answers what closed the link when it was %s between the read and the write', async (_what, closed, answer) => {
    db.setTable('payment_signing_links', [{ data: linkRow() }, { data: [] }, { data: linkRow(closed) }])
    expect(await cancelPaymentSigningLink(ctx, { signingLinkId: LINK_ID })).toMatchObject(answer)
  })

  it('says on a dry run that a BankID was started from the link', async () => {
    db.setTable('payment_signing_links', { data: linkRow({ batch_id: 'b-link' }) })
    db.setTable('payment_orders', { data: [order('o1', { status: 'submitted', batch_id: 'b-link' }), order('o2', { status: 'submitted', batch_id: 'b-link' })] })
    db.setTable('payment_order_batches', { data: { id: 'b-link', status: 'created' } })
    expect(await cancelPaymentSigningLink(ctx, { signingLinkId: LINK_ID, dryRun: true })).toMatchObject({ ok: true, preview: { state: 'in_signing' } })
  })

  it('answers what the link covers on a dry run, under the same rules, and cancels nothing', async () => {
    db.setTable('payment_signing_links', { data: linkRow() })
    db.setTable('payment_orders', { data: [order('o1'), order('o2')] })
    expect(await cancelPaymentSigningLink(ctx, { signingLinkId: LINK_ID, dryRun: true })).toMatchObject({
      ok: true,
      dryRun: true,
      preview: { signing_link_id: LINK_ID, state: 'ready', recipient_email: 'anna@example.se', payment_order_ids: ['o1', 'o2'], order_count: 2, total_amount: 1475, currency: 'SEK', already_cancelled: false },
    })
    db.setTable('payment_signing_links', { data: linkRow({ consumed_at: new Date().toISOString() }) })
    expect(await cancelPaymentSigningLink(ctx, { signingLinkId: LINK_ID, dryRun: true })).toMatchObject({ ok: false, code: 'PAYMENT_SIGNING_LINK_NOT_OPEN' })
    db.setTable('company_members', { data: { role: 'member' } })
    db.setTable('payment_signing_links', { data: linkRow() })
    expect(await cancelPaymentSigningLink({ ...ctx, userId: OTHER_USER }, { signingLinkId: LINK_ID, dryRun: true })).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    expect(db.payloads('payment_signing_links', 'update')).toEqual([])
  })
})

describe('listOpenPaymentSigningLinks and consumePaymentSigningLink', () => {
  it('lists the open links without their token, and consumes a link once', async () => {
    db.setTable('payment_signing_links', { data: [{ ...linkRow(), mail_sent_at: '2026-10-14T09:00:00Z' }] })
    const open = await listOpenPaymentSigningLinks(ctx)
    expect(open).toEqual([expect.objectContaining({ signing_link_id: LINK_ID, recipient_email: 'anna@example.se', payment_order_ids: ['o1', 'o2'], email_sent: true })])
    expect(db.findCall('payment_signing_links', 'select')?.[0]).not.toContain('token_hash')
    db.setTable('payment_signing_links', { data: null })
    await consumePaymentSigningLink(db.supabase as never, LINK_ID)
    expect(db.findCalls('payment_signing_links', 'is')).toEqual(expect.arrayContaining([['consumed_at', null], ['cancelled_at', null]]))
  })
})

describe('describePaymentSigningLink', () => {
  it('answers the basket the page shows: who asked, each payment, the account paying (masked), the total and the state', async () => {
    db.setTable('payment_orders', {
      data: [
        order('o1', { debtor_snapshot: { iban: 'SE3550000000054910000003', bban: null, bic: 'ESSESESS', name: 'Företagskonto', currency: 'SEK', bank_name: 'SEB' } }),
        order('o2', { payee_type: 'bank_account', payee_bankgiro: null, payee_clearing: '3300', payee_account: '1234567', reference_type: 'message', reference: 'F-1001' }),
      ],
    })
    db.setTable('companies', { data: { name: 'Bolaget AB', team_id: 'team-1' } })
    db.setTable('team_members', { data: { team_id: 'team-1', teams: { name: 'Byrån AB', kind: 'byra' } } })
    const page = await describePaymentSigningLink(db.supabase as never, linkRow())
    expect(page).toMatchObject({
      state: 'ready',
      company_name: 'Bolaget AB',
      requester: 'Byrån AB',
      note: 'Oktober',
      bank_name: 'SEB',
      account: { name: 'Företagskonto', iban: 'SE35 **** 0003' },
      order_count: 2,
      total_amount: 1475,
      currency: 'SEK',
      signing: null,
    })
    expect(page.orders).toEqual([
      expect.objectContaining({ payment_order_id: 'o1', payee_name: 'Derome Bygg AB', payee_label: 'BG 5050-1055', amount: 737.5, reference_type: 'ocr', reference: '4400112233', status: 'approved' }),
      expect.objectContaining({ payment_order_id: 'o2', payee_label: '3300 1234567', reference_type: 'message', reference: 'F-1001' }),
    ])
    expect(JSON.stringify(page)).not.toContain('SE3550000000054910000003')
  })

  it("shows an employee's account as Betalningar does, the clearing number and the last four digits, and a supplier's in full", async () => {
    db.setTable('payment_orders', { data: [employeeOrder('o1'), order('o2', SUPPLIER_ACCOUNT)] })
    const page = await describePaymentSigningLink(db.supabase as never, linkRow())
    expect(page.orders).toEqual([
      expect.objectContaining({ payment_order_id: 'o1', payee_name: 'Anna Exempel', payee_label: '3300-****2385', reference: 'Lön 2026-10' }),
      expect.objectContaining({ payment_order_id: 'o2', payee_label: '6000 123456789' }),
    ])
    // Nothing a link holder reads carries the personnummer the personkonto number is.
    expect(JSON.stringify(page)).not.toContain(PERSONKONTO)
    expect(JSON.stringify(page)).not.toContain(PERSONKONTO.slice(0, 6))
    // The table mock answers every column: the read itself must name the one the mask is decided by.
    expect(db.findCall('payment_orders', 'select')?.[0]).toContain('payee_source')
  })

  it('names, for the payments to the skattekonto in the basket, the other payments of their amount, each other among them', async () => {
    const tax = order('o1', { purpose: 'skattekonto', amount: 30568, created_at: '2026-11-23T08:44:29Z' })
    const taxAgain = order('o2', { purpose: 'skattekonto', amount: 30568, created_at: '2026-11-23T08:48:12Z', requested_execution_date: '2031-10-20' })
    db.setTable('payment_orders', (calls: Array<{ method: string; args: unknown[] }>) => {
      const select = String(calls.find((c) => c.method === 'select')?.args[0] ?? '')
      // The duplicate read (the check Betalningar names them by), else the basket.
      if (select.includes('signing:payment_order_batches')) {
        return {
          data: [
            { id: 'o1', status: 'approved', amount: '30568.00', requested_execution_date: EXECUTION_DAY, executed_at: null, created_at: '2026-11-23T08:50:00+00:00', signing: null },
            { id: 'o2', status: 'approved', amount: '30568.00', requested_execution_date: '2031-10-20', executed_at: null, created_at: '2026-11-23T08:50:00+00:00', signing: null },
            { id: 'signed-elsewhere', status: 'accepted', amount: '30568.00', requested_execution_date: '2031-10-19', executed_at: null, created_at: '2026-11-23T08:50:00+00:00', signing: null },
          ],
        }
      }
      return { data: [tax, taxAgain] }
    })

    const page = await describePaymentSigningLink(db.supabase as never, linkRow())

    // Each named once: the payment signed elsewhere, and the basket's two, which pay the same sum twice.
    expect(page.possible_duplicates).toEqual([
      { code: 'possible_duplicate', payment_order_id: 'signed-elsewhere', status: 'accepted', requested_execution_date: '2031-10-19', executed_at: null, pays_declaration: true },
      { code: 'possible_duplicate', payment_order_id: 'o2', status: 'approved', requested_execution_date: '2031-10-20', executed_at: null, pays_declaration: false },
      { code: 'possible_duplicate', payment_order_id: 'o1', status: 'approved', requested_execution_date: EXECUTION_DAY, executed_at: null, pays_declaration: false },
    ])
    expect(db.findCalls('payment_orders', 'eq')).toEqual(expect.arrayContaining([['purpose', 'skattekonto']]))
    // The basket and one duplicate read for both of its payments.
    expect(db.findCalls('payment_orders', 'select')).toHaveLength(2)
  })

  it('names nothing for a basket without a payment to the skattekonto', async () => {
    const page = await describePaymentSigningLink(db.supabase as never, linkRow())
    expect(page.possible_duplicates).toEqual([])
    expect(db.findCalls('payment_orders', 'select')).toHaveLength(1)
  })

  it('says of a salary in the basket why it looks paid already, for whoever signs it without a login', async () => {
    const [paid, waiting] = [employeeOrder('o1'), { ...employeeOrder('o2'), amount: 28000 }]
    db.setTable('payment_orders', { data: [paid, waiting] })
    db.setTable('salary_runs', { data: [{ id: 'run-1', status: 'approved', payment_date: '2026-10-25', payment_file_generated_at: null, salary_entry_id: null }] })
    db.setTable('transactions', {
      data: [{ id: 'tx-1', date: '2026-10-23', value_date: '2026-10-23', amount: -737.5, currency: 'SEK', cash_account_id: 'acct-1', journal_entry_id: null, is_ignored: false }],
    })

    const page = await describePaymentSigningLink(db.supabase as never, linkRow())

    expect(page.orders.map((o) => o.looks_paid)).toEqual([[{ code: 'bank_row', date: '2026-10-23' }], undefined])
    // The table mock answers every column: the basket's own read must name the ones the check goes by.
    for (const column of ['salary_run_id', 'employee_id', 'cash_account_id', 'requested_execution_date', 'created_at']) expect(db.findCall('payment_orders', 'select')?.[0]).toContain(column)

    // Advisory: the page opens without the reason when it cannot be read.
    db.setTable('salary_runs', { data: null, error: { message: 'boom' } })
    expect((await describePaymentSigningLink(db.supabase as never, linkRow())).orders.map((o) => o.looks_paid)).toEqual([undefined, undefined])
  })

  it('says which bank row a supplier invoice in the basket looks paid by, without its id or the numbers in its text', async () => {
    const invoice = (id: string) => ({ id, supplier_id: `supplier-${id}`, invoice_date: '2026-10-01', due_date: '2026-10-31', payment_reference: null, total: 737.5, currency: 'SEK', payments: [] })
    db.setTable('payment_orders', { data: [order('o1', { supplier_invoice_id: 'inv-1' }), order('o2', { supplier_invoice_id: 'inv-2', amount: 1000 })] })
    db.setTable('supplier_invoices', { data: [invoice('inv-1'), invoice('inv-2')] })
    db.setTable('open_bank_rows', { data: [{ id: 'tx-1' }] })
    db.setTable('transactions', (chain: Array<{ method: string; args: unknown[] }>) => ({
      data: chain.some(({ method, args }) => method === 'in' && (args[1] as number[]).includes(-737.5))
        ? [{ id: 'tx-1', date: '2026-10-23', value_date: '2026-10-23', amount: -737.5, currency: 'SEK', cash_account_id: 'acct-1', description: `INTERNET BET TILL 3300${PERSONKONTO}`, is_ignored: false }]
        : [],
    }))

    const page = await describePaymentSigningLink(db.supabase as never, linkRow())

    expect(page.orders.map((o) => o.looks_paid)).toEqual([[{ code: 'unmatched_bank_row', date: '2026-10-23', text: 'INTERNET BET TILL [nummer]' }], undefined])
    // A bank's text may hold a personkonto number, and the link may be forwarded.
    expect(JSON.stringify(page)).not.toContain(PERSONKONTO)
    for (const column of ['supplier_invoice_id', 'amount', 'currency']) expect(db.findCall('payment_orders', 'select')?.[0]).toContain(column)

    // Advisory: the page opens without the line when it cannot be read.
    db.setTable('supplier_invoices', { data: null, error: { message: 'boom' } })
    expect((await describePaymentSigningLink(db.supabase as never, linkRow())).orders.map((o) => o.looks_paid)).toEqual([undefined, undefined])
  })

  it('says of a tax payment in the basket that the same amount with the same OCR has left the bank, by the day alone', async () => {
    const OCR = '1655446688087'
    db.setTable('payment_orders', { data: [order('o1', { purpose: 'skattekonto', reference_type: 'ocr', reference: OCR, requested_execution_date: '2026-10-23', created_at: '2026-10-20T08:00:00Z' }), order('o2')] })
    db.setTable('transactions', { data: [{ id: 'tx-1', date: '2026-10-23', value_date: '2026-10-23', amount: -737.5, currency: 'SEK', cash_account_id: 'acct-1', description: 'Bg-bet.', reference: OCR, is_ignored: false }] })

    const page = await describePaymentSigningLink(db.supabase as never, linkRow())

    expect(page.orders.map((o) => o.looks_paid)).toEqual([[{ code: 'same_ocr_bank_row', date: '2026-10-23' }], undefined])
    for (const column of ['purpose', 'reference_type', 'reference', 'requested_execution_date', 'created_at']) expect(db.findCall('payment_orders', 'select')?.[0]).toContain(column)
  })

  it('leaves out every number of four digits or more that a bank row carries, and keeps the words', async () => {
    db.setTable('payment_orders', { data: [order('o1', { supplier_invoice_id: 'inv-1' })] })
    db.setTable('supplier_invoices', { data: [{ id: 'inv-1', supplier_id: 'supplier-1', invoice_date: '2026-10-01', due_date: '2026-10-31', payment_reference: null, total: 737.5, currency: 'SEK', payments: [] }] })
    db.setTable('open_bank_rows', { data: [{ id: 'tx-1' }] })
    for (const [text, shown] of [
      ['INTERNET BET 1', 'INTERNET BET 1'],
      ['Överföring 850101-1234', 'Överföring [nummer]'],
      ['KONTO 5012-3456789', 'KONTO [nummer]'],
      ['BET 123 456 789 HYRA 12', 'BET [nummer] HYRA 12'],
      ['KORTKÖP 261023 CAFÉ', 'KORTKÖP [nummer] CAFÉ'],
    ]) {
      db.setTable('transactions', (chain: Array<{ method: string; args: unknown[] }>) => ({
        data: chain.some(({ method, args }) => method === 'in' && (args[1] as number[]).includes(-737.5))
          ? [{ id: 'tx-1', date: '2026-10-23', value_date: '2026-10-23', amount: -737.5, currency: 'SEK', cash_account_id: 'acct-1', description: text, is_ignored: false }]
          : [],
      }))
      const page = await describePaymentSigningLink(db.supabase as never, linkRow({ order_ids: ['o1'] }))
      expect(page.orders[0]!.looks_paid).toEqual([{ code: 'unmatched_bank_row', date: '2026-10-23', text: shown }])
    }
  })

  it('asks nothing of what looks paid on a link that can no longer be signed', async () => {
    db.setTable('payment_orders', { data: [order('o1', { supplier_invoice_id: 'inv-1' }), order('o2', { status: 'cancelled' })] })
    expect((await describePaymentSigningLink(db.supabase as never, linkRow())).state).toBe('changed')
    expect(db.findCalls('supplier_invoices', 'select')).toEqual([])
  })

  it('names the sender by name without a byrå, and reads the link\'s signing', async () => {
    db.setTable('payment_orders', { data: [order('o1', { status: 'submitted', batch_id: 'b-link' }), order('o2', { status: 'submitted', batch_id: 'b-link' })] })
    db.setTable('payment_order_batches', { data: { id: 'b-link', status: 'created' } })
    const page = await describePaymentSigningLink(db.supabase as never, linkRow({ batch_id: 'b-link' }))
    expect(page).toMatchObject({ requester: 'Karin Byråsson', state: 'in_signing', signing: { batch_id: 'b-link', status: 'created' }, second_signature_here: false })
  })

  it('says when the bank waits for another signatory who signs on a page, from its message', async () => {
    db.setTable('payment_orders', { data: [order('o1', { status: 'awaiting_second_signer', batch_id: 'b-seb' }), order('o2', { status: 'awaiting_second_signer', batch_id: 'b-seb' })] })
    db.setTable('payment_order_batches', { data: { id: 'b-seb', status: 'awaiting_second_signer' } })
    db.setTable('payment_order_events', { data: [{ payment_order_id: 'o1', detail: { second_signature_via_api: true } }, { payment_order_id: 'o2', detail: { second_signature_via_api: true } }] })
    const page = await describePaymentSigningLink(db.supabase as never, linkRow({ batch_id: 'b-seb' }))
    expect(page).toMatchObject({ state: 'second_signature', signing: { batch_id: 'b-seb', status: 'awaiting_second_signer' }, second_signature_here: true })
  })

  it('names the sender, not their personal team, when the company sits in a personal team', async () => {
    db.setTable('payment_orders', { data: [order('o1')] })
    db.setTable('companies', { data: { name: 'Bolaget AB', team_id: 'team-1' } })
    db.setTable('team_members', { data: { team_id: 'team-1', teams: { name: 'Personal', kind: 'personal' } } })
    const page = await describePaymentSigningLink(db.supabase as never, linkRow())
    expect(page.requester).toBe('Karin Byråsson')
  })
})
