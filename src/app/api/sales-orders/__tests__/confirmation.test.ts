/**
 * The order confirmation routes: the PDF, the email text its dialog shows and
 * the send. The PDF render is mocked (the template has its own tests); the
 * email templates are the real ones.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import {
  createMockRequest,
  createMockRouteParams,
  createTableMockSupabase,
  makeCompanySettings,
  parseJsonResponse,
} from '@/tests/helpers'
import { IDS, makeOrderCustomer, makeSalesOrder } from '@/lib/sales-orders/__tests__/fixtures'
import type { SalesOrder } from '@/types'

const { supabase, setTable, findCall, findCalls, reset } = createTableMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
const requireWriteMock = vi.fn()
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: (...args: unknown[]) => requireWriteMock(...args),
}))
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))

const renderMock = vi.fn()
vi.mock('@/lib/invoices/render-invoice-pdf', () => ({
  renderInvoicePdfBuffer: (...args: unknown[]) => renderMock(...args),
}))
const sendEmailMock = vi.fn()
const isConfiguredMock = vi.fn()
vi.mock('@/lib/email/service', () => ({
  getEmailService: () => ({
    sendEmail: (...args: unknown[]) => sendEmailMock(...args),
    isConfigured: () => isConfiguredMock(),
  }),
}))
vi.mock('@/lib/email/invoice-sender', () => ({ resolveInvoiceSender: vi.fn().mockResolvedValue(undefined) }))
const brandSenderMock = vi.fn()
vi.mock('@/lib/email/brand-sender', () => ({ getSenderForCompany: () => brandSenderMock() }))
vi.mock('@/lib/usage/free-email', () => import('@/tests/free-email-fake'))

import { GET as getPdf } from '../[id]/confirmation/pdf/route'
import { GET as getEmailText } from '../[id]/confirmation/preview-email/route'
import { POST } from '../[id]/confirmation/send/route'
import { claimFreeEmails, freeEmailLimitRefusal, releaseFreeEmails } from '@/lib/usage/free-email'

const params = createMockRouteParams({ id: IDS.order })
const base = `/api/sales-orders/${IDS.order}/confirmation`
const pdf = (query = '') => getPdf(createMockRequest(`${base}/pdf${query}`), params)
const emailText = () => getEmailText(createMockRequest(`${base}/preview-email`), params)
const send = (body: unknown = {}) => POST(createMockRequest(`${base}/send`, { method: 'POST', body }), params)

type Refusal = { error: { code: string; message: string } }

const company = makeCompanySettings({
  company_name: 'Säljare AB',
  email: 'order@saljare.example',
  invoice_email_cc_addresses: ['kopia@saljare.example'],
})

// When the order was confirmed: its confirmation round.
const CONFIRMED_AT = '2026-09-01T08:30:00.123456+00:00'

function setOrder(overrides: Partial<SalesOrder> = {}) {
  // The order read, then the write that remembers the send.
  setTable('sales_orders', [
    { data: makeSalesOrder({ status: 'confirmed', confirmed_at: CONFIRMED_AT, ...overrides }) },
    { data: [{ id: IDS.order }] },
  ])
}

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  requireAuthMock.mockResolvedValue({ user: { id: IDS.user, email: 'inloggad@saljare.example' }, supabase })
  requireWriteMock.mockResolvedValue({ ok: true })
  renderMock.mockResolvedValue({ buffer: Buffer.from('%PDF-order'), pageCount: 1 })
  isConfiguredMock.mockReturnValue(true)
  brandSenderMock.mockResolvedValue({})
  sendEmailMock.mockResolvedValue({ success: true, messageId: 'msg-1' })
  setTable('company_settings', { data: company })
  setTable('rpc:sales_order_invoiced_quantities', { data: [] })
  setOrder()
})

describe.each([
  ['GET pdf', () => pdf(), getPdf],
  ['GET preview-email', () => emailText(), getEmailText],
  ['POST send', () => send(), POST],
])('%s refuses', (_name, call, handler) => {
  it('a caller who is not signed in (401)', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    expect((await call()).status).toBe(401)
    expect(renderMock).not.toHaveBeenCalled()
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('an order that does not exist in the company (404)', async () => {
    setTable('sales_orders', { data: null })
    const { status, body } = await parseJsonResponse<Refusal>(await call())
    expect(status).toBe(404)
    expect(body.error.code).toBe('SALES_ORDER_NOT_FOUND')
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('an id that is no uuid, without asking the database (404)', async () => {
    const method = handler === POST ? { method: 'POST', body: {} } : undefined
    const { status, body } = await parseJsonResponse<Refusal>(
      await handler(createMockRequest('/api/sales-orders/OR-1/confirmation', method), createMockRouteParams({ id: 'OR-1' })),
    )
    expect(status).toBe(404)
    expect(body.error.code).toBe('SALES_ORDER_NOT_FOUND')
    expect(findCall('sales_orders', 'select')).toBeUndefined()
  })

  it.each(['draft', 'completed', 'cancelled'] as const)('a %s order (409)', async (orderStatus) => {
    setOrder({ status: orderStatus })
    const { status, body } = await parseJsonResponse<Refusal>(await call())
    expect(status).toBe(409)
    expect(body.error.code).toBe('SALES_ORDER_INVALID_STATE')
    expect(renderMock).not.toHaveBeenCalled()
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('an order without a customer (409)', async () => {
    setOrder({ customer_id: null, customer: null })
    const { status, body } = await parseJsonResponse<Refusal>(await call())
    expect(status).toBe(409)
    expect(body.error.code).toBe('SALES_ORDER_CUSTOMER_MISSING')
  })

  it('an order whose customer changed VAT facts after it was priced (409)', async () => {
    setOrder({ customer_type_snapshot: 'eu_business', customer_vat_validated_snapshot: true })
    const { status, body } = await parseJsonResponse<Refusal>(await call())
    expect(status).toBe(409)
    expect(body.error.code).toBe('SALES_ORDER_CUSTOMER_VAT_CHANGED')
    expect(sendEmailMock).not.toHaveBeenCalled()
  })
})

describe('GET /api/sales-orders/[id]/confirmation/pdf', () => {
  it('downloads the confirmation, or opens it inline, and is never cached', async () => {
    const download = await pdf()
    expect(download.status).toBe(200)
    expect(download.headers.get('Content-Type')).toBe('application/pdf')
    expect(download.headers.get('Content-Disposition')).toMatch(/^attachment;/)
    expect(decodeURIComponent(download.headers.get('Content-Disposition')!)).toContain('Orderbekräftelse nr OR-1 20260901.pdf')
    expect(download.headers.get('Cache-Control')).toBe('private, no-store')
    expect(Buffer.from(await download.arrayBuffer()).toString()).toBe('%PDF-order')
    expect(renderMock).toHaveBeenCalledWith(
      expect.objectContaining({ invoice: expect.objectContaining({ document_type: 'order_confirmation', invoice_number: 'OR-1' }) }),
    )

    setOrder()
    expect((await pdf('?disposition=inline')).headers.get('Content-Disposition')).toMatch(/^inline;/)
  })

  it('writes nothing for an order saved without a number: the read shows it as a preview', async () => {
    setOrder({ order_number: null })
    const download = await pdf()
    expect(download.status).toBe(200)
    expect(decodeURIComponent(download.headers.get('Content-Disposition')!)).toContain('Orderbekräftelse utkast')
    expect(renderMock).toHaveBeenCalledWith(
      expect.objectContaining({ invoice: expect.objectContaining({ invoice_number: null }) }),
    )
    expect(findCall('rpc:generate_sales_order_number', 'rpc')).toBeUndefined()
  })

  it('answers with its own code when the render fails', async () => {
    renderMock.mockRejectedValue(new Error('font missing'))
    const { status, body } = await parseJsonResponse<Refusal>(await pdf())
    expect(status).toBe(500)
    expect(body.error.code).toBe('SALES_ORDER_CONFIRMATION_PDF_FAILED')
  })
})

describe('GET /api/sales-orders/[id]/confirmation/preview-email', () => {
  it('answers the subject and message the send uses, without placeholders', async () => {
    const { status, body } = await parseJsonResponse<{ data: { subject: string; message: string } }>(await emailText())
    expect(status).toBe(200)
    expect(body.data).toEqual({
      subject: 'Orderbekräftelse OR-1 från Säljare AB',
      message: 'Tack för din beställning! Bifogat hittar du vår orderbekräftelse.',
    })
    expect(renderMock).not.toHaveBeenCalled()
  })

  it('writes nothing for an order saved without a number', async () => {
    setOrder({ order_number: null })
    expect((await emailText()).status).toBe(200)
    expect(findCall('rpc:generate_sales_order_number', 'rpc')).toBeUndefined()
    expect(findCall('sales_orders', 'update')).toBeUndefined()
  })
})

describe('POST /api/sales-orders/[id]/confirmation/send', () => {
  it('emails the PDF to the customer with the fixed copies and remembers when', async () => {
    const { status, body } = await parseJsonResponse<{ data: { sent_to: string; sent_at: string; recorded: boolean } }>(await send())
    expect(status).toBe(200)
    expect(body.data).toEqual({ sent_to: 'test@testbrand.example', sent_at: expect.any(String), recorded: true })

    expect(sendEmailMock).toHaveBeenCalledTimes(1)
    const mail = sendEmailMock.mock.calls[0][0]
    expect(mail).toMatchObject({
      to: ['test@testbrand.example'],
      cc: ['kopia@saljare.example'],
      subject: 'Orderbekräftelse OR-1 från Säljare AB',
      replyTo: 'order@saljare.example',
      attachments: [
        { filename: 'Säljare AB x Testbrand AB Orderbekräftelse nr OR-1 20260901.pdf', contentType: 'application/pdf' },
      ],
    })
    expect(mail.text).toContain('Tack för din beställning!')

    // The one write: the time, on this order in this company. No status, nothing booked.
    expect(findCalls('sales_orders', 'update')).toEqual([[{ confirmation_sent_at: body.data.sent_at }]])
    expect(findCall('journal_entries', 'insert')).toBeUndefined()
    // Only while the order is still in its round, not cancelled, for the
    // customer the mail went to; invoiced in full meanwhile still counts.
    expect(findCalls('sales_orders', 'eq')).toEqual(
      expect.arrayContaining([['customer_id', IDS.customer], ['confirmed_at', CONFIRMED_AT]]),
    )
    expect(findCalls('sales_orders', 'in')).toEqual([['status', ['confirmed', 'completed']]])
  })

  it('matches an order confirmed before its time was kept by the empty round', async () => {
    setOrder({ confirmed_at: null })
    expect((await send()).status).toBe(200)
    expect(findCalls('sales_orders', 'is')).toEqual([['confirmed_at', null]])
    expect(findCalls('sales_orders', 'eq')).not.toContainEqual(['confirmed_at', null])
  })

  it('numbers an order that was saved without a number before it is sent', async () => {
    setOrder({ order_number: null })
    setTable('rpc:generate_sales_order_number', { data: 'OR-12' })
    expect((await send()).status).toBe(200)
    expect(sendEmailMock.mock.calls[0][0]).toMatchObject({
      subject: 'Orderbekräftelse OR-12 från Säljare AB',
      attachments: [expect.objectContaining({ filename: 'Säljare AB x Testbrand AB Orderbekräftelse nr OR-12 20260901.pdf' })],
    })

    sendEmailMock.mockClear()
    setOrder({ order_number: null })
    setTable('rpc:generate_sales_order_number', { data: null, error: { message: 'no number' } })
    expect((await send()).status).toBe(500)
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('says the time was not saved when the order changed customer, status or round during the send', async () => {
    setTable('sales_orders', [
      { data: makeSalesOrder({ status: 'confirmed' }) },
      // The guarded update matched no row.
      { data: [] },
    ])
    const { status, body } = await parseJsonResponse<{ data: { recorded: boolean } }>(await send())
    expect(status).toBe(200)
    expect(body.data.recorded).toBe(false)
    expect(sendEmailMock).toHaveBeenCalledTimes(1)
  })

  it('sends this send\'s own subject and message', async () => {
    expect((await send({ email_subject: 'Din order', email_body: 'Vi levererar på fredag.' })).status).toBe(200)
    const mail = sendEmailMock.mock.calls[0][0]
    expect(mail.subject).toBe('Din order')
    expect(mail.text).toContain('Vi levererar på fredag.')
    expect(mail.html).toContain('Vi levererar på fredag.')
  })

  it('comes from the brand\'s address when the company has one, as its invoices do', async () => {
    brandSenderMock.mockResolvedValue({ fromAddress: 'noreply@byra.example' })
    expect((await send()).status).toBe(200)
    expect(sendEmailMock.mock.calls[0][0]).toMatchObject({ fromAddress: 'noreply@byra.example', fromName: 'Säljare AB' })
  })

  it('says the email went out when its time could not be saved', async () => {
    setTable('sales_orders', [
      { data: makeSalesOrder({ status: 'confirmed' }) },
      { data: null, error: { message: 'write failed' } },
    ])
    const { status, body } = await parseJsonResponse<{ data: { recorded: boolean } }>(await send())
    expect(status).toBe(200)
    expect(body.data.recorded).toBe(false)
  })

  it('returns 400 for a subject that is not text', async () => {
    expect((await send({ email_subject: 7 })).status).toBe(400)
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('returns 400 when the customer has no email address', async () => {
    setOrder({ customer: makeOrderCustomer({ email: null }) })
    const { status, body } = await parseJsonResponse<Refusal>(await send())
    expect(status).toBe(400)
    expect(body.error.code).toBe('INVOICE_SEND_NO_CUSTOMER_EMAIL')
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('returns 403 for a viewer and in the sandbox', async () => {
    setTable('company_settings', { data: { ...company, is_sandbox: true } })
    expect((await send()).status).toBe(403)

    requireWriteMock.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    })
    setTable('company_settings', { data: company })
    expect((await send()).status).toBe(403)
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('returns 409 with the month\'s own message once its free emails are sent', async () => {
    vi.mocked(freeEmailLimitRefusal).mockResolvedValueOnce({
      ok: false,
      code: 'EMAIL_FREE_LIMIT_REACHED',
      messageSv: 'Månadens 25 mejl som ingår utan abonnemang är skickade.',
    } as never)
    const { status, body } = await parseJsonResponse<Refusal>(await send())
    expect(status).toBe(409)
    expect(body.error).toMatchObject({
      code: 'EMAIL_FREE_LIMIT_REACHED',
      message: 'Månadens 25 mejl som ingår utan abonnemang är skickade.',
    })
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('sends nothing and claims no free email when the PDF cannot be rendered', async () => {
    renderMock.mockRejectedValue(new Error('font missing'))
    const { status, body } = await parseJsonResponse<Refusal>(await send())
    expect(status).toBe(500)
    expect(body.error.code).toBe('SALES_ORDER_CONFIRMATION_PDF_FAILED')
    expect(claimFreeEmails).not.toHaveBeenCalled()
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('returns 502 when the provider refuses, remembers no send and gives the free email back', async () => {
    sendEmailMock.mockResolvedValue({ success: false, error: 'rejected', outcomeUnknown: false })
    const { status, body } = await parseJsonResponse<Refusal>(await send())
    expect(status).toBe(502)
    expect(body.error.code).toBe('INVOICE_SEND_PROVIDER_FAILED')
    expect(releaseFreeEmails).toHaveBeenCalledTimes(1)
    expect(findCall('sales_orders', 'update')).toBeUndefined()
  })

  it.each([{ outcomeUnknown: true }, {}])('never calls it unsent when the provider gave no clear answer (%o)', async (outcome) => {
    sendEmailMock.mockResolvedValue({ success: false, error: 'timeout', ...outcome })
    const { status, body } = await parseJsonResponse<Refusal>(await send())
    expect(status).toBe(502)
    expect(body.error.code).toBe('SALES_ORDER_CONFIRMATION_UNCONFIRMED')
    // The email may have used its place in the month, so nothing is given back.
    expect(releaseFreeEmails).not.toHaveBeenCalled()
    expect(findCall('sales_orders', 'update')).toBeUndefined()
  })
})
