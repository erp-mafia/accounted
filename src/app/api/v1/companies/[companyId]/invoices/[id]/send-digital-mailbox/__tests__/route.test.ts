/**
 * POST /api/v1/companies/:companyId/invoices/:id/send-digital-mailbox
 * (operation invoices.send-digital-mailbox, lib/operations/invoice-digital-mailbox.ts).
 *
 * The send's own rules are lib/invoices/digital-mailbox-send.ts's and are
 * tested there; here the door: the key, the body, the dry run that runs the
 * checks and sends nothing, the commit that runs the send the app runs, and
 * how its refusals reach the caller.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

beforeAll(() => {
  if (process.env.NODE_ENV !== 'test') throw new Error('NODE_ENV=test required')
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return { ...actual, validateApiKey: vi.fn(), createServiceClientNoCookies: vi.fn() }
})
vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return { ...actual, createClient: vi.fn().mockReturnValue({}) }
})
vi.mock('@/lib/entitlements/multi-user', async () => {
  const actual = await vi.importActual<typeof import('@/lib/entitlements/multi-user')>('@/lib/entitlements/multi-user')
  return { ...actual, getMultiUserState: vi.fn().mockResolvedValue({ state: 'active' }), isMembershipDormant: () => false }
})
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
vi.mock('@/lib/permissions/shadow-writer', () => ({ insertShadowRow: vi.fn() }))
const SERVICE = { service: true }
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(() => {
    throw new Error('no session client on the v1 door')
  }),
  createServiceClient: vi.fn(() => SERVICE),
}))
const checkMock = vi.fn()
const sendMock = vi.fn()
vi.mock('@/lib/invoices/digital-mailbox-send', () => ({
  checkInvoiceMailboxSend: (...a: unknown[]) => checkMock(...a),
  sendInvoiceToDigitalMailbox: (...a: unknown[]) => sendMock(...a),
}))

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { FiscalPeriodNotFoundError } from '@/lib/bookkeeping/errors'
import { POST } from '../route'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const INV_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const JE_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const DISPATCH_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

function client(invoice: Record<string, unknown> | null = { invoice_number: 'F-1042', status: 'sent' }) {
  return createTableMockSupabase({
    company_members: { data: { company_id: COMPANY_ID, role: 'member' }, error: null },
    invoices: { data: invoice, error: null },
  })
}

function send(body: unknown = { provider: 'kivra' }, query = '', id = INV_ID) {
  const request = new Request(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${id}/send-digital-mailbox${query}`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-fixture-not-a-real-key',
      'Idempotency-Key': crypto.randomUUID(),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })
  return POST(request, { params: Promise.resolve({ companyId: COMPANY_ID, id }) })
}

const SENT = {
  ok: true,
  data: {
    dispatch_id: DISPATCH_ID,
    provider: 'kivra',
    provider_ref: 'kivra-content-1',
    recipient_kind: 'person',
    issued: true,
    journal_entry_id: JE_ID,
  },
}

beforeEach(() => {
  vi.clearAllMocks()
  mockValidate.mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'CI key',
    scopes: ['invoices:read', 'invoices:write'],
    mode: 'live',
  })
  sendMock.mockResolvedValue(SENT)
  checkMock.mockResolvedValue({ ok: true, data: { provider: 'kivra', recipient_kind: 'person', will_issue: true } })
})

describe('POST /api/v1/companies/:companyId/invoices/:id/send-digital-mailbox', () => {
  it('401 when the API key is rejected, and nothing is sent', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    mockServiceClient.mockReturnValue(client().supabase)
    expect((await send()).status).toBe(401)
    expect(sendMock).not.toHaveBeenCalled()
  })

  it('403 without invoices:write', async () => {
    mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, scopes: ['invoices:read'], mode: 'live' })
    mockServiceClient.mockReturnValue(client().supabase)
    expect((await send()).status).toBe(403)
    expect(sendMock).not.toHaveBeenCalled()
  })

  it('400 for a provider that is neither kivra nor billo, and for none', async () => {
    mockServiceClient.mockReturnValue(client().supabase)
    expect((await send({ provider: 'email' })).status).toBe(400)
    expect((await send({})).status).toBe(400)
    expect(sendMock).not.toHaveBeenCalled()
    expect(checkMock).not.toHaveBeenCalled()
  })

  it('sends the invoice through the app\'s send and answers its number, status and delivery', async () => {
    const mock = client()
    mockServiceClient.mockReturnValue(mock.supabase)
    const res = await send({ provider: 'kivra' })
    expect(res.status).toBe(200)
    expect(sendMock).toHaveBeenCalledTimes(1)
    const [ctx, invoiceId, provider] = sendMock.mock.calls[0]
    expect(invoiceId).toBe(INV_ID)
    expect(provider).toBe('kivra')
    expect(ctx).toMatchObject({ companyId: COMPANY_ID, userId: 'user-1', service: SERVICE })
    const body = await res.json()
    expect(body.data).toEqual({
      invoice_id: INV_ID,
      invoice_number: 'F-1042',
      invoice_status: 'sent',
      provider: 'kivra',
      recipient_kind: 'person',
      issued: true,
      journal_entry_id: JE_ID,
      dispatch_id: DISPATCH_ID,
      provider_ref: 'kivra-content-1',
    })
    // The number is read for this company's invoice.
    expect(mock.findCalls('invoices', 'eq')).toEqual(expect.arrayContaining([['id', INV_ID], ['company_id', COMPANY_ID]]))
  })

  it('a failed read after the delivery answers 200 and claims no status it does not know', async () => {
    const failedRead = () =>
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'member' }, error: null },
        invoices: { data: null, error: { message: 'connection reset' } },
      }).supabase
    // A draft this call issued: the issue always leaves status sent.
    mockServiceClient.mockReturnValue(failedRead())
    const issued = await send({ provider: 'kivra' })
    expect(issued.status).toBe(200)
    expect((await issued.json()).data).toMatchObject({ invoice_number: null, invoice_status: 'sent', issued: true })
    // An invoice issued before the call (it may be overdue or part paid): unknown.
    mockServiceClient.mockReturnValue(failedRead())
    sendMock.mockResolvedValue({ ...SENT, data: { ...SENT.data, issued: false, journal_entry_id: null } })
    const earlier = await send({ provider: 'kivra' })
    expect(earlier.status).toBe(200)
    expect((await earlier.json()).data).toMatchObject({ invoice_number: null, invoice_status: null, issued: false })
  })

  it('sends to Billo when asked', async () => {
    mockServiceClient.mockReturnValue(client().supabase)
    sendMock.mockResolvedValue({ ...SENT, data: { ...SENT.data, provider: 'billo', recipient_kind: 'company' } })
    const res = await send({ provider: 'billo' })
    expect(res.status).toBe(200)
    expect(sendMock.mock.calls[0][2]).toBe('billo')
    expect((await res.json()).data).toMatchObject({ provider: 'billo', recipient_kind: 'company' })
  })

  it('dry run: runs the checks, sends nothing and previews the send', async () => {
    mockServiceClient.mockReturnValue(client().supabase)
    const res = await send({ provider: 'kivra' }, '?dry_run=true')
    expect(res.status).toBe(200)
    expect(checkMock).toHaveBeenCalledWith(expect.objectContaining({ companyId: COMPANY_ID }), INV_ID, 'kivra')
    expect(sendMock).not.toHaveBeenCalled()
    const body = await res.json()
    expect(body.data.preview).toEqual({
      invoice_id: INV_ID,
      provider: 'kivra',
      recipient_kind: 'person',
      will_issue_invoice: true,
    })
  })

  it('404 for an invoice the company does not have, on the dry run and the commit', async () => {
    mockServiceClient.mockReturnValue(client().supabase)
    checkMock.mockResolvedValue({ ok: false, code: 'INVOICE_NOT_FOUND' })
    sendMock.mockResolvedValue({ ok: false, code: 'INVOICE_NOT_FOUND' })
    const dry = await send({ provider: 'kivra' }, '?dry_run=true')
    expect(dry.status).toBe(404)
    const res = await send({ provider: 'kivra' })
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('INVOICE_NOT_FOUND')
  })

  it('a customer without a mailbox there is refused before anything is issued', async () => {
    mockServiceClient.mockReturnValue(client().supabase)
    sendMock.mockResolvedValue({ ok: false, code: 'DIGITAL_MAILBOX_RECIPIENT_NOT_REACHABLE', details: { recipient_kind: 'company' } })
    const res = await send({ provider: 'kivra' })
    expect(res.status).toBe(422)
    const body = await res.json()
    expect(body.error.code).toBe('DIGITAL_MAILBOX_RECIPIENT_NOT_REACHABLE')
    expect(body.error.details).toMatchObject({ recipient_kind: 'company' })
  })

  it('sending not switched on answers 409 with the send\'s own next step', async () => {
    mockServiceClient.mockReturnValue(client().supabase)
    sendMock.mockResolvedValue({
      ok: false,
      code: 'DIGITAL_MAILBOX_SENDING_NOT_ACTIVE',
      details: { state: 'off' },
      messageSv: 'Utskick via Kivra är inte påslaget.',
      messageEn: 'Sending through Kivra is not switched on.',
      remediation: { action: 'switch_on', description: 'Switch sending on under Inställningar › Kopplingar › Kivra.' },
    })
    const res = await send({ provider: 'kivra' })
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('DIGITAL_MAILBOX_SENDING_NOT_ACTIVE')
    expect(body.error.details).toMatchObject({ state: 'off' })
  })

  it('a delivery that failed after the issue says the invoice is issued', async () => {
    mockServiceClient.mockReturnValue(client().supabase)
    sendMock.mockResolvedValue({ ok: false, code: 'DIGITAL_MAILBOX_SEND_FAILED', details: { issued: true, journal_entry_id: JE_ID } })
    const res = await send({ provider: 'kivra' })
    expect(res.status).toBe(502)
    const body = await res.json()
    expect(body.error.code).toBe('DIGITAL_MAILBOX_SEND_FAILED')
    expect(body.error.details).toMatchObject({ issued: true, journal_entry_id: JE_ID })
  })

  it('the engine\'s refusal of the draft\'s verifikat reaches the caller as the engine said it', async () => {
    mockServiceClient.mockReturnValue(client().supabase)
    sendMock.mockResolvedValue({
      ok: false,
      code: 'INVOICE_MARK_SENT_BOOK_FAILED',
      bookingError: new FiscalPeriodNotFoundError(),
    })
    const res = await send({ provider: 'kivra' })
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('FISCAL_PERIOD_NOT_FOUND')
  })
})
