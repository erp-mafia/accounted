import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

const { supabase: mockSupabase, reset } = createQueuedMockSupabase()

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(mockSupabase),
}))

vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))

vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

vi.mock('@/lib/auth/rate-limit-http', () => ({
  checkRateLimit: vi.fn().mockResolvedValue({ ok: true }),
  getRedis: vi.fn(() => null),
}))

// The rules are unit-tested in lib/webshop-orders/payment-feeds; here the
// routes' envelopes: auth, validation, the outcome mapped to the dashboard
// shapes.
const svc = vi.hoisted(() => ({
  listAvailablePaymentFeedProviders: vi.fn(),
  listPaymentFeedConnections: vi.fn(),
  connectPaymentFeedProvider: vi.fn(),
  disconnectPaymentFeedConnection: vi.fn(),
  updatePaymentFeedSettings: vi.fn(),
  fetchPaymentFeedsNow: vi.fn(),
  syncPaymentFeedConnection: vi.fn(),
  previewSupplierInvoiceHandoff: vi.fn(),
  handOverSupplierInvoices: vi.fn(),
  takeBackSupplierInvoice: vi.fn(),
}))
vi.mock('@/lib/webshop-orders/payment-feeds/handoffs', () => ({
  previewSupplierInvoiceHandoff: svc.previewSupplierInvoiceHandoff,
  handOverSupplierInvoices: svc.handOverSupplierInvoices,
  takeBackSupplierInvoice: svc.takeBackSupplierInvoice,
}))
vi.mock('@/lib/webshop-orders/payment-feeds/service', () => ({
  listAvailablePaymentFeedProviders: svc.listAvailablePaymentFeedProviders,
  listPaymentFeedConnections: svc.listPaymentFeedConnections,
  connectPaymentFeedProvider: svc.connectPaymentFeedProvider,
  disconnectPaymentFeedConnection: svc.disconnectPaymentFeedConnection,
  updatePaymentFeedSettings: svc.updatePaymentFeedSettings,
  fetchPaymentFeedsNow: svc.fetchPaymentFeedsNow,
  paymentFeedsConnectDeps: () => ({}),
}))
vi.mock('@/lib/webshop-orders/payment-feeds/sync', () => ({ syncPaymentFeedConnection: svc.syncPaymentFeedConnection }))
vi.mock('@/lib/auth/api-keys', () => ({ createServiceClientNoCookies: () => ({}) }))
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (fn: () => void | Promise<void>) => void fn(),
}))

import { checkRateLimit } from '@/lib/auth/rate-limit-http'
import { GET as listProviders } from '../providers/route'
import { GET as listConnections, POST as connect } from '../connections/route'
import { POST as disconnect } from '../connections/[id]/disconnect/route'
import { PATCH as updateSettings } from '../connections/[id]/settings/route'
import { POST as fetchNow } from '../fetch/route'
import { POST as handOver } from '../supplier-invoices/route'
import { POST as previewHandOver } from '../supplier-invoices/preview/route'
import { POST as takeBack } from '../supplier-invoices/take-back/route'

const BASE = '/api/webshop-orders/payment-feeds'
const ID = '550e8400-e29b-41d4-a716-446655440000'
const CASH = '11111111-1111-4111-8111-111111111111'
const NO_PARAMS = { params: Promise.resolve({}) }
const WITH_ID = { params: Promise.resolve({ id: ID }) }
const SECRET = 'sk_live_this_must_never_come_back'
const CONNECT_BODY = { provider: 'examplepay', credentials: { client_id: 'client-1', client_secret: SECRET } }

interface Envelope {
  data?: Record<string, unknown>
  error?: { code: string; message?: string; message_en?: string }
  warnings?: unknown[]
}

const HANDOFF_BODY = { connection_id: ID, supplier_invoice_ids: [CASH] }

const req = (url: string, method: string, body?: unknown) => createMockRequest(url, { method, ...(body === undefined ? {} : { body }) })
const CTX = { supabase: mockSupabase, companyId: 'company-1', userId: 'user-1' }

