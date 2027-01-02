import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { order } from '@/lib/payments/orders/__tests__/fixtures'
const { auth, write, browser, enabled, current, store, account } = vi.hoisted(() => ({ account: { next: null as null | (() => string) }, auth: vi.fn(), write: vi.fn(), browser: vi.fn(), enabled: vi.fn(), current: vi.fn(), store: { value: null as unknown } }))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: auth }))
vi.mock('@/lib/auth/require-write', () => ({ requireWritePermission: write }))
vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: async () => 'company-1' }))
vi.mock('@/lib/bank-browser/client', () => ({ bankBrowserOriginAllowed: (r: Request) => r.headers.get('origin') === 'https://accounted-dev.example.test', bankBrowserRequest: browser }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => store.value }))
vi.mock('@/lib/payments/northmill/provider', () => ({ northmillPaymentsEnabled: enabled }))
vi.mock('@/lib/payments/northmill/debtor', () => ({ nativeInvoiceSourceCurrent: current }))
vi.mock('@/lib/company/org-number', () => ({ companyOrgNumber: async () => '5566778899' }))
vi.mock('@/lib/sandbox/guard', () => ({ isSandboxCompany: async () => false }))
vi.mock('@/lib/payments/northmill/order-intent', () => ({ northmillOrderIntent: () => ({ digest: 'a'.repeat(64), payload: { intent: { orderId: id }, ...(account.next ? { accountNumber: account.next() } : {}) } }) }))
import { DELETE, GET, POST } from '../route'
import { northmillSessionResource } from '@/lib/payments/northmill/session-route'
const id = '11111111-1111-4111-8111-111111111111', origin = 'https://accounted-dev.example.test'
const params = (resource?: string, key = id): never => ({ params: Promise.resolve({ id: key, ...(resource ? { resource } : {}) }) }) as never
const request = (method = 'GET', body?: unknown, requestOrigin = origin) => new Request(`${origin}/api/payments/northmill/session`, { method, headers: { Origin: requestOrigin, 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
let db: ReturnType<typeof createTableMockSupabase>
beforeEach(() => {
  vi.clearAllMocks(); account.next = null; enabled.mockReturnValue(true); current.mockResolvedValue(true)
  db = createTableMockSupabase({ payment_orders: { data: order(id, { provider: 'northmill', status: 'approved' }) }, payment_order_native_bindings: { data: null }, 'rpc:bind_northmill_payment_session': { data: true } })
  store.value = db.supabase
  auth.mockResolvedValue({ user: { id: 'user-1' }, supabase: db.supabase }); write.mockResolvedValue({ ok: true })
  browser.mockResolvedValue(Response.json({ id: 'session', expiresAt: new Date(Date.now() + 600000).toISOString() }, { status: 201 }))
})
describe('native bank login and owned resources', () => {
  it('requires authentication and write permission for both entry and resource routes', async () => {
    for (const route of [POST, northmillSessionResource]) {
      auth.mockResolvedValueOnce({ error: Response.json({}, { status: 401 }) })
      expect((await route(request('POST', { order_id: id }), params())).status).toBe(401)
      write.mockResolvedValueOnce({ ok: false, response: Response.json({}, { status: 403 }) })
      expect((await route(request('POST', { order_id: id }), params())).status).toBe(403)
    }
    expect(browser).not.toHaveBeenCalled()
  })
  it('gates availability and rejects untrusted origins, extra fields and non-native orders', async () => {
    expect(await (await GET(request(), params())).json()).toEqual({ enabled: true })
    expect((await POST(request('POST', { order_id: id }, 'https://evil.test'), params())).status).toBe(403)
    expect((await POST(request('POST', { order_id: id, amount: 1 }), params())).status).toBe(400)
    enabled.mockReturnValueOnce(false)
    expect((await POST(request('POST', { order_id: id }), params())).status).toBe(403)
    db = createTableMockSupabase({ payment_orders: { data: null } }); auth.mockResolvedValue({ user: { id: 'user-1' }, supabase: db.supabase })
    expect((await POST(request('POST', { order_id: id }), params())).status).toBe(404)
    expect(browser).not.toHaveBeenCalled()
  })
  it('binds the server-resolved instruction and leaves all bank writes to later explicit signing', async () => {
    const result = await POST(request('POST', { order_id: id }), params())
    expect(result.status).toBe(201)
    expect(browser).toHaveBeenCalledWith('company-1', 'user-1', '/sessions', 'POST', { organizationNumber: '5566778899', bank: 'northmill-payment', intent: { orderId: id } })
    expect(db.supabase.rpc).toHaveBeenCalledWith('bind_northmill_payment_session', expect.objectContaining({ p_company_id: 'company-1', p_order_id: id, p_user_id: 'user-1' }))
  })
  it('closes only an owned, confirmed-cancelled bank session when preparing a reviewed next attempt', async () => {
    db.setTable('payment_order_native_bindings', { data: { session_id: 'old-session', user_id: 'user-1', expires_at: new Date(Date.now() + 600000).toISOString(), input_digest: 'b'.repeat(64) } })
    db.setTable('payment_order_events', { data: [{ payment_order_id: id }] })
    browser.mockResolvedValueOnce(Response.json({ payment: { state: 'cancelled' } }))
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({ id: 'new-session', expiresAt: new Date(Date.now() + 600000).toISOString() }, { status: 201 }))
    expect((await POST(request('POST', { order_id: id }), params())).status).toBe(201)
    expect(browser).toHaveBeenNthCalledWith(2, 'company-1', 'user-1', '/sessions/old-session', 'DELETE')
    expect(db.findCalls('payment_order_events', 'in')).toContainEqual(['event_type', ['provider_cancelled', 'left_unsigned']])
    expect(db.supabase.rpc).toHaveBeenCalledWith('bind_northmill_payment_session', expect.objectContaining({ p_session_id: 'new-session' }))
  })
  it('hides other signer sessions and refuses arbitrary paths or actions', async () => {
    expect((await northmillSessionResource(request(), params())).status).toBe(404)
    expect((await northmillSessionResource(request(), params('file'))).status).toBe(404)
    expect((await northmillSessionResource(request(), params(undefined, 'bad'))).status).toBe(404)
    db = createTableMockSupabase({ payment_order_native_bindings: { data: { session_id: 'private', user_id: 'other' } } }); store.value = db.supabase
    expect((await northmillSessionResource(request(), params())).status).toBe(404)
    expect(browser).not.toHaveBeenCalled()
  })
  it('persists only verified bank binding metadata and rejects a different order', async () => {
    db = createTableMockSupabase({ payment_order_native_bindings: { data: { session_id: 'private', user_id: 'user-1' } } }); store.value = db.supabase
    browser.mockResolvedValueOnce(Response.json({ paymentReady: true, payment: { orderId: 'other', digest: 'a'.repeat(64) } }))
    expect((await northmillSessionResource(request(), params())).status).toBe(502)
    browser.mockResolvedValueOnce(Response.json({ paymentReady: true, payment: { orderId: id, digest: 'a'.repeat(64), accountId: 'native-source', transactionId: 'bank-transaction', state: 'draft_created' } }))
    expect((await northmillSessionResource(request(), params())).status).toBe(200)
    expect(db.supabase.rpc).toHaveBeenCalledWith('recover_northmill_payment_handle', expect.objectContaining({ p_order_id: id, p_session_id: 'private', p_digest: 'a'.repeat(64) }))
    expect(db.payloads('payment_order_native_bindings', 'update')).toContainEqual({ bound_digest: 'a'.repeat(64), native_account_id: 'native-source' })
    expect((await northmillSessionResource(request('POST', { type: 'click', x: 1 }), params('action'))).status).toBe(400)
    expect((await northmillSessionResource(request('POST', { type: 'same_device' }, 'https://evil.test'), params('action'))).status).toBe(403)
  })
  it('opens one login for several payments from one account and binds each', async () => {
    const other = '22222222-2222-4222-8222-222222222222'
    expect((await POST(request('POST', { order_ids: [id, id] }), params())).status).toBe(400)
    expect((await POST(request('POST', { order_ids: [id], order_id: id }), params())).status).toBe(400)
    db.setTable('payment_orders', [{ data: order(id, { provider: 'northmill', status: 'approved' }) }, { data: order(other, { provider: 'northmill', status: 'approved' }) }])
    expect((await POST(request('POST', { order_ids: [id, other] }), params())).status).toBe(201)
    expect(browser.mock.calls[0][4]).toMatchObject({ intent: { orderId: id }, more: [{ intent: { orderId: id } }] })
    for (const key of [id, other]) expect(db.supabase.rpc).toHaveBeenCalledWith('bind_northmill_payment_session', expect.objectContaining({ p_order_id: key, p_session_id: 'session' }))
    expect(db.findCalls('payment_order_native_bindings', 'neq')).toContainEqual(['session_id', 'session'])
  })
  it('keeps payments from different accounts and savings withdrawals out of a shared login', async () => {
    const pair = (change: object) => [{ data: order(id, { provider: 'northmill', status: 'approved' }) }, { data: order('22222222-2222-4222-8222-222222222222', { provider: 'northmill', status: 'approved', ...change }) }]
    for (const change of [{ cash_account_id: 'other' }, { transfer_snapshot: { from: { native_ocr: '123' } } }]) {
      db.setTable('payment_orders', pair(change))
      expect((await POST(request('POST', { order_ids: [id, '22222222-2222-4222-8222-222222222222'] }), params())).status).toBe(409)
    }
    let n = 0; account.next = () => String(n++)
    db.setTable('payment_orders', pair({})); expect((await POST(request('POST', { order_ids: [id, '22222222-2222-4222-8222-222222222222'] }), params())).status).toBe(409)
    expect(browser).not.toHaveBeenCalled()
  })
  it("closes the user's own open login and ends its bindings", async () => {
    auth.mockResolvedValueOnce({ error: Response.json({}, { status: 401 }) }); expect((await DELETE(request('DELETE'), params())).status).toBe(401)
    expect((await DELETE(request('DELETE', undefined, 'https://evil.test'), params())).status).toBe(403)
    expect(browser).not.toHaveBeenCalled()
    browser.mockResolvedValueOnce(Response.json({ ok: true }))
    expect((await DELETE(request('DELETE'), params())).status).toBe(200)
    expect(browser).toHaveBeenCalledWith('company-1', 'user-1', '/sessions', 'DELETE')
    expect(db.findCalls('payment_order_native_bindings', 'eq')).toContainEqual(['user_id', 'user-1'])
    browser.mockResolvedValueOnce(Response.json({ error: 'BROWSER_UNAVAILABLE' }, { status: 502 })); expect((await DELETE(request('DELETE'), params())).status).toBe(502)
  })
  it('saves the verified review of every payment in a shared login', async () => {
    const other = '22222222-2222-4222-8222-222222222222', row = (orderId: string, digest: string) => ({ orderId, digest: digest.repeat(64), accountId: 'native' })
    db = createTableMockSupabase({ payment_order_native_bindings: { data: { session_id: 'private', user_id: 'user-1' } } }); store.value = db.supabase
    browser.mockResolvedValueOnce(Response.json({ paymentReady: true, payment: row(other, 'b'), group: [row(other, 'b'), row(id, 'a')] }))
    expect((await (await northmillSessionResource(request(), params())).json()).payment.orderId).toBe(id)
    for (const digest of ['a', 'b']) expect(db.payloads('payment_order_native_bindings', 'update')).toContainEqual({ bound_digest: digest.repeat(64), native_account_id: 'native' })
  })
})
