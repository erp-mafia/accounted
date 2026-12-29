import { beforeEach, describe, expect, it, vi } from 'vitest'
vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements/has-capability')>()),
  hasCapability: vi.fn().mockResolvedValue(true),
}))
import { createMockRequest, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'
import { hasCapability } from '@/lib/entitlements/has-capability'

const { supabase: mockSupabase, enqueue, reset, findCall, findCalls } = createQueuedMockSupabase()

// Read in lib/payments/provider-handoffs.ts; no invoice here is with a payment provider unless a test says so.
const handoffs = vi.hoisted(() => ({
  loadOpenProviderHandoffs: vi.fn(async () => new Map<string, unknown>()),
  loadInvoiceTakingProviders: vi.fn(async () => [] as Array<{ connection_id: string; name: string }>),
  wasHandedToProvider: vi.fn(async () => false),
}))
vi.mock('@/lib/payments/provider-handoffs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/payments/provider-handoffs')>()),
  ...handoffs,
}))

// The paid suppliers' open credits (lib/supplier-invoices/open-credits.ts); none unless a test says so.
const openCredits = vi.hoisted(() => ({ openSupplierCreditsOrNone: vi.fn(async () => [] as unknown[]) }))
vi.mock('@/lib/supplier-invoices/open-credits', () => openCredits)
// The real preparation runs unless a test answers for it once.
vi.mock('@/lib/payments/orders/prepare', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/payments/orders/prepare')>()
  return { ...actual, preparePaymentOrders: vi.fn(actual.preparePaymentOrders) }
})

// Which salaries of a run have not gone out (lib/payments/orders/failed-payments.ts, tested there); none unless a test says so.
const failedPayments = vi.hoisted(() => ({ salaryPaymentsNotPaidOut: vi.fn(async (..._asked: unknown[]) => new Set<string>()) }))
vi.mock('@/lib/payments/orders/failed-payments', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/payments/orders/failed-payments')>()),
  ...failedPayments,
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(mockSupabase),
  createServiceClient: () => mockSupabase,
}))
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))

import {
  PaymentProviderError,
  registerPaymentInitiationProvider,
  resetPaymentInitiationProviders,
  type PaymentInitiationProvider,
} from '@/lib/payments/initiation/provider'
import { preparePaymentOrders } from '@/lib/payments/orders/prepare'
import { correctedSalariesToSettle } from '@/lib/salary/payment/earlier-pay'
import { GET as availability } from '../availability/route'
import { GET as usage } from '../usage/route'
import { GET as listOrders, POST as prepareOrders } from '../orders/route'
import { POST as approveOrders } from '../orders/approve/route'
import { POST as unapproveOrders } from '../orders/unapprove/route'
import { POST as cancelOrder } from '../orders/[id]/cancel/route'
import { POST as resolveOrder } from '../orders/[id]/resolve/route'
import { POST as startSigning } from '../signing/route'
import { POST as pollSigning } from '../signing/[id]/poll/route'
import { POST as restartSigning } from '../signing/[id]/restart/route'
import { POST as secondSignature } from '../signing/[id]/second-signature/route'
import { GET as verificationStatus, POST as startVerification } from '../verification/route'

const ORDER = '11111111-1111-4111-8111-111111111111'
const INVOICE = '22222222-2222-4222-8222-222222222222'
const ACCOUNT = '33333333-3333-4333-8333-333333333333'
const BATCH = '44444444-4444-4444-8444-444444444444'
const OTHER_SIGNING = '77777777-7777-4777-8777-777777777777'
const SECOND = '88888888-8888-4888-8888-888888888888'

const params = (id: string) => ({ params: Promise.resolve({ id }) })
const post = (url: string, body: unknown) => createMockRequest(url, { method: 'POST', body })

type ErrorBody = { error: { code: string } }

function draftOrder(overrides: Record<string, unknown> = {}) {
  return { id: ORDER, company_id: 'company-1', status: 'draft', payee_check: 'known', provider_payment_id: null, ...overrides }
}

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  resetPaymentInitiationProviders()
  mockSupabase.auth.getUser.mockResolvedValue({ data: { user: { id: 'user-1', email: 'test@test.se' } } })
})

describe('payments routes without a session', () => {
  it.each([
    ['GET /api/payments/availability', () => availability(createMockRequest('/api/payments/availability'), { params: Promise.resolve({}) })],
    ['GET /api/payments/orders', () => listOrders(createMockRequest('/api/payments/orders'), { params: Promise.resolve({}) })],
    ['POST /api/payments/orders', () => prepareOrders(post('/api/payments/orders', {}), { params: Promise.resolve({}) })],
    ['POST /api/payments/orders/approve', () => approveOrders(post('/api/payments/orders/approve', {}), { params: Promise.resolve({}) })],
    ['POST /api/payments/orders/unapprove', () => unapproveOrders(post('/api/payments/orders/unapprove', {}), { params: Promise.resolve({}) })],
    ['POST /api/payments/orders/:id/cancel', () => cancelOrder(post(`/api/payments/orders/${ORDER}/cancel`, {}), params(ORDER))],
    ['POST /api/payments/orders/:id/resolve', () => resolveOrder(post(`/api/payments/orders/${ORDER}/resolve`, { resolution: 'not_at_bank' }), params(ORDER))],
    ['POST /api/payments/signing', () => startSigning(post('/api/payments/signing', {}), { params: Promise.resolve({}) })],
    ['POST /api/payments/signing/:id/poll', () => pollSigning(post(`/api/payments/signing/${BATCH}/poll`, {}), params(BATCH))],
    ['POST /api/payments/signing/:id/restart', () => restartSigning(post(`/api/payments/signing/${BATCH}/restart`, {}), params(BATCH))],
    ['GET /api/payments/verification', () => verificationStatus(createMockRequest('/api/payments/verification'), { params: Promise.resolve({}) })],
    ['POST /api/payments/verification', () => startVerification(post('/api/payments/verification', {}), { params: Promise.resolve({}) })],
  ])('%s answers 401', async (_name, call) => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })
    const response = await call()
    expect(response.status).toBe(401)
  })
})

describe('payments routes validate their bodies', () => {
  it('POST /api/payments/orders needs invoices and an account', async () => {
    const response = await prepareOrders(post('/api/payments/orders', { supplier_invoice_ids: [] }), { params: Promise.resolve({}) })
    expect(response.status).toBe(400)
  })

  it('POST /api/payments/orders/approve needs order ids', async () => {
    const response = await approveOrders(post('/api/payments/orders/approve', { order_ids: ['not-a-uuid'] }), { params: Promise.resolve({}) })
    expect(response.status).toBe(400)
  })

  it('POST /api/payments/signing accepts the BankID methods and the bank page, nothing else', async () => {
    const refused = await startSigning(post('/api/payments/signing', { order_ids: [ORDER], method: 'phone' }), { params: Promise.resolve({}) })
    expect(refused.status).toBe(400)
    // 'redirect' passes validation; the dark installation then answers 403, never 400.
    const redirect = await startSigning(post('/api/payments/signing', { order_ids: [ORDER], method: 'redirect' }), { params: Promise.resolve({}) })
    expect(redirect.status).toBe(403)
  })

  it('POST /api/payments/orders/:id/resolve needs a resolution, and paid needs the payment row', async () => {
    for (const body of [{}, { resolution: 'maybe' }, { resolution: 'paid' }, { resolution: 'paid', supplier_invoice_payment_id: 'not-a-uuid' }]) {
      const response = await resolveOrder(post(`/api/payments/orders/${ORDER}/resolve`, body), params(ORDER))
      expect(response.status).toBe(400)
    }
  })

  it('POST /api/payments/signing/:id/restart needs a method', async () => {
    const response = await restartSigning(post(`/api/payments/signing/${BATCH}/restart`, {}), params(BATCH))
    expect(response.status).toBe(400)
  })
})

describe('payments routes with no provider registered (dark installation)', () => {
  it('availability says unavailable and lists no accounts', async () => {
    const { status, body } = await parseJsonResponse<{ data: { available: boolean; accounts: unknown[] } }>(
      await availability(createMockRequest('/api/payments/availability'), { params: Promise.resolve({}) }),
    )
    expect(status).toBe(200)
    expect(body.data).toEqual({ available: false, reason: 'no_provider', provider: null, accounts: [], signer_known: false, signer_remembered: false, cross_border: false, verification: null, readiness: 'unavailable', payment_providers: [] })
  })

  it('availability names the connected payment providers that take supplier invoices, and shows none when they can not be read', async () => {
    const ask = async () =>
      (await parseJsonResponse<{ data: { payment_providers: unknown } }>(await availability(createMockRequest('/api/payments/availability'), { params: Promise.resolve({}) }))).body.data
        .payment_providers
    handoffs.loadInvoiceTakingProviders.mockResolvedValueOnce([{ connection_id: 'conn-1', name: 'Examplepay' }])
    expect(await ask()).toEqual([{ connection_id: 'conn-1', name: 'Examplepay' }])
    handoffs.loadInvoiceTakingProviders.mockRejectedValueOnce(new Error('down'))
    expect(await ask()).toEqual([])
  })

  it.each([
    ['POST /api/payments/orders', () => prepareOrders(post('/api/payments/orders', { supplier_invoice_ids: [INVOICE], cash_account_id: ACCOUNT }), { params: Promise.resolve({}) })],
    ['POST /api/payments/signing', () => startSigning(post('/api/payments/signing', { order_ids: [ORDER], method: 'qr' }), { params: Promise.resolve({}) })],
    ['POST /api/payments/signing/:id/poll', () => pollSigning(post(`/api/payments/signing/${BATCH}/poll`, {}), params(BATCH))],
    ['POST /api/payments/signing/:id/restart', () => restartSigning(post(`/api/payments/signing/${BATCH}/restart`, { method: 'qr' }), params(BATCH))],
    ['POST /api/payments/signing/:id/second-signature', () => secondSignature(post(`/api/payments/signing/${BATCH}/second-signature`, { method: 'qr' }), params(BATCH))],
    ['GET /api/payments/verification', () => verificationStatus(createMockRequest('/api/payments/verification'), { params: Promise.resolve({}) })],
    ['POST /api/payments/verification', () => startVerification(post('/api/payments/verification', {}), { params: Promise.resolve({}) })],
  ])('%s answers 403 PAYMENTS_UNAVAILABLE before touching the database', async (_name, call) => {
    const { status, body } = await parseJsonResponse<ErrorBody>(await call())
    expect(status).toBe(403)
    expect(body.error.code).toBe('PAYMENTS_UNAVAILABLE')
    expect(mockSupabase.from).not.toHaveBeenCalled()
  })
})