describe('/api/webshop-orders/payment-feeds routes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: { id: 'user-1', email: 'test@test.se' } } })
    vi.mocked(checkRateLimit).mockResolvedValue({ ok: true })
  })

  it('answers 401 without a session on every route', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })
    const responses = await Promise.all([
      listProviders(req(`${BASE}/providers`, 'GET'), NO_PARAMS),
      listConnections(req(`${BASE}/connections`, 'GET'), NO_PARAMS),
      connect(req(`${BASE}/connections`, 'POST', CONNECT_BODY), NO_PARAMS),
      disconnect(req(`${BASE}/connections/${ID}/disconnect`, 'POST'), WITH_ID),
      updateSettings(req(`${BASE}/connections/${ID}/settings`, 'PATCH', { settings: {} }), WITH_ID),
      fetchNow(req(`${BASE}/fetch`, 'POST', {}), NO_PARAMS),
      handOver(req(`${BASE}/supplier-invoices`, 'POST', HANDOFF_BODY), NO_PARAMS),
      previewHandOver(req(`${BASE}/supplier-invoices/preview`, 'POST', HANDOFF_BODY), NO_PARAMS),
      takeBack(req(`${BASE}/supplier-invoices/take-back`, 'POST', { supplier_invoice_id: ID }), NO_PARAMS),
    ])
    for (const response of responses) expect(response.status).toBe(401)
    for (const fn of Object.values(svc)) expect(fn).not.toHaveBeenCalled()
  })

  it('answers 400 for malformed input before any service runs, and echoes no credential', async () => {
    const responses = await Promise.all([
      connect(req(`${BASE}/connections`, 'POST', { provider: 'examplepay' }), NO_PARAMS),
      connect(req(`${BASE}/connections`, 'POST', { provider: 'examplepay', credentials: { 'Client Secret': SECRET } }), NO_PARAMS),
      connect(req(`${BASE}/connections`, 'POST', { provider: 'examplepay', credentials: { client_secret: '', client_id: SECRET } }), NO_PARAMS),
      connect(req(`${BASE}/connections`, 'POST', { provider: '', credentials: { client_secret: SECRET } }), NO_PARAMS),
      updateSettings(req(`${BASE}/connections/${ID}/settings`, 'PATCH', { settings: { payouts_from: '30/11' } }), WITH_ID),
      updateSettings(req(`${BASE}/connections/${ID}/settings`, 'PATCH', { settings: { accounts: [{ ref: 'acc', cash_account_id: 'x' }] } }), WITH_ID),
      updateSettings(req(`${BASE}/connections/${ID}/settings`, 'PATCH', { settings: { wallet_account: '1941' } }), WITH_ID),
      updateSettings(req(`${BASE}/connections/${ID}/settings`, 'PATCH', {}), WITH_ID),
      fetchNow(req(`${BASE}/fetch`, 'POST', { connection_id: 'not-a-uuid' }), NO_PARAMS),
      handOver(req(`${BASE}/supplier-invoices`, 'POST', { ...HANDOFF_BODY, supplier_invoice_ids: [] }), NO_PARAMS),
      previewHandOver(req(`${BASE}/supplier-invoices/preview`, 'POST', { supplier_invoice_ids: [ID] }), NO_PARAMS),
      takeBack(req(`${BASE}/supplier-invoices/take-back`, 'POST', { supplier_invoice_id: 'si-1' }), NO_PARAMS),
    ])
    for (const response of responses) {
      expect(response.status).toBe(400)
      expect(await response.text()).not.toContain(SECRET)
    }
    for (const fn of Object.values(svc)) expect(fn).not.toHaveBeenCalled()
  })

  it('answers 404 for a connection the company does not have, and for an id that is no uuid', async () => {
    svc.disconnectPaymentFeedConnection.mockResolvedValue({ ok: false, code: 'PAYMENT_FEED_CONNECTION_NOT_FOUND' })
    svc.updatePaymentFeedSettings.mockResolvedValue({ ok: false, code: 'PAYMENT_FEED_CONNECTION_NOT_FOUND' })
    svc.fetchPaymentFeedsNow.mockResolvedValue({ ok: false, code: 'PAYMENT_FEED_CONNECTION_NOT_FOUND' })
    const gone = await Promise.all([
      disconnect(req(`${BASE}/connections/${ID}/disconnect`, 'POST'), WITH_ID),
      updateSettings(req(`${BASE}/connections/${ID}/settings`, 'PATCH', { settings: { payouts_from: '2026-12-01' } }), WITH_ID),
      fetchNow(req(`${BASE}/fetch`, 'POST', { connection_id: ID }), NO_PARAMS),
    ])
    for (const response of gone) {
      const { status, body } = await parseJsonResponse<Envelope>(response)
      expect(status).toBe(404)
      expect(body.error?.code).toBe('PAYMENT_FEED_CONNECTION_NOT_FOUND')
    }

    vi.clearAllMocks()
    const malformed = { params: Promise.resolve({ id: 'new' }) }
    const notUuid = await Promise.all([
      disconnect(req(`${BASE}/connections/new/disconnect`, 'POST'), malformed),
      updateSettings(req(`${BASE}/connections/new/settings`, 'PATCH', { settings: {} }), malformed),
    ])
    for (const response of notUuid) {
      const { status, body } = await parseJsonResponse<Envelope>(response)
      expect(status).toBe(404)
      expect(body.error?.code).toBe('PAYMENT_FEED_CONNECTION_NOT_FOUND')
    }
    expect(svc.disconnectPaymentFeedConnection).not.toHaveBeenCalled()
    expect(svc.updatePaymentFeedSettings).not.toHaveBeenCalled()
  })

  it('lists the providers Connect offers and the connections of the active company', async () => {
    svc.listAvailablePaymentFeedProviders.mockResolvedValue({ ok: true, data: { providers: [{ ref: 'examplepay' }], available: true } })
    svc.listPaymentFeedConnections.mockResolvedValue({ ok: true, data: { connections: [{ id: ID }], available: true } })
    const providers = await parseJsonResponse<Envelope>(await listProviders(req(`${BASE}/providers`, 'GET'), NO_PARAMS))
    expect(providers).toMatchObject({ status: 200, body: { data: { providers: [{ ref: 'examplepay' }], available: true } } })
    const connections = await parseJsonResponse<Envelope>(await listConnections(req(`${BASE}/connections`, 'GET'), NO_PARAMS))
    expect(connections).toMatchObject({ status: 200, body: { data: { connections: [{ id: ID }] } } })
    expect(svc.listAvailablePaymentFeedProviders).toHaveBeenCalledWith(expect.objectContaining(CTX))
    expect(svc.listPaymentFeedConnections).toHaveBeenCalledWith(expect.objectContaining(CTX), { include_ended: true })
  })

  it('connects with the credentials as typed, answers 201 without them, and starts the first read after the answer', async () => {
    svc.connectPaymentFeedProvider.mockResolvedValue({ ok: true, created: true, data: { connection: { id: ID, provider: 'examplepay' }, reconnected: false } })
    svc.syncPaymentFeedConnection.mockResolvedValue({})
    const response = await connect(req(`${BASE}/connections`, 'POST', CONNECT_BODY), NO_PARAMS)
    const text = await response.clone().text()
    const { status, body } = await parseJsonResponse<Envelope>(response)
    expect(status).toBe(201)
    expect(body.data).toEqual({ connection: { id: ID, provider: 'examplepay' }, reconnected: false })
    expect(text).not.toContain(SECRET)
    expect(svc.connectPaymentFeedProvider).toHaveBeenCalledWith(expect.objectContaining(CTX), CONNECT_BODY)
    expect(svc.syncPaymentFeedConnection).toHaveBeenCalledWith(expect.anything(), ID, expect.anything())
  })

  it('answers 200 for a reconnect, and the service\'s refusal with its status and code', async () => {
    svc.connectPaymentFeedProvider.mockResolvedValueOnce({ ok: true, created: false, data: { connection: { id: ID }, reconnected: true } })
    expect((await connect(req(`${BASE}/connections`, 'POST', CONNECT_BODY), NO_PARAMS)).status).toBe(200)

    const refusals: Array<[string, number]> = [
      ['PAYMENT_FEED_CREDENTIALS_INVALID', 400],
      ['PAYMENT_FEED_COMPANY_MISMATCH', 409],
      ['PAYMENT_FEED_ALREADY_CONNECTED', 409],
      ['PAYMENT_FEED_MERCHANT_UNNAMED', 409],
      ['PAYMENT_FEED_SANDBOX_BLOCKED', 403],
      ['PAYMENT_FEED_CONNECT_UNCONFIGURED', 503],
      ['PAYMENT_FEED_CONNECT_FAILED', 502],
    ]
    for (const [code, expected] of refusals) {
      svc.connectPaymentFeedProvider.mockResolvedValueOnce({ ok: false, code })
      const response = await connect(req(`${BASE}/connections`, 'POST', CONNECT_BODY), NO_PARAMS)
      const text = await response.clone().text()
      const { status, body } = await parseJsonResponse<Envelope>(response)
      expect([code, status]).toEqual([code, expected])
      expect(body.error?.code).toBe(code)
      expect(text).not.toContain(SECRET)
    }
  })

  it('says in plain words that the provider has made no payout yet, and when to connect again', async () => {
    svc.connectPaymentFeedProvider.mockResolvedValueOnce({ ok: false, code: 'PAYMENT_FEED_MERCHANT_UNNAMED' })
    const { status, body } = await parseJsonResponse<Envelope>(await connect(req(`${BASE}/connections`, 'POST', CONNECT_BODY), NO_PARAMS))
    expect(status).toBe(409)
    expect(body.error?.message).toMatch(/inte gjort någon utbetalning/)
    expect(body.error?.message).toMatch(/Koppla igen efter den första utbetalningen/)
    expect(body.error?.message_en).toMatch(/Connect again after the first payout/)
  })

  it('limits how often a company may try credentials and fetch, ten and twelve an hour, before any service runs', async () => {
    vi.mocked(checkRateLimit).mockImplementation(async () => ({
      ok: false,
      response: NextResponse.json({ error: 'För många förfrågningar. Försök igen om en stund.' }, { status: 429 }),
    }))
    expect((await connect(req(`${BASE}/connections`, 'POST', CONNECT_BODY), NO_PARAMS)).status).toBe(429)
    expect((await fetchNow(req(`${BASE}/fetch`, 'POST', {}), NO_PARAMS)).status).toBe(429)
    expect(svc.connectPaymentFeedProvider).not.toHaveBeenCalled()
    expect(svc.fetchPaymentFeedsNow).not.toHaveBeenCalled()
    expect(vi.mocked(checkRateLimit).mock.calls.map((call) => call[0])).toEqual([
      { prefix: 'payment_feeds:connect', identifier: 'company-1', maxRequests: 10, windowMs: 60 * 60 * 1000 },
      { prefix: 'payment_feeds:fetch', identifier: 'company-1', maxRequests: 12, windowMs: 60 * 60 * 1000 },
    ])
  })

  it('does not count a malformed connect against the limit', async () => {
    await connect(req(`${BASE}/connections`, 'POST', { provider: 'examplepay' }), NO_PARAMS)
    expect(checkRateLimit).not.toHaveBeenCalled()
  })

  it('saves settings, disconnects with its warning, and fetches on request', async () => {
    const settings = { accounts: [{ ref: 'acc-sek', cash_account_id: CASH, sync_from: '2026-12-01' }], payouts_from: null }
    svc.updatePaymentFeedSettings.mockResolvedValue({ ok: true, data: { connection_id: ID, settings } })
    const saved = await parseJsonResponse<Envelope>(
      await updateSettings(req(`${BASE}/connections/${ID}/settings`, 'PATCH', { settings }), WITH_ID),
    )
    expect(saved).toMatchObject({ status: 200, body: { data: { connection_id: ID, settings } } })
    expect(svc.updatePaymentFeedSettings).toHaveBeenCalledWith(expect.objectContaining(CTX), { connection_id: ID, settings })

    svc.updatePaymentFeedSettings.mockResolvedValueOnce({ ok: false, code: 'PAYMENT_FEED_CASH_ACCOUNT_CURRENCY', details: { account_ref: 'acc-sek' } })
    const refused = await parseJsonResponse<Envelope>(
      await updateSettings(req(`${BASE}/connections/${ID}/settings`, 'PATCH', { settings }), WITH_ID),
    )
    expect(refused).toMatchObject({ status: 400, body: { error: { code: 'PAYMENT_FEED_CASH_ACCOUNT_CURRENCY' } } })

    svc.disconnectPaymentFeedConnection.mockResolvedValue({
      ok: true,
      data: { connection_id: ID, status: 'disconnected' },
      warnings: [{ code: 'PAYMENT_FEED_DISCONNECT_REMOTE_FAILED', message_sv: 'x', message_en: 'y' }],
    })
    const ended = await parseJsonResponse<Envelope>(await disconnect(req(`${BASE}/connections/${ID}/disconnect`, 'POST'), WITH_ID))
    expect(ended).toMatchObject({ status: 200, body: { data: { status: 'disconnected' }, warnings: [{ code: 'PAYMENT_FEED_DISCONNECT_REMOTE_FAILED' }] } })
    expect(svc.disconnectPaymentFeedConnection).toHaveBeenCalledWith(expect.objectContaining(CTX), { connection_id: ID })

    svc.fetchPaymentFeedsNow.mockResolvedValue({ ok: true, data: { results: [{ connectionId: ID, status: 'synced' }] } })
    const fetched = await parseJsonResponse<Envelope>(await fetchNow(req(`${BASE}/fetch`, 'POST', { connection_id: ID }), NO_PARAMS))
    expect(fetched).toMatchObject({ status: 200, body: { data: { results: [{ connectionId: ID }] } } })
    expect(svc.fetchPaymentFeedsNow).toHaveBeenCalledWith(expect.objectContaining(CTX), { connection_id: ID }, { deadlineMs: expect.any(Number) })
  })

  it('hands supplier invoices over, previews it and takes one back, for the company of the session', async () => {
    const result = { provider_name: 'Examplepay', handed_over: [CASH], waiting: [], refused: [] }
    svc.handOverSupplierInvoices.mockResolvedValue({ ok: true, data: result })
    svc.previewSupplierInvoiceHandoff.mockResolvedValue({ ok: true, data: { eligible: [], excluded: [] } })
    svc.takeBackSupplierInvoice.mockResolvedValue({ ok: true, data: { taken_back: true } })

    const handed = await parseJsonResponse<Envelope>(await handOver(req(`${BASE}/supplier-invoices`, 'POST', HANDOFF_BODY), NO_PARAMS))
    expect(handed).toMatchObject({ status: 200, body: { data: result } })
    expect(svc.handOverSupplierInvoices).toHaveBeenCalledWith(expect.objectContaining(CTX), HANDOFF_BODY, {})
    expect((await previewHandOver(req(`${BASE}/supplier-invoices/preview`, 'POST', HANDOFF_BODY), NO_PARAMS)).status).toBe(200)
    expect((await takeBack(req(`${BASE}/supplier-invoices/take-back`, 'POST', { supplier_invoice_id: ID }), NO_PARAMS)).status).toBe(200)
    expect(svc.takeBackSupplierInvoice).toHaveBeenCalledWith(expect.objectContaining(CTX), { supplier_invoice_id: ID }, {})
  })

  it.each([
    ['PAYMENT_FEED_CONNECTION_NOT_FOUND', 404],
    ['PAYMENT_FEED_TAKES_NO_INVOICES', 409],
    ['PAYMENT_FEED_SANDBOX_BLOCKED', 403],
  ])('answers a refused hand-over as %s', async (code, status) => {
    svc.handOverSupplierInvoices.mockResolvedValue({ ok: false, code })
    const answer = await parseJsonResponse<Envelope>(await handOver(req(`${BASE}/supplier-invoices`, 'POST', HANDOFF_BODY), NO_PARAMS))
    expect(answer.status).toBe(status)
    expect(answer.body.error?.code).toBe(code)
  })

  it.each([
    ['SI_HANDOFF_NOT_FOUND', 404],
    ['SI_HANDOFF_PAYMENT_UNDER_WAY', 409],
  ])('answers an invoice that can not be taken back as %s, in Swedish', async (code, status) => {
    svc.takeBackSupplierInvoice.mockResolvedValue({ ok: false, code })
    const answer = await parseJsonResponse<Envelope>(await takeBack(req(`${BASE}/supplier-invoices/take-back`, 'POST', { supplier_invoice_id: ID }), NO_PARAMS))
    expect(answer.status).toBe(status)
    expect(answer.body.error?.message).toMatch(/^Fakturan /)
  })

  it('limits how often invoices are handed over and taken back, before any service runs', async () => {
    vi.mocked(checkRateLimit).mockResolvedValue({ ok: false, response: NextResponse.json({ error: { code: 'RATE_LIMITED' } }, { status: 429 }) })
    expect((await handOver(req(`${BASE}/supplier-invoices`, 'POST', HANDOFF_BODY), NO_PARAMS)).status).toBe(429)
    expect((await takeBack(req(`${BASE}/supplier-invoices/take-back`, 'POST', { supplier_invoice_id: ID }), NO_PARAMS)).status).toBe(429)
    expect(svc.handOverSupplierInvoices).not.toHaveBeenCalled()
    expect(svc.takeBackSupplierInvoice).not.toHaveBeenCalled()
  })
})