describe('payment orders before the bank has them', () => {
  it('lists the company orders newest first, narrowed by status', async () => {
    enqueue({ data: [draftOrder()] })

    const { status, body } = await parseJsonResponse<{ data: unknown[] }>(
      await listOrders(createMockRequest('/api/payments/orders', { searchParams: { status: 'draft,bogus' } }), { params: Promise.resolve({}) }),
    )

    expect(status).toBe(200)
    expect(body.data).toHaveLength(1)
    // Named columns: the unknown outcome is shown, internals such as the idempotency key are not.
    const [columns] = findCall('payment_orders', 'select') as [string]
    expect(columns).toContain('outcome_unknown_at')
    expect(columns).not.toContain('idempotency_key')
    expect(columns).not.toContain('*')
    // The invoice brings what its document states, for the approve dialog.
    expect(columns).toContain('payment_reference')
    expect(columns).toContain('document:document_attachments!supplier_invoices_document_id_fkey(mime_type, file_name)')
    expect(findCall('payment_orders', 'eq')).toEqual(['company_id', 'company-1'])
    expect(findCall('payment_orders', 'in')).toEqual(['status', ['draft']])
  })

  it('lists a payment the bank does not find however many were made after it: a person answers about it here', async () => {
    const newest = Array.from({ length: 200 }, (_, i) => draftOrder({ id: `new-${i}`, status: 'executed' }))
    const lost = (id: string, overrides: Record<string, unknown> = {}) =>
      draftOrder({ id, status: 'accepted', provider_payment_id: `pay-${id}`, provider_status_at: '2026-10-01T08:00:00Z', provider_not_found_at: '2026-10-01T09:00:00Z', ...overrides })
    enqueue({ data: [lost('new-lost'), ...newest.slice(1)] })
    // Read with it: one the newest hold already, and one the bank has answered about since.
    enqueue({ data: [lost('new-lost'), lost('old-lost'), lost('found', { provider_status_at: '2026-10-01T10:00:00Z' })] })

    const { status, body } = await parseJsonResponse<{ data: Array<{ id: string; not_found_at_bank: boolean }> }>(
      await listOrders(createMockRequest('/api/payments/orders'), { params: Promise.resolve({}) }),
    )

    expect(status).toBe(200)
    expect(body.data).toHaveLength(201)
    expect(body.data.filter((o) => o.not_found_at_bank).map((o) => o.id)).toEqual(['new-lost', 'old-lost'])
    // Both reads are the company's own.
    expect(findCalls('payment_orders', 'eq')).toEqual([['company_id', 'company-1'], ['company_id', 'company-1']])
    expect(findCalls('payment_orders', 'in')).toEqual([['status', ['submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted']]])
    expect(findCalls('payment_orders', 'not')).toEqual([['provider_not_found_at', 'is', null]])
    // Only the newest are limited: of the others none is left out.
    expect(findCalls('payment_orders', 'limit')).toEqual([[200]])
    expect(findCalls('payment_orders', 'range')).toEqual([[0, 999]])
  })

  it('reads the list once while it holds every payment', async () => {
    enqueue({ data: [draftOrder()] })
    await listOrders(createMockRequest('/api/payments/orders'), { params: Promise.resolve({}) })
    expect(findCalls('payment_orders', 'select')).toHaveLength(1)
  })

  it('marks an order still awaiting signature in a finished signing as the bank confirming it (crm desk #1267)', async () => {
    const OTHER_BATCH = '55555555-5555-4555-8555-555555555555'
    enqueue({
      data: [
        draftOrder({ id: 'late', status: 'awaiting_signature', batch_id: BATCH, provider_payment_id: 'pay-1' }),
        draftOrder({ id: 'done', status: 'accepted', batch_id: BATCH, provider_payment_id: 'pay-2' }),
        draftOrder({ id: 'signing', status: 'awaiting_signature', batch_id: OTHER_BATCH, provider_payment_id: 'pay-3' }),
      ],
    })
    enqueue({ data: [{ id: BATCH, status: 'signed' }, { id: OTHER_BATCH, status: 'awaiting_signature' }] })

    const { status, body } = await parseJsonResponse<{ data: Array<{ id: string; bank_confirming: boolean }> }>(
      await listOrders(createMockRequest('/api/payments/orders'), { params: Promise.resolve({}) }),
    )

    expect(status).toBe(200)
    expect(body.data.map((o) => [o.id, o.bank_confirming])).toEqual([['late', true], ['done', false], ['signing', false]])
    // Only the signings of orders awaiting signature are read, for this company.
    expect(findCall('payment_order_batches', 'eq')).toEqual(['company_id', 'company-1'])
    expect(findCall('payment_order_batches', 'in')).toEqual(['id', [BATCH, OTHER_BATCH]])
  })

  it('reads no signing when no order awaits a signature', async () => {
    enqueue({ data: [draftOrder()] })

    const { body } = await parseJsonResponse<{ data: Array<{ bank_confirming: boolean; sign_again: boolean }> }>(
      await listOrders(createMockRequest('/api/payments/orders'), { params: Promise.resolve({}) }),
    )

    expect(body.data[0]!.bank_confirming).toBe(false)
    expect(body.data[0]!.sign_again).toBe(false)
    expect(findCall('payment_order_batches', 'select')).toBeUndefined()
  })

  it('offers Kontrasignera where the bank takes the second signature through the API, and leaves it to the online bank otherwise', async () => {
    const OTHER_BATCH = '55555555-5555-4555-8555-555555555555'
    enqueue({
      data: [
        draftOrder({ id: 'seb', status: 'awaiting_second_signer', batch_id: BATCH, provider_payment_id: 'pay-1' }),
        draftOrder({ id: 'online-bank', status: 'awaiting_second_signer', batch_id: OTHER_BATCH, provider_payment_id: 'pay-2' }),
        draftOrder({ id: 'planned', status: 'accepted', batch_id: OTHER_BATCH, provider_payment_id: 'pay-3' }),
      ],
    })
    enqueue({ data: [] }) // no payment of the signings was let go here
    // The bank's message with each move to awaiting_second_signer (second-signature.ts).
    enqueue({ data: [{ payment_order_id: 'seb', detail: { second_signature_via_api: true } }, { payment_order_id: 'online-bank', detail: {} }] })

    const { status, body } = await parseJsonResponse<{ data: Array<{ id: string; sign_second: boolean }> }>(
      await listOrders(createMockRequest('/api/payments/orders'), { params: Promise.resolve({}) }),
    )

    expect(status).toBe(200)
    expect(body.data.map((o) => [o.id, o.sign_second])).toEqual([
      ['seb', true],
      ['online-bank', false],
      ['planned', false],
    ])
    expect(findCall('payment_order_events', 'in')).toEqual(['payment_order_id', ['seb', 'online-bank']])
  })

  it('offers to sign again a payment waiting unsigned at the bank after its BankID was abandoned (crm#1282)', async () => {
    const OTHER_BATCH = '55555555-5555-4555-8555-555555555555'
    const STOPPED_BATCH = '66666666-6666-4666-8666-666666666666'
    enqueue({
      data: [
        draftOrder({ id: 'abandoned', status: 'submitted', batch_id: BATCH, provider_payment_id: 'pay-1' }),
        draftOrder({ id: 'sending', status: 'submitted', batch_id: OTHER_BATCH, provider_payment_id: null }),
        draftOrder({ id: 'unknown', status: 'submitted', batch_id: BATCH, provider_payment_id: 'pay-2', outcome_unknown_at: '2026-10-17T09:00:00Z' }),
        draftOrder({ id: 'stopped', status: 'submitted', batch_id: STOPPED_BATCH, provider_payment_id: 'pay-3' }),
        draftOrder({ id: 'signing', status: 'awaiting_signature', batch_id: OTHER_BATCH, provider_payment_id: 'pay-4' }),
      ],
    })
    enqueue({ data: [{ id: BATCH, status: 'created' }, { id: OTHER_BATCH, status: 'awaiting_signature' }, { id: STOPPED_BATCH, status: 'failed' }] })

    const { status, body } = await parseJsonResponse<{ data: Array<Record<string, unknown> & { id: string; sign_again: boolean }> }>(
      await listOrders(createMockRequest('/api/payments/orders'), { params: Promise.resolve({}) }),
    )

    expect(status).toBe(200)
    expect(body.data.map((o) => [o.id, o.sign_again])).toEqual([
      ['abandoned', true],
      ['sending', false],
      ['unknown', false],
      ['stopped', false],
      ['signing', false],
    ])
    // The bank's payment id is read to decide, never answered.
    expect(findCall('payment_orders', 'select')?.[0]).toContain('provider_payment_id')
    expect(body.data.every((o) => !('provider_payment_id' in o))).toBe(true)
    expect(findCall('payment_order_batches', 'in')).toEqual(['id', [BATCH, STOPPED_BATCH, OTHER_BATCH]])
  })

  it('marks a payment the bank kept unsigned after its signing stopped as a stopped signing, never as on its way', async () => {
    // A signing of a basket stopped before its BankID: the bank never answered
    // one create, and it refused to cancel the three payments it had created,
    // which still read RCVD. The fifth order was never sent and is approved
    // again, outside the signing.
    const STOPPED_BATCH = '66666666-6666-4666-8666-666666666666'
    const kept = (id: string, payment: string) =>
      draftOrder({ id, status: 'submitted', batch_id: STOPPED_BATCH, provider_payment_id: payment, provider_status: 'RCVD', provider_status_at: '2026-12-09T22:46:02Z', submitted_at: '2026-12-08T12:35:05Z' })
    enqueue({
      data: [
        kept('kept-1', 'pay-1'),
        draftOrder({ id: 'unknown', status: 'submitted', batch_id: STOPPED_BATCH, provider_payment_id: null, outcome_unknown_at: '2026-12-08T12:35:08Z' }),
        kept('kept-2', 'pay-2'),
        kept('kept-3', 'pay-3'),
        draftOrder({ id: 'never-sent', status: 'approved', batch_id: null }),
      ],
    })
    enqueue({ data: [{ id: STOPPED_BATCH, status: 'failed' }] })

    const { status, body } = await parseJsonResponse<{ data: Array<{ id: string; status: string; signing_stopped: boolean; sign_again: boolean }> }>(
      await listOrders(createMockRequest('/api/payments/orders'), { params: Promise.resolve({}) }),
    )

    expect(status).toBe(200)
    expect(body.data.map((o) => [o.id, o.signing_stopped])).toEqual([
      ['kept-1', true],
      // Its outcome is unknown: settled with Hantera (needsResolution), not cancelled.
      ['unknown', false],
      ['kept-2', true],
      ['kept-3', true],
      ['never-sent', false],
    ])
    // Nobody can sign a stopped signing again: the person cancels these instead.
    expect(body.data.every((o) => o.sign_again === false)).toBe(true)
    expect(findCall('payment_order_batches', 'in')).toEqual(['id', [STOPPED_BATCH]])
  })

  it('marks a payment the bank does not find as that alone, never as one to sign again, to sign as the other signatory or to cancel', async () => {
    const lost = { provider_payment_id: 'pay-1', provider_status_at: '2026-12-18T13:45:00Z', provider_not_found_at: '2026-12-18T14:00:00Z' }
    enqueue({
      data: [
        draftOrder({ id: 'signed', status: 'accepted', batch_id: BATCH, ...lost }),
        draftOrder({ id: 'seen', status: 'accepted', batch_id: BATCH, ...lost, seen_at_bank_at: '2026-12-19T08:00:00Z' }),
        draftOrder({ id: 'waits', status: 'submitted', batch_id: OTHER_SIGNING, ...lost }),
        draftOrder({ id: 'second', status: 'awaiting_second_signer', batch_id: SECOND, ...lost }),
        // The bank has answered about it since.
        draftOrder({ id: 'found', status: 'submitted', batch_id: OTHER_SIGNING, ...lost, provider_status_at: '2026-12-18T14:15:00Z' }),
      ],
    })
    enqueue({ data: [{ id: OTHER_SIGNING, status: 'created' }] })
    enqueue({ data: [] }) // no payment of the signing that waits for its second signature was let go here
    enqueue({ data: [] }) // the one the bank answers about was in no other signing before
    enqueue({ data: [{ id: 'waits', batch_id: OTHER_SIGNING, status: 'submitted', ...lost }] }) // and is in this one with a payment the bank does not find

    const { body } = await parseJsonResponse<{ data: Array<Record<string, unknown>> }>(
      await listOrders(createMockRequest('/api/payments/orders'), { params: Promise.resolve({}) }),
    )

    expect(body.data.map((o) => [o.id, o.not_found_at_bank, o.seen_at_bank_at, o.sign_again || o.sign_second || o.signing_stopped])).toEqual([
      ['signed', true, null, false],
      ['seen', true, '2026-12-19T08:00:00Z', false],
      ['waits', true, null, false],
      ['second', true, null, false],
      ['found', false, null, false],
    ])
    // Its signing holds one the bank does not find: it may be signed too, and is not signed again.
    expect(body.data.filter((o) => o.maybe_signed).map((o) => o.id)).toEqual(['found'])
    expect(body.data.every((o) => !('provider_not_found_at' in o))).toBe(true)
  })

  it('does not offer the second signature for a signing with a payment let go of here, which it would sign too', async () => {
    const waits = (id: string, batch: string) => draftOrder({ id, status: 'awaiting_second_signer', batch_id: batch, provider_payment_id: `pay-${id}` })
    enqueue({ data: [waits('beside-let-go', SECOND), waits('beside-ended', BATCH)] })
    enqueue({
      data: [
        { batch_id: SECOND, status: 'cancelled', provider_payment_id: 'pay-1', provider_status: 'RCVD' },
        { batch_id: BATCH, status: 'cancelled', provider_payment_id: 'pay-2', provider_status: 'CANC' },
      ],
    })
    enqueue({ data: ['beside-let-go', 'beside-ended'].map((payment_order_id) => ({ payment_order_id, detail: { second_signature_via_api: true } })) })

    const { body } = await parseJsonResponse<{ data: Array<{ id: string; sign_second: boolean; signing_stopped: boolean; second_signature_let_go: boolean }> }>(
      await listOrders(createMockRequest('/api/payments/orders'), { params: Promise.resolve({}) }),
    )

    // The one left in it waits for nobody's signature: it is cancelled and made anew.
    expect(body.data.map((o) => [o.id, o.sign_second, o.signing_stopped, o.second_signature_let_go])).toEqual([['beside-let-go', false, true, true], ['beside-ended', true, false, false]])
  })

  it('says so of one the bank does not find too, which is not cancelled here: it is removed in the online bank', async () => {
    const lost = { provider_payment_id: 'pay-1', provider_status_at: '2026-12-18T13:45:00Z', provider_not_found_at: '2026-12-18T14:00:00Z' }
    enqueue({ data: [draftOrder({ id: 'lost', status: 'awaiting_second_signer', batch_id: SECOND, ...lost })] })
    enqueue({ data: [{ batch_id: SECOND, status: 'cancelled', provider_payment_id: 'pay-2', provider_status: 'RCVD' }] })

    const { body } = await parseJsonResponse<{ data: Array<Record<string, unknown>> }>(
      await listOrders(createMockRequest('/api/payments/orders'), { params: Promise.resolve({}) }),
    )

    expect(body.data.map((o) => [o.id, o.not_found_at_bank, o.second_signature_let_go, o.signing_stopped, o.sign_second])).toEqual([['lost', true, true, false, false]])
  })

  it('names, on a payment to the skattekonto the sign dialog opens on, the payments of its amount that may already pay what it pays', async () => {
    enqueue({
      data: [
        draftOrder({ id: 'leftover', purpose: 'skattekonto', status: 'approved', amount: 30568, created_at: '2026-11-23T08:44:29Z' }),
        draftOrder({ id: 'other-tax', purpose: 'skattekonto', status: 'approved', amount: 12000, created_at: '2026-11-20T08:00:00Z' }),
        draftOrder({ id: 'draft-tax', purpose: 'skattekonto', status: 'draft', amount: 30568, created_at: '2026-11-23T08:40:00Z' }),
        draftOrder({ id: 'invoice', purpose: 'supplier_invoice', status: 'approved', amount: 30568, created_at: '2026-11-23T08:44:29Z' }),
        draftOrder({ id: 'signed', purpose: 'skattekonto', status: 'accepted', amount: 30568, created_at: '2026-11-23T08:48:12Z' }),
      ],
    })
    // One duplicate read for the two the sign dialog opens on: a draft is approved first, and a supplier payment or one the bank accepted is no signing to name it at.
    enqueue({
      data: [
        { id: 'leftover', status: 'approved', amount: '30568.00', requested_execution_date: '2026-12-14', executed_at: null, created_at: '2026-11-23T08:44:29+00:00', signing: null },
        { id: 'other-tax', status: 'approved', amount: '12000.00', requested_execution_date: '2026-12-11', executed_at: null, created_at: '2026-11-20T08:00:00+00:00', signing: null },
        { id: 'signed', status: 'accepted', amount: '30568.00', requested_execution_date: '2026-12-11', executed_at: null, created_at: '2026-11-23T08:48:12+00:00', signing: null },
      ],
    })

    const { status, body } = await parseJsonResponse<{ data: Array<Record<string, unknown> & { id: string }> }>(
      await listOrders(createMockRequest('/api/payments/orders'), { params: Promise.resolve({}) }),
    )

    expect(status).toBe(200)
    expect(body.data.find((o) => o.id === 'leftover')?.possible_duplicates).toEqual([
      { code: 'possible_duplicate', payment_order_id: 'signed', status: 'accepted', requested_execution_date: '2026-12-11', executed_at: null, pays_declaration: true },
    ])
    expect(body.data.find((o) => o.id === 'other-tax')?.possible_duplicates).toEqual([])
    for (const id of ['draft-tax', 'invoice', 'signed']) expect(body.data.find((o) => o.id === id)).not.toHaveProperty('possible_duplicates')
    // The list and one duplicate read, however many payments wait for a signature.
    expect(findCalls('payment_orders', 'select')).toHaveLength(2)
    expect(findCalls('payment_orders', 'gte')).toEqual([['created_at', '2026-09-30T22:00:00.000Z']])
    expect(findCall('payment_orders', 'select')?.[0]).toContain('purpose')
  })

  it('names whose approval an API call relayed, from each order\'s latest approval only', async () => {
    enqueue({
      data: [
        draftOrder({ id: 'relayed', status: 'approved', approved_at: '2026-12-08T09:00:00Z' }),
        draftOrder({ id: 'approved-again', status: 'approved', approved_at: '2026-12-08T10:00:00Z' }),
        draftOrder({ id: 'draft', status: 'draft', approved_at: null }),
      ],
    })
    // Newest first, as the read orders them: the second order was approved
    // with a note, taken back, and approved again in the app without one.
    enqueue({
      data: [
        { payment_order_id: 'approved-again', detail: {} },
        { payment_order_id: 'relayed', detail: { approval_note: 'Anna Berg, kundportalen' } },
        { payment_order_id: 'approved-again', detail: { approval_note: 'An earlier approval' } },
      ],
    })

    const { status, body } = await parseJsonResponse<{ data: Array<Record<string, unknown> & { id: string }> }>(
      await listOrders(createMockRequest('/api/payments/orders'), { params: Promise.resolve({}) }),
    )

    expect(status).toBe(200)
    expect(body.data.find((o) => o.id === 'relayed')?.approval_note).toBe('Anna Berg, kundportalen')
    for (const id of ['approved-again', 'draft']) expect(body.data.find((o) => o.id === id)).not.toHaveProperty('approval_note')
    // Only approvals are read, for the orders approved now or before, under the company.
    expect(findCall('payment_order_events', 'in')).toEqual(['payment_order_id', ['relayed', 'approved-again']])
    expect(findCalls('payment_order_events', 'eq')).toEqual(expect.arrayContaining([['company_id', 'company-1'], ['event_type', 'approved']]))
  })

  it('reads the approval notes 150 orders at a time, so the ids fit in the query string', async () => {
    const orders = Array.from({ length: 151 }, (_, i) => draftOrder({ id: `o${i}`, status: 'approved', approved_at: '2026-12-08T09:00:00Z' }))
    enqueue({ data: orders })
    enqueue({ data: [{ payment_order_id: 'o0', detail: { approval_note: 'Anna Berg' } }] })
    enqueue({ data: [{ payment_order_id: 'o150', detail: { approval_note: 'Bo Ek' } }] })

    const { status, body } = await parseJsonResponse<{ data: Array<Record<string, unknown> & { id: string }> }>(
      await listOrders(createMockRequest('/api/payments/orders'), { params: Promise.resolve({}) }),
    )

    expect(status).toBe(200)
    const reads = findCalls('payment_order_events', 'in').map((args) => (args[1] as string[]).length)
    // The approval notes, then the history (order-ending.ts), each in slices of its own size.
    expect(reads).toEqual([150, 1, 100, 51])
    expect(body.data.find((o) => o.id === 'o0')?.approval_note).toBe('Anna Berg')
    expect(body.data.find((o) => o.id === 'o150')?.approval_note).toBe('Bo Ek')
  })

  it('says who cancelled an order and how its latest BankID ended unsigned, from its history', async () => {
    enqueue({
      data: [
        draftOrder({ id: 'cancelled-here', status: 'cancelled', provider_status: 'CANC', provider_payment_id: 'pay-1', cancelled_by: 'user-1', signed_at: null }),
        draftOrder({ id: 'back-to-sign', status: 'approved', approved_at: '2026-12-20T13:45:00Z' }),
        draftOrder({ id: 'paid', status: 'executed', cancelled_by: null }),
      ],
    })
    enqueue({ data: [] }) // no approval notes
    enqueue({
      data: [
        { payment_order_id: 'cancelled-here', batch_id: 'b1', event_type: 'submitted', to_status: 'submitted', detail: {}, occurred_at: '2026-12-20T14:54:00Z' },
        { payment_order_id: 'back-to-sign', batch_id: 'b2', event_type: 'submitted', to_status: 'submitted', detail: {}, occurred_at: '2026-12-20T13:47:00Z' },
        { payment_order_id: 'cancelled-here', batch_id: null, event_type: 'cancel_requested', to_status: null, detail: {}, occurred_at: '2026-12-20T14:56:00Z' },
        { payment_order_id: 'cancelled-here', batch_id: null, event_type: 'cancelled', to_status: 'cancelled', detail: {}, occurred_at: '2026-12-20T14:56:30Z' },
      ],
    })
    enqueue({
      data: [{ payment_order_id: null, batch_id: 'b2', event_type: 'error', to_status: null, detail: { code: 'SCA_FAILED', stage: 'signing' }, occurred_at: '2026-12-20T13:50:00Z' }],
    })

    const { status, body } = await parseJsonResponse<{ data: Array<Record<string, unknown> & { id: string }> }>(
      await listOrders(createMockRequest('/api/payments/orders'), { params: Promise.resolve({}) }),
    )

    expect(status).toBe(200)
    // Who by kind, never the user's id; nobody had signed it, so what it was to pay is still to pay.
    expect(body.data.find((o) => o.id === 'cancelled-here')).toMatchObject({ cancelled_by: 'person', ended_at_bank: true })
    expect(body.data.filter((o) => o.ended_at_bank)).toHaveLength(1)
    expect(body.data.find((o) => o.id === 'back-to-sign')).toMatchObject({ last_signing_failure: { code: 'SCA_FAILED', at: '2026-12-20T13:50:00Z' } })
    expect(body.data.find((o) => o.id === 'paid')).not.toHaveProperty('cancelled_by')
    // An executed order's history is not read: its answer is on the row.
    expect(findCalls('payment_order_events', 'in')).toContainEqual(['payment_order_id', ['cancelled-here', 'back-to-sign']])
  })

  it('lists the orders when the history read fails, without who cancelled them', async () => {
    enqueue({ data: [draftOrder({ id: 'cancelled', status: 'cancelled' })] })
    enqueue({ data: null, error: { message: 'boom' } })

    const { status, body } = await parseJsonResponse<{ data: Array<Record<string, unknown>> }>(
      await listOrders(createMockRequest('/api/payments/orders'), { params: Promise.resolve({}) }),
    )

    expect(status).toBe(200)
    expect(body.data).toHaveLength(1)
    expect(body.data[0]).not.toHaveProperty('cancelled_by')
    expect(body.data[0]).not.toHaveProperty('last_signing_failure')
  })

  it('lists the orders when the approval note read fails, without the note', async () => {
    enqueue({ data: [draftOrder({ id: 'relayed', status: 'approved', approved_at: '2026-12-08T09:00:00Z' })] })
    enqueue({ data: null, error: { message: 'boom' } })

    const { status, body } = await parseJsonResponse<{ data: Array<Record<string, unknown>> }>(
      await listOrders(createMockRequest('/api/payments/orders'), { params: Promise.resolve({}) }),
    )

    expect(status).toBe(200)
    expect(body.data).toHaveLength(1)
    expect(body.data[0]).not.toHaveProperty('approval_note')
  })

  it('lists the orders when the skattekonto duplicate read fails, without the line', async () => {
    enqueue({ data: [draftOrder({ id: 'leftover', purpose: 'skattekonto', status: 'approved', amount: 30568, created_at: '2026-11-23T08:44:29Z' })] })
    enqueue({ data: null, error: { message: 'boom' } })

    const { status, body } = await parseJsonResponse<{ data: Array<Record<string, unknown>> }>(
      await listOrders(createMockRequest('/api/payments/orders'), { params: Promise.resolve({}) }),
    )

    expect(status).toBe(200)
    expect(body.data).toHaveLength(1)
    expect(body.data[0]).not.toHaveProperty('possible_duplicates')
  })

  it('says, on a salary payment that can still be signed, why the salary looks paid already', async () => {
    const RUN = '77777777-7777-4777-8777-777777777777'
    const salary = (id: string, status: string, amount: number) =>
      draftOrder({ id, status, amount, purpose: 'salary', salary_run_id: RUN, employee_id: `emp-${id}`, cash_account_id: ACCOUNT, requested_execution_date: '2026-10-23', created_at: '2026-10-20T08:00:00Z' })
    enqueue({ data: [salary('approved', 'approved', 28291), salary('draft', 'draft', 28000), salary('signed', 'accepted', 25000), draftOrder({ id: 'invoice', status: 'approved', amount: 28291 })] })
    // The run is marked paid, and one of the two amounts has left the account.
    enqueue({ data: [{ id: RUN, status: 'paid', payment_date: '2026-10-25', payment_file_generated_at: null, salary_entry_id: null }] })
    enqueue({ data: [{ id: 'tx-1', date: '2026-10-23', value_date: '2026-10-23', amount: -28291, currency: 'SEK', cash_account_id: ACCOUNT, journal_entry_id: null, is_ignored: false }] })
    // What tells whose the row is: what came back, its openness, and the payments of these amounts.
    for (let i = 0; i < 3; i++) enqueue({ data: [] })

    const { status, body } = await parseJsonResponse<{ data: Array<Record<string, unknown> & { id: string }> }>(
      await listOrders(createMockRequest('/api/payments/orders'), { params: Promise.resolve({}) }),
    )

    expect(status).toBe(200)
    expect(body.data.find((o) => o.id === 'approved')?.looks_paid).toEqual([{ code: 'bank_row', date: '2026-10-23' }, { code: 'run_paid' }])
    expect(body.data.find((o) => o.id === 'draft')?.looks_paid).toEqual([{ code: 'run_paid' }])
    // A payment the bank accepted is no signing to say it at, and a supplier's is no salary.
    for (const id of ['signed', 'invoice']) expect(body.data.find((o) => o.id === id)).not.toHaveProperty('looks_paid')
    expect(findCall('transactions', 'in')).toEqual(['amount', [-28291, -28000]])
    // What the check reads of a payment is in the list's own read: a column left out would leave every reason out.
    const columns = String(findCall('payment_orders', 'select')?.[0]).split(', ')
    expect(columns).toEqual(expect.arrayContaining(['id', 'amount', 'salary_run_id', 'employee_id', 'cash_account_id', 'requested_execution_date', 'created_at']))
  })

  it('says, on a supplier payment that can still be signed, which bank row the invoice looks paid by already', async () => {
    const supplier = (id: string, status: string, invoiceId: string) =>
      draftOrder({ id, status, amount: 575, currency: 'SEK', supplier_invoice_id: invoiceId, cash_account_id: ACCOUNT, requested_execution_date: '2026-12-24' })
    enqueue({ data: [supplier('approved', 'approved', INVOICE), supplier('signed', 'accepted', BATCH)] })
    enqueue({ data: [{ id: INVOICE, supplier_id: 'supplier-1', invoice_date: '2026-11-25', due_date: '2026-12-25', payment_reference: null }] })
    enqueue({ data: [{ id: 'tx-1', date: '2026-12-23', value_date: '2026-12-23', amount: -575, currency: 'SEK', cash_account_id: ACCOUNT, description: 'INTERNET BET 1', is_ignored: false }] })
    // What tells whose the row is: no other invoice, payment or own account explains it.
    for (let i = 0; i < 3; i++) enqueue({ data: [] })
    enqueue({ data: [{ id: 'tx-1', date: '2026-12-23', value_date: '2026-12-23', amount: -575, currency: 'SEK', cash_account_id: ACCOUNT, description: 'INTERNET BET 1', is_ignored: false }] })
    enqueue({ data: [] })
    enqueue({ data: [{ id: 'tx-1' }] })

    const { status, body } = await parseJsonResponse<{ data: Array<Record<string, unknown> & { id: string }> }>(
      await listOrders(createMockRequest('/api/payments/orders'), { params: Promise.resolve({}) }),
    )

    expect(status).toBe(200)
    expect(body.data.find((o) => o.id === 'approved')?.looks_paid).toEqual([{ code: 'unmatched_bank_row', transaction_id: 'tx-1', date: '2026-12-23', text: 'INTERNET BET 1' }])
    // A payment the bank accepted is no signing to say it at: its invoice is not asked about.
    expect(body.data.find((o) => o.id === 'signed')).not.toHaveProperty('looks_paid')
    expect(findCalls('supplier_invoices', 'in')[0]).toEqual(['id', [INVOICE]])
    const columns = String(findCall('payment_orders', 'select')?.[0]).split(', ')
    expect(columns).toEqual(expect.arrayContaining(['supplier_invoice_id', 'amount', 'currency']))
  })

  it('asks it of a payment to sign again and of one that waits for the second signature, not of one being signed', async () => {
    const [ABANDONED, SECOND, SIGNING] = ['55555555-5555-4555-8555-555555555555', '66666666-6666-4666-8666-666666666666', '77777777-7777-4777-8777-777777777777']
    const supplier = (id: string, status: string, batch_id: string) =>
      draftOrder({ id, status, batch_id, provider_payment_id: `pay-${id}`, amount: 575, currency: 'SEK', supplier_invoice_id: `inv-${id}` })
    enqueue({ data: [supplier('again', 'submitted', ABANDONED), supplier('second', 'awaiting_second_signer', SECOND), supplier('signing', 'awaiting_signature', SIGNING)] })
    enqueue({ data: [{ id: ABANDONED, status: 'created' }, { id: SIGNING, status: 'awaiting_signature' }] })
    enqueue({ data: [] }) // nothing let go out of the signing that waits for the second signature
    enqueue({ data: [{ payment_order_id: 'second', detail: { second_signature_via_api: true } }] })
    for (let i = 0; i < 3; i++) enqueue({ data: [] })

    expect((await listOrders(createMockRequest('/api/payments/orders'), { params: Promise.resolve({}) })).status).toBe(200)
    expect(findCall('supplier_invoices', 'in')).toEqual(['id', ['inv-again', 'inv-second']])
  })

  it('lists the orders when the read of what looks paid fails, without the reason', async () => {
    enqueue({ data: [draftOrder({ id: 'salary', purpose: 'salary', status: 'approved', amount: 28291, salary_run_id: BATCH, employee_id: 'emp-1' })] })
    enqueue({ data: null, error: { message: 'boom' } })

    const { status, body } = await parseJsonResponse<{ data: Array<Record<string, unknown>> }>(
      await listOrders(createMockRequest('/api/payments/orders'), { params: Promise.resolve({}) }),
    )

    expect(status).toBe(200)
    expect(body.data).toHaveLength(1)
    expect(body.data[0]).not.toHaveProperty('looks_paid')
  })

  describe('the salaries of a run that have not gone out', () => {
    const RUN = '77777777-7777-4777-8777-777777777777'
    const salary = (id: string, overrides: Record<string, unknown> = {}) =>
      draftOrder({ id, purpose: 'salary', salary_run_id: RUN, employee_id: `emp-${id}`, amount: 28291, status: 'accepted', batch_id: BATCH, ...overrides })
    const refusedAnd = (...others: Array<Record<string, unknown>>) => [salary('refused', { status: 'rejected' }), ...others]
    const listed = async (url: string) =>
      parseJsonResponse<{ data: Array<Record<string, unknown> & { id: string }> }>(await listOrders(createMockRequest(url), { params: Promise.resolve({}) }))

    it('says it on the payments of the run that Att göra asks for', async () => {
      failedPayments.salaryPaymentsNotPaidOut.mockResolvedValueOnce(new Set(['refused']))
      enqueue({ data: refusedAnd(salary('paid')) })

      const { status, body } = await listed(`/api/payments/orders?salary_run_id=${RUN}`)

      expect(status).toBe(200)
      expect(body.data.map((o) => [o.id, o.not_paid_out])).toEqual([['refused', true], ['paid', undefined]])
      expect(failedPayments.salaryPaymentsNotPaidOut).toHaveBeenCalledWith(mockSupabase, 'company-1', RUN, correctedSalariesToSettle)
    })

    it('asks when a payment waits unsigned in a stopped signing too, and never when every payment is on its way', async () => {
      enqueue({ data: [salary('stopped', { status: 'submitted', provider_payment_id: 'pay-1' })] })
      enqueue({ data: [{ id: BATCH, status: 'failed' }] })
      await listed(`/api/payments/orders?salary_run_id=${RUN}`)
      expect(failedPayments.salaryPaymentsNotPaidOut).toHaveBeenCalledTimes(1)

      enqueue({ data: [salary('paid')] })
      await listed(`/api/payments/orders?salary_run_id=${RUN}`)
      // Betalningar lists every payment of the company, and asks of no run.
      enqueue({ data: refusedAnd() })
      await listed('/api/payments/orders')
      expect(failedPayments.salaryPaymentsNotPaidOut).toHaveBeenCalledTimes(1)
    })

    it('lists the payments when that read fails, without the answer', async () => {
      failedPayments.salaryPaymentsNotPaidOut.mockRejectedValueOnce(new Error('boom'))
      enqueue({ data: refusedAnd() })
      const { status, body } = await listed(`/api/payments/orders?salary_run_id=${RUN}`)
      expect(status).toBe(200)
      expect(body.data).toHaveLength(1)
      expect(body.data[0]).not.toHaveProperty('not_paid_out')
    })
  })

  it('approve answers 404 for an order that is not the company', async () => {
    enqueue({ data: [] })

    const { status, body } = await parseJsonResponse<ErrorBody>(
      await approveOrders(post('/api/payments/orders/approve', { order_ids: [ORDER] }), { params: Promise.resolve({}) }),
    )

    expect(status).toBe(404)
    expect(body.error.code).toBe('PAYMENT_ORDER_NOT_FOUND')
  })

  it('approve stops on a changed payee until a person confirms it', async () => {
    enqueue({ data: [draftOrder({ payee_check: 'changed' })] })

    const { status, body } = await parseJsonResponse<ErrorBody>(
      await approveOrders(post('/api/payments/orders/approve', { order_ids: [ORDER] }), { params: Promise.resolve({}) }),
    )

    expect(status).toBe(409)
    expect(body.error.code).toBe('PAYMENT_ORDERS_PAYEE_CONFIRMATION_REQUIRED')
    expect(findCall('payment_orders', 'update')).toBeUndefined()
  })

  it('approves a draft (no provider needed: nothing reaches a bank)', async () => {
    enqueue({ data: [draftOrder()] })
    enqueue({ data: [{ id: ORDER }] })
    enqueue({ data: null })

    const { status, body } = await parseJsonResponse<{ data: { approved: string[] } }>(
      await approveOrders(post('/api/payments/orders/approve', { order_ids: [ORDER] }), { params: Promise.resolve({}) }),
    )

    expect(status).toBe(200)
    expect(body.data.approved).toEqual([ORDER])
    expect(findCall('payment_orders', 'update')?.[0]).toMatchObject({ status: 'approved', approved_by: 'user-1' })
  })

  it('unapproves an approved order back to draft', async () => {
    enqueue({ data: [{ id: ORDER }] })
    enqueue({ data: null })

    const { status, body } = await parseJsonResponse<{ data: { unapproved: string[] } }>(
      await unapproveOrders(post('/api/payments/orders/unapprove', { order_ids: [ORDER] }), { params: Promise.resolve({}) }),
    )

    expect(status).toBe(200)
    expect(body.data.unapproved).toEqual([ORDER])
    expect(findCall('payment_orders', 'update')?.[0]).toEqual({ status: 'draft', approved_by: null, approved_at: null })
  })

  it('cancel answers 404 for an unknown order', async () => {
    enqueue({ data: [] })

    const { status, body } = await parseJsonResponse<ErrorBody>(await cancelOrder(post(`/api/payments/orders/${ORDER}/cancel`, {}), params(ORDER)))

    expect(status).toBe(404)
    expect(body.error.code).toBe('PAYMENT_ORDER_NOT_FOUND')
  })

  it('cancels a draft here, without asking a bank', async () => {
    enqueue({ data: [draftOrder()] })
    enqueue({ data: [{ id: ORDER }] })
    enqueue({ data: null })

    const { status, body } = await parseJsonResponse<{ data: { cancelled: boolean; status: string } }>(
      await cancelOrder(post(`/api/payments/orders/${ORDER}/cancel`, {}), params(ORDER)),
    )

    expect(status).toBe(200)
    expect(body.data).toEqual({ cancelled: true, status: 'cancelled' })
    const patch = findCall('payment_orders', 'update')?.[0] as Record<string, unknown>
    expect(patch).toMatchObject({ status: 'cancelled', cancelled_by: 'user-1' })
    // Nothing came from a bank, so no provider status is written.
    expect(patch.provider_status).toBeUndefined()
    expect(patch.provider_status_at).toBeUndefined()
  })
})

describe('cancelling an order the bank may hold', () => {
  const unknown = () => draftOrder({ status: 'submitted', provider_payment_id: null, outcome_unknown_at: '2026-10-01T08:30:00Z' })
  const atBank = (overrides: Record<string, unknown> = {}) =>
    draftOrder({ status: 'accepted', provider_payment_id: 'pay-1', provider_payment_product: 'swedish-giro', debtor_snapshot: { bic: 'ESSESESS' }, ...overrides })

  it('leaves a payment whose outcome is unknown to a person who checked the online bank', async () => {
    enqueue({ data: [unknown()] })

    const { status, body } = await parseJsonResponse<ErrorBody>(await cancelOrder(post(`/api/payments/orders/${ORDER}/cancel`, {}), params(ORDER)))

    expect(status).toBe(409)
    expect(body.error.code).toBe('PAYMENT_CANCEL_CONFIRMATION_REQUIRED')
    expect(findCall('payment_orders', 'update')).toBeUndefined()
  })

  it('never cancels an order whose create may still answer, whatever the body claims', async () => {
    enqueue({ data: [draftOrder({ status: 'submitted', provider_payment_id: null, outcome_unknown_at: null })] })

    const { status, body } = await parseJsonResponse<ErrorBody>(
      await cancelOrder(post(`/api/payments/orders/${ORDER}/cancel`, { confirm_not_at_bank: true }), params(ORDER)),
    )

    expect(status).toBe(409)
    expect(body.error.code).toBe('PAYMENT_ORDER_CREATE_IN_PROGRESS')
    expect(findCall('payment_orders', 'update')).toBeUndefined()
  })

  it('answers a provider code, not a 500, when the bank refuses or cannot be reached for the cancel', async () => {
    const cancelPayment = vi.fn().mockRejectedValue(new PaymentProviderError('down', 'SERVICE_UNAVAILABLE', true, 503))
    registerPaymentInitiationProvider({ id: 'open_payments', isAvailableFor: () => true, cancelPayment } as unknown as PaymentInitiationProvider)
    enqueue({ data: [atBank()] })
    enqueue({ data: { org_number: '5566778899' } })
    enqueue({ data: null })

    const { status, body } = await parseJsonResponse<ErrorBody>(await cancelOrder(post(`/api/payments/orders/${ORDER}/cancel`, {}), params(ORDER)))

    expect(status).toBe(503)
    expect(body.error.code).toBe('PAYMENT_PROVIDER_UNAVAILABLE')
    expect(cancelPayment).toHaveBeenCalledWith(expect.anything(), 'pay-1', 'swedish-giro')
  })

  it.each([
    ['needs_authorisation', 409, 'PAYMENT_CANCEL_NEEDS_SIGNING'],
    ['too_late', 409, 'PAYMENT_CANCEL_TOO_LATE'],
    ['not_cancelled', 502, 'PAYMENT_CANCEL_NOT_CONFIRMED'],
  ])('cancels nothing when the bank answers %s, and says so', async (outcome, httpStatus, code) => {
    const cancelPayment = vi.fn().mockResolvedValue({ outcome, providerStatus: 'ACSP' })
    registerPaymentInitiationProvider({ id: 'open_payments', isAvailableFor: () => true, cancelPayment } as unknown as PaymentInitiationProvider)
    enqueue({ data: [atBank()] })
    enqueue({ data: { org_number: '5566778899' } })
    enqueue({ data: null })

    const { status, body } = await parseJsonResponse<ErrorBody>(await cancelOrder(post(`/api/payments/orders/${ORDER}/cancel`, {}), params(ORDER)))

    expect(status).toBe(httpStatus)
    expect(body.error.code).toBe(code)
    expect(findCall('payment_orders', 'update')).toBeUndefined()
  })

  it('says an unsigned payment the bank would not cancel is unsigned, not too late (crm#1282)', async () => {
    const cancelPayment = vi.fn().mockResolvedValue({ outcome: 'too_late', providerStatus: 'RCVD', unsigned: true })
    registerPaymentInitiationProvider({ id: 'open_payments', isAvailableFor: () => true, cancelPayment } as unknown as PaymentInitiationProvider)
    enqueue({ data: [atBank({ status: 'submitted' })] })
    enqueue({ data: { org_number: '5566778899' } })
    enqueue({ data: null })

    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(
      await cancelOrder(post(`/api/payments/orders/${ORDER}/cancel`, {}), params(ORDER)),
    )

    expect(status).toBe(409)
    expect(body.error.code).toBe('PAYMENT_CANCEL_UNSIGNED_REFUSED')
    expect(body.error.message).toContain('inte signerad')
    expect(findCall('payment_orders', 'update')).toBeUndefined()
  })

  it('releases an unsigned payment the bank will not cancel only on release_unsigned (crm#1282)', async () => {
    const cancelPayment = vi.fn().mockResolvedValue({ outcome: 'too_late', providerStatus: 'RCVD', unsigned: true })
    registerPaymentInitiationProvider({ id: 'open_payments', isAvailableFor: () => true, cancelPayment } as unknown as PaymentInitiationProvider)
    enqueue({ data: [atBank({ status: 'submitted', submitted_at: '2026-10-19T07:15:48Z' })] })
    enqueue({ data: { org_number: '5566778899' } })
    enqueue({ data: null }) // bankid_identities
    enqueue({ data: null }) // company_payment_signers
    enqueue({ data: null }) // cancel_requested
    enqueue({ data: null }) // the refusal's error event
    enqueue({ data: [{ id: ORDER }] })

    const { status, body } = await parseJsonResponse<{ data: { cancelled: boolean; status: string; released_unsigned: boolean } }>(
      await cancelOrder(post(`/api/payments/orders/${ORDER}/cancel`, { release_unsigned: true }), params(ORDER)),
    )

    expect(status).toBe(200)
    expect(body.data).toEqual({ cancelled: true, status: 'cancelled', released_unsigned: true })
    expect(findCall('payment_orders', 'update')?.[0]).toMatchObject({ status: 'cancelled', cancelled_by: 'user-1', provider_status: 'RCVD' })
  })

  it('releases one that may have been signed with another payment only on the person\'s word that they looked in the online bank', async () => {
    const cancelPayment = vi.fn().mockResolvedValue({ outcome: 'too_late', providerStatus: 'RCVD', unsigned: true })
    registerPaymentInitiationProvider({ id: 'open_payments', isAvailableFor: () => true, cancelPayment } as unknown as PaymentInitiationProvider)
    const release = async (body: Record<string, unknown>) => {
      enqueue({ data: [atBank({ status: 'submitted', batch_id: BATCH, submitted_at: '2026-10-19T07:15:48Z', requested_execution_date: '2026-10-20', created_at: '2026-10-19T07:15:00Z' })] })
      enqueue({ data: { org_number: '5566778899' } })
      enqueue({ data: null }) // the number the signing was made with
      enqueue({ data: null }) // bankid_identities
      enqueue({ data: null }) // company_payment_signers
      enqueue({ data: null }) // cancel_requested
      enqueue({ data: null }) // the refusal's error event
      enqueue({ data: { status: 'failed', created_at: '2026-10-19T07:15:00Z', signing_started_at: '2026-10-19T07:16:00Z', signed_at: null } })
      enqueue({ data: [] }) // it was in no other signing before
      enqueue({ data: [{ id: 'signed-with-it', batch_id: BATCH, status: 'accepted', signed_at: '2026-10-19T07:17:00Z', executed_at: null }] })
      enqueue({ data: [{ id: ORDER }] })
      return parseJsonResponse<{ data?: { released_unsigned: boolean }; error?: { code: string } }>(await cancelOrder(post(`/api/payments/orders/${ORDER}/cancel`, body), params(ORDER)))
    }

    expect(await release({ release_unsigned: true })).toMatchObject({ status: 409, body: { error: { code: 'PAYMENT_CANCEL_UNSIGNED_REFUSED' } } })
    expect(findCall('payment_orders', 'update')).toBeUndefined()
    reset()
    expect(await release({ release_unsigned: true, checked_online_bank: true })).toMatchObject({ status: 200, body: { data: { released_unsigned: true } } })
  })

  it.each(['release_unsigned', 'checked_online_bank'])('answers 400 for a %s that is not a boolean', async (field) => {
    const response = await cancelOrder(post(`/api/payments/orders/${ORDER}/cancel`, { [field]: 'yes' }), params(ORDER))

    expect(response.status).toBe(400)
    expect(findCall('payment_orders', 'update')).toBeUndefined()
  })

  // crm#1757: the bank refused the cancel with an error, not an answer.
  describe('a bank that refuses the cancel with an error', () => {
    const refusing = (state: { providerStatus: string; status: string }) => {
      const cancelPayment = vi.fn().mockRejectedValue(new PaymentProviderError('refused', 'PAYMENT_REFUSED', false, 400))
      const getPaymentState = vi.fn().mockResolvedValue({ ...state, messages: [] })
      registerPaymentInitiationProvider({ id: 'open_payments', isAvailableFor: () => true, cancelPayment, getPaymentState } as unknown as PaymentInitiationProvider)
      return { cancelPayment, getPaymentState }
    }
    const unsigned = () => atBank({ status: 'submitted', submitted_at: '2026-10-19T07:15:48Z' })

    it('says an unsigned payment is unsigned and may be released, not that the bank did not accept it', async () => {
      const { getPaymentState } = refusing({ providerStatus: 'RCVD', status: 'submitted' })
      enqueue({ data: [unsigned()] })
      enqueue({ data: { org_number: '5566778899' } })

      const { status, body } = await parseJsonResponse<{ error: { code: string; message: string; details: Record<string, unknown> } }>(
        await cancelOrder(post(`/api/payments/orders/${ORDER}/cancel`, {}), params(ORDER)),
      )

      expect(status).toBe(409)
      expect(body.error.code).toBe('PAYMENT_CANCEL_UNSIGNED_REFUSED')
      expect(body.error.details).toMatchObject({ releasable: true, provider_status: 'RCVD' })
      expect(body.error.message).toContain('inte signerad')
      expect(body.error.message).not.toContain('tog inte emot betalningen')
      expect(getPaymentState).toHaveBeenCalledWith(expect.anything(), 'pay-1', 'swedish-giro')
      expect(findCall('payment_orders', 'update')).toBeUndefined()
    })

    it('releases it on release_unsigned', async () => {
      refusing({ providerStatus: 'RCVD', status: 'submitted' })
      enqueue({ data: [unsigned()] })
      enqueue({ data: { org_number: '5566778899' } })
      enqueue({ data: null }) // bankid_identities
      enqueue({ data: null }) // company_payment_signers
      enqueue({ data: null }) // cancel_requested
      enqueue({ data: null }) // the refusal's error event
      enqueue({ data: [{ id: ORDER }] })

      const { status, body } = await parseJsonResponse<{ data: { cancelled: boolean; status: string; released_unsigned: boolean } }>(
        await cancelOrder(post(`/api/payments/orders/${ORDER}/cancel`, { release_unsigned: true }), params(ORDER)),
      )

      expect(status).toBe(200)
      expect(body.data).toEqual({ cancelled: true, status: 'cancelled', released_unsigned: true })
      expect(findCall('payment_orders', 'update')?.[0]).toMatchObject({ status: 'cancelled', cancelled_by: 'user-1', provider_status: 'RCVD' })
    })

    it('leaves a signed payment as it is and points to the online bank, whatever the body asks', async () => {
      refusing({ providerStatus: 'ACSP', status: 'accepted' })
      enqueue({ data: [atBank()] })
      enqueue({ data: { org_number: '5566778899' } })

      const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(
        await cancelOrder(post(`/api/payments/orders/${ORDER}/cancel`, { release_unsigned: true }), params(ORDER)),
      )

      expect(status).toBe(502)
      expect(body.error.code).toBe('PAYMENT_CANCEL_NOT_CONFIRMED')
      expect(body.error.message).toContain('internetbanken')
      expect(findCall('payment_orders', 'update')).toBeUndefined()
    })
  })

  it('answers 409, not a 502, and keeps the order when the bank does not find the payment', async () => {
    const gone = new PaymentProviderError('gone', 'PAYMENT_NOT_FOUND', false, 404)
    registerPaymentInitiationProvider({
      id: 'open_payments',
      isAvailableFor: () => true,
      cancelPayment: vi.fn().mockRejectedValue(gone),
      getPaymentState: vi.fn().mockRejectedValue(gone),
    } as unknown as PaymentInitiationProvider)
    enqueue({ data: [atBank()] })
    enqueue({ data: { org_number: '5566778899' } })

    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string; message_en: string } }>(
      await cancelOrder(post(`/api/payments/orders/${ORDER}/cancel`, {}), params(ORDER)),
    )

    expect(status).toBe(409)
    expect(body.error.code).toBe('PAYMENT_CANCEL_NOT_FOUND_AT_BANK')
    expect(body.error.message).toContain('går den troligen ut ändå. Gör ingen ny betalning på samma belopp innan du har kollat i internetbanken')
    expect(body.error.message_en).toContain('Do not make a new payment')
    // Remembered as one the bank does not find; its status is untouched.
    expect(findCalls('payment_orders', 'update')).toEqual([[{ provider_not_found_at: expect.any(String) }]])
  })

  it('cancels it once the bank confirms', async () => {
    const cancelPayment = vi.fn().mockResolvedValue({ outcome: 'cancelled', providerStatus: 'CANC' })
    registerPaymentInitiationProvider({ id: 'open_payments', isAvailableFor: () => true, cancelPayment } as unknown as PaymentInitiationProvider)
    enqueue({ data: [atBank()] })
    enqueue({ data: { org_number: '5566778899' } })
    enqueue({ data: null }) // bankid_identities
    enqueue({ data: null }) // company_payment_signers
    enqueue({ data: null }) // cancel_requested
    enqueue({ data: [{ id: ORDER }] })

    const { status, body } = await parseJsonResponse<{ data: { cancelled: boolean; status: string } }>(
      await cancelOrder(post(`/api/payments/orders/${ORDER}/cancel`, {}), params(ORDER)),
    )

    expect(status).toBe(200)
    expect(body.data).toEqual({ cancelled: true, status: 'cancelled' })
    expect(findCall('payment_orders', 'update')?.[0]).toMatchObject({ status: 'cancelled', cancelled_by: 'user-1', provider_status: 'CANC' })
  })
})

describe('a person resolving what the bank cannot', () => {
  const resolve = (body: unknown) => resolveOrder(post(`/api/payments/orders/${ORDER}/resolve`, body), params(ORDER))
  const stranded = () =>
    draftOrder({
      status: 'accepted',
      provider_payment_id: 'pay-1',
      provider_payment_product: 'swedish-giro',
      debtor_snapshot: { bic: 'ESSESESS' },
      requested_execution_date: '2026-10-01',
      created_at: '2026-09-28T08:00:00Z',
    })

  it('answers 404 for an unknown order', async () => {
    enqueue({ data: [] })
    const { status, body } = await parseJsonResponse<ErrorBody>(await resolve({ resolution: 'not_at_bank' }))
    expect(status).toBe(404)
    expect(body.error.code).toBe('PAYMENT_ORDER_NOT_FOUND')
  })

  it('never resolves an order whose create may still answer', async () => {
    enqueue({ data: [draftOrder({ status: 'submitted', provider_payment_id: null, outcome_unknown_at: null })] })

    const { status, body } = await parseJsonResponse<ErrorBody>(await resolve({ resolution: 'not_at_bank' }))

    expect(status).toBe(409)
    expect(body.error.code).toBe('PAYMENT_ORDER_CREATE_IN_PROGRESS')
    expect(mockSupabase.rpc).not.toHaveBeenCalled()
  })

  it('cancels an order whose outcome is unknown on the word of the person signed in', async () => {
    enqueue({ data: [draftOrder({ status: 'submitted', provider_payment_id: null, outcome_unknown_at: '2026-10-01T08:30:00Z' })] })
    enqueue({ data: { ok: true, status: 'cancelled' } })

    const { status, body } = await parseJsonResponse<{ data: { status: string } }>(await resolve({ resolution: 'not_at_bank' }))

    expect(status).toBe(200)
    expect(body.data).toEqual({ status: 'cancelled' })
    expect(mockSupabase.rpc).toHaveBeenCalledWith('resolve_payment_order', {
      p_company_id: 'company-1',
      p_order_id: ORDER,
      p_resolution: 'not_at_bank',
      p_user_id: 'user-1',
      p_bank_answer: null,
      p_supplier_invoice_payment_id: null,
    })
  })

  it('asks the bank first about a payment it was given: one it knows is cancelled there, never on a word', async () => {
    const getPaymentState = vi.fn().mockResolvedValue({ providerStatus: 'ACSP', status: 'accepted', messages: [] })
    registerPaymentInitiationProvider({ id: 'open_payments', isAvailableFor: () => true, getPaymentState } as unknown as PaymentInitiationProvider)
    enqueue({ data: [stranded()] })
    enqueue({ data: { org_number: '5566778899' } })
    enqueue({ data: null })

    const { status, body } = await parseJsonResponse<ErrorBody>(await resolve({ resolution: 'not_at_bank' }))

    expect(status).toBe(409)
    expect(body.error.code).toBe('PAYMENT_ORDER_AT_BANK')
    expect(mockSupabase.rpc).not.toHaveBeenCalled()
  })

  it('answers 409 with what to check first when the bank only does not find the payment', async () => {
    const getPaymentState = vi.fn().mockRejectedValue(new PaymentProviderError('gone', 'PAYMENT_NOT_FOUND', false, 404))
    registerPaymentInitiationProvider({ id: 'open_payments', isAvailableFor: () => true, getPaymentState } as unknown as PaymentInitiationProvider)
    enqueue({ data: [stranded()] })
    enqueue({ data: { org_number: '5566778899' } })

    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string; message_en: string } }>(await resolve({ resolution: 'not_at_bank' }))

    expect(status).toBe(409)
    expect(body.error.code).toBe('PAYMENT_RELEASE_NEEDS_BANK_CHECK')
    expect(body.error.message).toContain('kommande, genomförda eller osignerade')
    expect(body.error.message_en).toContain('upcoming, completed or unsigned')
    expect(mockSupabase.rpc).not.toHaveBeenCalled()
  })

  it('passes on what the bank answered once the person has checked the online bank: not found, or no provider to ask', async () => {
    const getPaymentState = vi.fn().mockRejectedValue(new PaymentProviderError('gone', 'PAYMENT_NOT_FOUND', false, 404))
    registerPaymentInitiationProvider({ id: 'open_payments', isAvailableFor: () => true, getPaymentState } as unknown as PaymentInitiationProvider)
    enqueue({ data: [stranded()] })
    enqueue({ data: { org_number: '5566778899' } })
    enqueue({ data: null }) // bankid_identities
    enqueue({ data: null }) // company_payment_signers
    enqueue({ data: [{ id: ORDER }] }) // marked as one the bank does not find
    enqueue({ data: null }) // not_found_at_bank in its history
    enqueue({ data: { ok: true, status: 'cancelled' } })
    expect((await resolve({ resolution: 'not_at_bank', checked_online_bank: true })).status).toBe(200)
    expect(mockSupabase.rpc).toHaveBeenLastCalledWith('resolve_payment_order', expect.objectContaining({ p_bank_answer: 'not_found' }))

    resetPaymentInitiationProviders()
    enqueue({ data: [stranded()] })
    enqueue({ data: { ok: true, status: 'cancelled' } })
    expect((await resolve({ resolution: 'not_at_bank', checked_online_bank: true })).status).toBe(200)
    expect(mockSupabase.rpc).toHaveBeenLastCalledWith('resolve_payment_order', expect.objectContaining({ p_bank_answer: 'no_provider' }))
  })

  it('records that the person found it in the online bank, in their name, and asks the bank nothing', async () => {
    const getPaymentState = vi.fn()
    registerPaymentInitiationProvider({ id: 'open_payments', isAvailableFor: () => true, getPaymentState } as unknown as PaymentInitiationProvider)
    enqueue({ data: [stranded()] })
    enqueue({ data: { ok: true, status: 'accepted' } })

    const { status, body } = await parseJsonResponse<{ data: { status: string } }>(await resolve({ resolution: 'at_bank' }))

    expect(status).toBe(200)
    expect(body.data).toEqual({ status: 'accepted' })
    expect(mockSupabase.rpc).toHaveBeenCalledWith('resolve_payment_order', expect.objectContaining({ p_order_id: ORDER, p_resolution: 'at_bank', p_user_id: 'user-1', p_bank_answer: null }))
    expect(getPaymentState).not.toHaveBeenCalled()
  })

  it('settles an order the person confirms paid against the payment row they name', async () => {
    const PAYMENT = '55555555-5555-4555-8555-555555555555'
    enqueue({ data: [draftOrder({ status: 'submitted', provider_payment_id: null, outcome_unknown_at: '2026-10-01T08:30:00Z' })] })
    enqueue({ data: { ok: false, code: 'payment_mismatch' } })
    const mismatch = await parseJsonResponse<ErrorBody>(await resolve({ resolution: 'paid', supplier_invoice_payment_id: PAYMENT }))
    expect(mismatch.status).toBe(409)
    expect(mismatch.body.error.code).toBe('PAYMENT_ORDER_PAYMENT_MISMATCH')

    enqueue({ data: [draftOrder({ status: 'submitted', provider_payment_id: null, outcome_unknown_at: '2026-10-01T08:30:00Z' })] })
    enqueue({ data: { ok: true, status: 'executed' } })
    const paid = await parseJsonResponse<{ data: { status: string } }>(await resolve({ resolution: 'paid', supplier_invoice_payment_id: PAYMENT }))
    expect(paid.status).toBe(200)
    expect(paid.body.data).toEqual({ status: 'executed' })
    expect(mockSupabase.rpc).toHaveBeenLastCalledWith('resolve_payment_order', expect.objectContaining({ p_resolution: 'paid', p_supplier_invoice_payment_id: PAYMENT }))
  })
})

describe('GET /api/payments/usage', () => {
  it('answers the month\'s payments and accounts against the plan', async () => {
    enqueue({ data: [{ cash_account_id: ACCOUNT }, { cash_account_id: ACCOUNT }, { cash_account_id: 'acct-2' }] })
    const { status, body } = await parseJsonResponse<{ data: { period: string; payments_sent: number; accounts_used: number; extra_payments: number } }>(
      await usage(createMockRequest('/api/payments/usage?period=2026-10'), { params: Promise.resolve({}) }),
    )
    expect(status).toBe(200)
    expect(body.data).toMatchObject({ period: '2026-10', payments_sent: 3, accounts_used: 2, extra_payments: 0 })
    expect(findCall('payment_orders', 'gte')).toEqual(['submitted_at', '2026-09-30T22:00:00.000Z'])
  })
})

describe('payments routes with a provider registered', () => {
  it('availability lists the company accounts and whether each can pay', async () => {
    registerPaymentInitiationProvider({ id: 'open_payments', isAvailableFor: () => true } as unknown as PaymentInitiationProvider)
    enqueue({ data: { is_sandbox: false } })
    enqueue({
      data: [
        { id: ACCOUNT, name: 'Företagskonto', ledger_account: '1930', iban: 'SE3550000000054910000003', currency: 'SEK', enabled: true, bank_connection: { bank_name: 'Swedbank' } },
        { id: 'acct-usd', name: 'Valutakonto', ledger_account: '1931', iban: null, currency: 'USD', enabled: true, bank_connection: null },
      ],
    })
    enqueue({ data: null })

    const { status, body } = await parseJsonResponse<{ data: { available: boolean; provider: string; accounts: Array<{ id: string; payable: boolean }> } }>(
      await availability(createMockRequest('/api/payments/availability'), { params: Promise.resolve({}) }),
    )

    expect(status).toBe(200)
    expect(body.data.available).toBe(true)
    expect(body.data.provider).toBe('open_payments')
    expect(body.data.accounts.find((a) => a.id === ACCOUNT)?.payable).toBe(true)
    expect(body.data.accounts.find((a) => a.id === 'acct-usd')?.payable).toBe(false)
  })

  describe('availability with the verification and the readiness', () => {
    const businessAccount = { id: ACCOUNT, name: 'Företagskonto', ledger_account: '1930', iban: 'SE3550000000054910000003', currency: 'SEK', enabled: true, bank_connection: { bank_name: 'Swedbank', psu_type: 'business' } }
    type ReadinessBody = { data: { available: boolean; readiness: string; verification: { state: string; status: string } | null; accounts: Array<{ id: string; account_context: string }> } }
    const readAvailability = async () => parseJsonResponse<ReadinessBody>(await availability(createMockRequest('/api/payments/availability'), { params: Promise.resolve({}) }))
    function provider(getCompanyVerification: ReturnType<typeof vi.fn>) {
      registerPaymentInitiationProvider({ id: 'open_payments', isAvailableFor: () => true, getCompanyVerification } as unknown as PaymentInitiationProvider)
    }
    /** Sandbox flag, the accounts, no signer on file (BankID login, remembered number), the org number, then the stored verification record. */
    function companyWith(accounts: unknown[], storedRecord: unknown) {
      enqueue({ data: { is_sandbox: false } })
      enqueue({ data: accounts })
      enqueue({ data: null })
      enqueue({ data: null })
      enqueue({ data: { org_number: '5566778899' } })
      enqueue({ data: storedRecord })
    }

    it('answers ready from a fresh stored valid record without asking the provider', async () => {
      const getCompanyVerification = vi.fn()
      provider(getCompanyVerification)
      companyWith([businessAccount], {
        company_id: 'company-1', status: 'valid', valid_until: '2099-01-01', checked_at: new Date().toISOString(),
        link_created_at: null, link_expires_at: null, handed_off_at: null, started_by: null, updated_at: new Date().toISOString(),
      })

      const { status, body } = await readAvailability()
      expect(status).toBe(200)
      expect(body.data).toMatchObject({ available: true, readiness: 'ready', verification: { state: 'valid', status: 'valid' } })
      expect(body.data.accounts[0].account_context).toBe('corporate')
      expect(getCompanyVerification).not.toHaveBeenCalled()
    })

    it('answers verification_needed when nothing is on file and the provider says not verified, and stores the answer', async () => {
      const getCompanyVerification = vi.fn().mockResolvedValue({ status: 'invalid', validUntil: null })
      provider(getCompanyVerification)
      companyWith([businessAccount], null)
      enqueue({ data: null })

      const { status, body } = await readAvailability()
      expect(status).toBe(200)
      expect(body.data).toMatchObject({ available: true, readiness: 'verification_needed', verification: { state: 'not_started', status: 'invalid' } })
      expect(findCall('company_payment_verifications', 'upsert')?.[0]).toMatchObject({ company_id: 'company-1', status: 'invalid' })
    })

    it("answers ready for a company whose only account is the owner's private one: its payments are tried without the verification", async () => {
      provider(vi.fn().mockResolvedValue({ status: 'invalid', validUntil: null }))
      companyWith([{ ...businessAccount, bank_connection: { bank_name: 'Swedbank', psu_type: 'personal' } }], null)
      enqueue({ data: null })

      const { body } = await readAvailability()
      expect(body.data.accounts[0].account_context).toBe('private')
      expect(body.data).toMatchObject({ readiness: 'ready', verification: { state: 'not_started' } })
    })

    it('still answers the availability when the provider cannot be asked and nothing is on file', async () => {
      provider(vi.fn().mockRejectedValue(new PaymentProviderError('down', 'PROVIDER_DOWN', true)))
      companyWith([businessAccount], null)

      const { status, body } = await readAvailability()
      expect(status).toBe(200)
      expect(body.data).toMatchObject({ available: true, readiness: 'verification_unknown', verification: null })
    })
  })

  it('availability answers reason subscription for a company without the paid plan, and prepare refuses', async () => {
    registerPaymentInitiationProvider({ id: 'open_payments', isAvailableFor: () => true } as unknown as PaymentInitiationProvider)
    vi.mocked(hasCapability).mockResolvedValueOnce(false)
    enqueue({ data: { is_sandbox: false } })

    const { status, body } = await parseJsonResponse<{ data: { available: boolean; reason: string | null; accounts: unknown[] } }>(
      await availability(createMockRequest('/api/payments/availability'), { params: Promise.resolve({}) }),
    )
    expect(status).toBe(200)
    expect(body.data).toEqual({ available: false, reason: 'subscription', provider: null, accounts: [], signer_known: false, signer_remembered: false, cross_border: false, verification: null, readiness: 'unavailable', payment_providers: [] })

    vi.mocked(hasCapability).mockResolvedValueOnce(false)
    const prepared = await parseJsonResponse<{ error: { code: string; details?: { reason?: string } } }>(
      await prepareOrders(post('/api/payments/orders', { supplier_invoice_ids: [INVOICE], cash_account_id: ACCOUNT }), { params: Promise.resolve({}) }),
    )
    expect(prepared.body.error.code).toBe('PAYMENTS_UNAVAILABLE')
    expect(prepared.body.error.details?.reason).toBe('subscription')
  })

  it('verification answers what the provider says about the company, stored and with its state', async () => {
    const getCompanyVerification = vi.fn().mockResolvedValue({ status: 'valid', validUntil: '2027-10-03' })
    registerPaymentInitiationProvider({ id: 'open_payments', isAvailableFor: () => true, getCompanyVerification } as unknown as PaymentInitiationProvider)
    enqueue({ data: { org_number: '5566778899' } })
    // Nothing on file, so the provider is asked; its answer is the reply, and it is stored.
    enqueue({ data: null })
    enqueue({ data: null })

    const { status, body } = await parseJsonResponse<{ data: { status: string; valid_until: string | null } }>(
      await verificationStatus(createMockRequest('/api/payments/verification'), { params: Promise.resolve({}) }),
    )

    expect(status).toBe(200)
    expect(body.data).toEqual({ status: 'valid', valid_until: '2027-10-03', state: 'valid', link_expires_at: null, checked_at: expect.any(String) })
    expect(getCompanyVerification).toHaveBeenCalledWith(expect.objectContaining({ companyId: 'company-1', companyOrgNumber: '5566778899' }))
    expect(findCall('company_payment_verifications', 'upsert')?.[0]).toMatchObject({ company_id: 'company-1', status: 'valid', valid_until: '2027-10-03' })
  })

  describe('POST /api/payments/signing/:id/poll', () => {
    const pollOnce = async () => parseJsonResponse<{ data?: { status: string }; error?: { code: string } }>(await pollSigning(post(`/api/payments/signing/${BATCH}/poll`, {}), params(BATCH)))
    beforeEach(() => {
      registerPaymentInitiationProvider({ id: 'open_payments', isAvailableFor: () => true, pollSigning: vi.fn() } as unknown as PaymentInitiationProvider)
    })

    it('answers 404 for a signing the company does not have', async () => {
      enqueue({ data: null })
      const { status, body } = await pollOnce()
      expect(status).toBe(404)
      expect(body.error?.code).toBe('PAYMENT_ORDER_NOT_FOUND')
    })

    it('answers a failed read of the signing as a server error, never as not found', async () => {
      enqueue({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })
      const { status } = await pollOnce()
      expect(status).toBeGreaterThanOrEqual(500)
    })

    it('answers where a finished signing stands', async () => {
      enqueue({ data: { id: BATCH, company_id: 'company-1', status: 'signed', provider_authorisation_id: 'auth-1', signer_user_id: 'user-1', order_count: 0 } })
      enqueue({ data: [] })
      const { status, body } = await pollOnce()
      expect(status).toBe(200)
      expect(body.data?.status).toBe('signed')
    })
  })

  it('names the paid suppliers open credits beside the dry run, for the invoices it would pay only', async () => {
    const credit = { supplier_invoice_id: 'credit-1', supplier_id: 'sup-1', supplier_name: 'Example AB', number: 'K-7', arrival_number: 12, currency: 'SEK', remaining_amount: 375 }
    vi.mocked(preparePaymentOrders).mockResolvedValueOnce({
      ok: true,
      dryRun: true,
      preview: { lines: [{ supplier_invoice_id: INVOICE, amount: 1250 }], total_amount: 1250 },
    } as unknown as Awaited<ReturnType<typeof preparePaymentOrders>>)
    openCredits.openSupplierCreditsOrNone.mockResolvedValueOnce([credit])

    const { status, body } = await parseJsonResponse<{ data: { total_amount: number; open_credits: unknown[] } }>(
      await prepareOrders(post('/api/payments/orders', { supplier_invoice_ids: [INVOICE], cash_account_id: ACCOUNT, dry_run: true }), { params: Promise.resolve({}) }),
    )

    expect(status).toBe(200)
    expect(body.data.total_amount).toBe(1250)
    expect(body.data.open_credits).toEqual([credit])
    expect(openCredits.openSupplierCreditsOrNone).toHaveBeenCalledWith(expect.anything(), 'company-1', [INVOICE], expect.anything())
  })

  it('makes no payment (409) while the bank does not find one of the same amount to the payee, and says who can answer', async () => {
    vi.mocked(preparePaymentOrders).mockRejectedValueOnce({ code: '23514', message: 'the bank does not find a payment of the same amount to the same payee', details: null, hint: 'same_payment_not_found_at_bank' })

    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string; message_en: string } }>(
      await prepareOrders(post('/api/payments/orders', { supplier_invoice_ids: [INVOICE], cash_account_id: ACCOUNT }), { params: Promise.resolve({}) }),
    )

    expect(status).toBe(409)
    expect(body.error).toMatchObject({
      code: 'SAME_PAYMENT_NOT_FOUND_AT_BANK',
      message: expect.stringContaining('internetbanken'),
      message_en: expect.stringContaining('online bank'),
    })
  })

  it('refuses to prepare bank payments in a sandbox company', async () => {
    registerPaymentInitiationProvider({ id: 'open_payments', isAvailableFor: () => true } as unknown as PaymentInitiationProvider)
    enqueue({ data: { is_sandbox: true } })

    const { status, body } = await parseJsonResponse<ErrorBody>(
      await prepareOrders(post('/api/payments/orders', { supplier_invoice_ids: [INVOICE], cash_account_id: ACCOUNT }), { params: Promise.resolve({}) }),
    )

    expect(status).toBe(403)
    expect(body.error.code).toBe('PAYMENTS_UNAVAILABLE')
    expect(mockSupabase.rpc).not.toHaveBeenCalled()
    expect(findCall('cash_accounts', 'select')).toBeUndefined()
  })
})
