import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WebhookEventPayload } from 'resend'

const verifyMock = vi.fn()
const rpcMock = vi.fn()
const maybeSingleMock = vi.fn()

function mockDeliveryRow(
  row: { to_addresses: string[]; cc_addresses: string[]; bcc_addresses: string[] } | null,
  error: { message: string } | null = null,
) {
  maybeSingleMock.mockResolvedValue({ data: row, error })
}

const fromMock = vi.fn(() => ({
  select: () => ({
    eq: () => ({
      eq: () => ({ maybeSingle: maybeSingleMock }),
    }),
  }),
}))

vi.mock('resend', () => ({
  Resend: class {
    webhooks = { verify: verifyMock }
  },
}))

vi.mock('@/lib/auth/api-keys', () => ({
  createServiceClientNoCookies: () => ({ rpc: rpcMock, from: fromMock }),
}))

import { emailExtension } from '@/extensions/general/email'
import {
  ResendDeliverySignatureError,
  toDeliveryReport,
  verifyDeliveryWebhook,
} from '@/extensions/general/email/lib/delivery-webhook'
import { testRoutes } from '@/tests/helpers'

function baseData(overrides: Record<string, unknown> = {}) {
  return {
    created_at: '2026-07-24T08:00:00.000Z',
    email_id: 'msg-1',
    from: 'noreply@example.com',
    to: ['customer@example.com'],
    subject: 'Faktura F-1001',
    ...overrides,
  }
}

const deliveryRoute = testRoutes(emailExtension).find(
  (route) => route.path === '/delivery-status',
)!

function webhookRequest(body: unknown = { type: 'email.delivered' }): Request {
  return new Request('https://example.test/api/extensions/ext/email/delivery-status', {
    method: 'POST',
    headers: {
      'svix-id': 'msg_1',
      'svix-timestamp': '1753344000',
      'svix-signature': 'v1,signature',
    },
    body: JSON.stringify(body),
  })
}

describe('toDeliveryReport', () => {
  it('maps arrival outcomes to a provider status', () => {
    const cases: Array<[string, string]> = [
      ['email.delivered', 'delivered'],
      ['email.delivery_delayed', 'delayed'],
      ['email.complained', 'complained'],
      ['email.bounced', 'bounced'],
      ['email.failed', 'failed'],
      ['email.suppressed', 'suppressed'],
    ]

    for (const [type, expected] of cases) {
      const event = {
        type,
        created_at: '2026-07-24T08:00:00.000Z',
        data: baseData({
          bounce: { message: 'Mailbox unavailable', subType: 'General', type: 'Permanent' },
          failed: { reason: 'Rejected by upstream' },
          suppressed: { message: 'On suppression list', type: 'bounce' },
        }),
      } as unknown as WebhookEventPayload

      expect(toDeliveryReport(event)?.status).toBe(expected)
    }
  })

  it('ignores events that say nothing about arrival', () => {
    for (const type of ['email.sent', 'email.scheduled', 'email.opened', 'email.clicked']) {
      const event = {
        type,
        created_at: '2026-07-24T08:00:00.000Z',
        data: baseData(),
      } as unknown as WebhookEventPayload

      expect(toDeliveryReport(event)).toBeNull()
    }
  })

  it('keeps the provider reason text for a bounce', () => {
    const event = {
      type: 'email.bounced',
      created_at: '2026-07-24T08:00:00.000Z',
      data: baseData({
        bounce: {
          message: '550 5.1.1 Recipient address rejected',
          subType: 'General',
          type: 'Permanent',
        },
      }),
    } as unknown as WebhookEventPayload

    expect(toDeliveryReport(event)).toEqual({
      providerMessageId: 'msg-1',
      status: 'bounced',
      occurredAt: '2026-07-24T08:00:00.000Z',
      detail: '550 5.1.1 Recipient address rejected Permanent/General',
      recipients: ['customer@example.com'],
    })
  })

  it('leaves the reason empty for a plain delivery', () => {
    const event = {
      type: 'email.delivered',
      created_at: '2026-07-24T08:00:00.000Z',
      data: baseData(),
    } as unknown as WebhookEventPayload

    expect(toDeliveryReport(event)?.detail).toBeNull()
  })

  it('falls back to ingestion time when the provider clock is unusable', () => {
    const event = {
      type: 'email.delivered',
      created_at: 'not-a-date',
      data: baseData(),
    } as unknown as WebhookEventPayload

    const report = toDeliveryReport(event)
    expect(report).not.toBeNull()
    expect(Number.isNaN(new Date(report!.occurredAt).getTime())).toBe(false)
  })

  it('degrades to no reason when the provider ships an unexpected payload shape', () => {
    const event = {
      type: 'email.bounced',
      created_at: '2026-07-24T08:00:00.000Z',
      data: baseData(),
    } as unknown as WebhookEventPayload

    expect(toDeliveryReport(event)).toEqual({
      providerMessageId: 'msg-1',
      status: 'bounced',
      occurredAt: '2026-07-24T08:00:00.000Z',
      detail: null,
      recipients: ['customer@example.com'],
    })
  })

  it('normalizes and deduplicates impacted recipients defensively', () => {
    const event = {
      type: 'email.delivered',
      created_at: '2026-07-24T08:00:00.000Z',
      data: baseData({
        to: [' Customer@example.com ', 'customer@example.com', 42, '', 'copy@example.org'],
      }),
    } as unknown as WebhookEventPayload

    expect(toDeliveryReport(event)?.recipients).toEqual([
      'Customer@example.com',
      'copy@example.org',
    ])
  })

  it('keeps a valid outcome when the impacted-recipient list is malformed', () => {
    const event = {
      type: 'email.bounced',
      created_at: '2026-07-24T08:00:00.000Z',
      data: baseData({ to: 'customer@example.com' }),
    } as unknown as WebhookEventPayload

    expect(toDeliveryReport(event)?.recipients).toEqual([])
  })

  it('drops an event without a provider message id', () => {
    const event = {
      type: 'email.delivered',
      created_at: '2026-07-24T08:00:00.000Z',
      data: baseData({ email_id: undefined }),
    } as unknown as WebhookEventPayload

    expect(toDeliveryReport(event)).toBeNull()
  })
})

describe('verifyDeliveryWebhook', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    process.env.RESEND_API_KEY = 'test-key'
    process.env.RESEND_DELIVERY_WEBHOOK_SECRET = 'whsec_test'
    mockDeliveryRow(null)
  })

  it('passes the Svix headers through to the provider verifier', () => {
    verifyMock.mockReturnValue({ type: 'email.delivered' })

    const headers = new Headers({
      'svix-id': 'msg_1',
      'svix-timestamp': '1753344000',
      'svix-signature': 'v1,signature',
    })
    verifyDeliveryWebhook('{"type":"email.delivered"}', headers)

    expect(verifyMock).toHaveBeenCalledWith({
      payload: '{"type":"email.delivered"}',
      headers: { id: 'msg_1', timestamp: '1753344000', signature: 'v1,signature' },
      webhookSecret: 'whsec_test',
    })
  })

  it('raises a signature error when verification fails', () => {
    verifyMock.mockImplementation(() => {
      throw new Error('No matching signature found')
    })

    expect(() => verifyDeliveryWebhook('{}', new Headers())).toThrow(ResendDeliverySignatureError)
  })
})

describe('POST /api/extensions/ext/email/delivery-status', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    process.env.RESEND_API_KEY = 'test-key'
    process.env.RESEND_DELIVERY_WEBHOOK_SECRET = 'whsec_test'
    mockDeliveryRow(null)
  })

  it('is unauthenticated: the signature is the credential', () => {
    expect(deliveryRoute.skipAuth).toBe(true)
    expect(deliveryRoute.method).toBe('POST')
  })

  it('returns 503 when the webhook secret is not configured', async () => {
    delete process.env.RESEND_DELIVERY_WEBHOOK_SECRET

    const response = await deliveryRoute.handler(webhookRequest())

    expect(response.status).toBe(503)
    expect(rpcMock).not.toHaveBeenCalled()
  })

  it('returns 401 on an invalid signature', async () => {
    verifyMock.mockImplementation(() => {
      throw new Error('No matching signature found')
    })

    const response = await deliveryRoute.handler(webhookRequest())

    expect(response.status).toBe(401)
    expect(rpcMock).not.toHaveBeenCalled()
  })

  it('applies a verified bounce to the matching delivery', async () => {
    verifyMock.mockReturnValue({
      type: 'email.bounced',
      created_at: '2026-07-24T08:00:00.000Z',
      data: baseData({
        bounce: { message: 'Mailbox unavailable', subType: 'General', type: 'Permanent' },
      }),
    })
    rpcMock.mockResolvedValue({ data: 'delivery-1', error: null })

    const response = await deliveryRoute.handler(webhookRequest())
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.data).toEqual({ applied: true })
    expect(rpcMock).toHaveBeenCalledWith('apply_invoice_delivery_provider_event', {
      p_provider: 'resend',
      p_provider_message_id: 'msg-1',
      p_status: 'bounced',
      p_occurred_at: '2026-07-24T08:00:00.000Z',
      p_detail: 'Mailbox unavailable Permanent/General',
      p_recipient_addresses: ['customer@example.com'],
    })
  })

  it('acknowledges events that are not about arrival without touching the database', async () => {
    verifyMock.mockReturnValue({
      type: 'email.opened',
      created_at: '2026-07-24T08:00:00.000Z',
      data: baseData(),
    })

    const response = await deliveryRoute.handler(webhookRequest())
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.data).toEqual({ applied: false, reason: 'ignored_event' })
    expect(rpcMock).not.toHaveBeenCalled()
  })

  it('acknowledges mail that is not a tracked invoice delivery', async () => {
    verifyMock.mockReturnValue({
      type: 'email.delivered',
      created_at: '2026-07-24T08:00:00.000Z',
      data: baseData({ email_id: 'auth-mail' }),
    })
    rpcMock.mockResolvedValue({ data: null, error: null })

    const response = await deliveryRoute.handler(webhookRequest())
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.data).toEqual({ applied: false, reason: 'no_matching_delivery' })
  })

  it('records a bounce on the reminder that carries the message id', async () => {
    verifyMock.mockReturnValue({
      type: 'email.bounced',
      created_at: '2026-07-24T08:00:00.000Z',
      data: baseData({ email_id: 'reminder-mail', bounce: { message: 'Mailbox unavailable', subType: 'General', type: 'Permanent' } }),
    })
    rpcMock.mockImplementation(async (fn: string) =>
      fn === 'apply_invoice_reminder_provider_status' ? { data: 'reminder-1', error: null } : { data: null, error: null },
    )

    const response = await deliveryRoute.handler(webhookRequest())
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.data).toEqual({ applied: true })
    expect(rpcMock).toHaveBeenCalledWith('apply_invoice_reminder_provider_status', {
      p_provider: 'resend',
      p_provider_message_id: 'reminder-mail',
      p_status: 'bounced',
      p_occurred_at: '2026-07-24T08:00:00.000Z',
      p_detail: expect.stringContaining('Mailbox unavailable'),
    })
  })

  it('records a bounce on the payslip that carries the message id', async () => {
    verifyMock.mockReturnValue({
      type: 'email.bounced',
      created_at: '2026-07-24T08:00:00.000Z',
      data: baseData({ email_id: 'payslip-mail', bounce: { message: 'Mailbox unavailable', subType: 'General', type: 'Permanent' } }),
    })
    rpcMock.mockImplementation(async (fn: string) =>
      fn === 'apply_payslip_delivery_provider_status' ? { data: 'payslip-1', error: null } : { data: null, error: null },
    )

    const response = await deliveryRoute.handler(webhookRequest())

    expect(response.status).toBe(200)
    expect((await response.json()).data).toEqual({ applied: true })
    expect(rpcMock).toHaveBeenCalledWith('apply_payslip_delivery_provider_status', {
      p_provider: 'resend',
      p_provider_message_id: 'payslip-mail',
      p_status: 'bounced',
      p_occurred_at: '2026-07-24T08:00:00.000Z',
      p_detail: expect.stringContaining('Mailbox unavailable'),
    })
  })

  it('is sent again when the payslip could not be written', async () => {
    verifyMock.mockReturnValue({
      type: 'email.delivered',
      created_at: '2026-07-24T08:00:00.000Z',
      data: baseData({ email_id: 'payslip-mail' }),
    })
    rpcMock.mockImplementation(async (fn: string) =>
      fn === 'apply_payslip_delivery_provider_status'
        ? { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }
        : { data: null, error: null },
    )

    expect((await deliveryRoute.handler(webhookRequest())).status).toBe(500)
  })

  it('matches nothing, without failing, before the reminder function exists', async () => {
    verifyMock.mockReturnValue({
      type: 'email.delivered',
      created_at: '2026-07-24T08:00:00.000Z',
      data: baseData({ email_id: 'auth-mail' }),
    })
    rpcMock.mockImplementation(async (fn: string) =>
      fn === 'apply_invoice_reminder_provider_status'
        ? { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } }
        : { data: null, error: null },
    )

    const response = await deliveryRoute.handler(webhookRequest())
    expect(response.status).toBe(200)
    expect((await response.json()).data).toEqual({ applied: false, reason: 'no_matching_delivery' })
  })

  it('names the domain when a bounce is for an address outside the send', async () => {
    verifyMock.mockReturnValue({
      type: 'email.bounced',
      created_at: '2026-07-24T08:00:00.000Z',
      data: baseData({
        to: ['forward@other.se'],
        bounce: { message: 'General bounce', subType: 'General', type: 'Transient' },
      }),
    })
    mockDeliveryRow({
      to_addresses: ['customer@example.com'],
      cc_addresses: ['copy@example.com'],
      bcc_addresses: [],
    })
    rpcMock.mockResolvedValue({ data: 'delivery-1', error: null })

    const response = await deliveryRoute.handler(webhookRequest())

    expect(response.status).toBe(200)
    expect(rpcMock).toHaveBeenCalledWith(
      'apply_invoice_delivery_provider_event',
      expect.objectContaining({
        p_status: 'bounced',
        p_detail: 'General bounce Transient/General (reported for ***@other.se)',
        p_recipient_addresses: ['forward@other.se'],
      }),
    )
  })

  it('says so when a bounce names no recipient at all', async () => {
    verifyMock.mockReturnValue({
      type: 'email.bounced',
      created_at: '2026-07-24T08:00:00.000Z',
      data: baseData({
        to: [],
        bounce: { message: 'General bounce', subType: 'General', type: 'Transient' },
      }),
    })
    mockDeliveryRow({ to_addresses: ['customer@example.com'], cc_addresses: [], bcc_addresses: [] })
    rpcMock.mockResolvedValue({ data: 'delivery-1', error: null })

    await deliveryRoute.handler(webhookRequest())

    expect(rpcMock).toHaveBeenCalledWith(
      'apply_invoice_delivery_provider_event',
      expect.objectContaining({
        p_detail: 'General bounce Transient/General (reported without a recipient)',
        p_recipient_addresses: [],
      }),
    )
  })

  it('keeps the plain detail when the bounce is for a listed recipient', async () => {
    verifyMock.mockReturnValue({
      type: 'email.bounced',
      created_at: '2026-07-24T08:00:00.000Z',
      data: baseData({
        to: ['Copy@Example.com'],
        bounce: { message: 'Mailbox full', subType: 'MailboxFull', type: 'Transient' },
      }),
    })
    mockDeliveryRow({
      to_addresses: ['customer@example.com'],
      cc_addresses: ['copy@example.com'],
      bcc_addresses: [],
    })
    rpcMock.mockResolvedValue({ data: 'delivery-1', error: null })

    await deliveryRoute.handler(webhookRequest())

    expect(rpcMock).toHaveBeenCalledWith(
      'apply_invoice_delivery_provider_event',
      expect.objectContaining({ p_detail: 'Mailbox full Transient/MailboxFull' }),
    )
  })

  it('does not read the send for a delivered report', async () => {
    verifyMock.mockReturnValue({
      type: 'email.delivered',
      created_at: '2026-07-24T08:00:00.000Z',
      data: baseData({ to: ['forward@other.se'] }),
    })
    rpcMock.mockResolvedValue({ data: 'delivery-1', error: null })

    await deliveryRoute.handler(webhookRequest())

    expect(fromMock).not.toHaveBeenCalled()
    expect(rpcMock).toHaveBeenCalledWith(
      'apply_invoice_delivery_provider_event',
      expect.objectContaining({ p_status: 'delivered', p_detail: null }),
    )
  })

  it('still applies the bounce when the recipient read fails', async () => {
    verifyMock.mockReturnValue({
      type: 'email.bounced',
      created_at: '2026-07-24T08:00:00.000Z',
      data: baseData({
        to: ['forward@other.se'],
        bounce: { message: 'General bounce', subType: 'General', type: 'Transient' },
      }),
    })
    mockDeliveryRow(null, { message: 'connection reset' })
    rpcMock.mockResolvedValue({ data: 'delivery-1', error: null })

    const response = await deliveryRoute.handler(webhookRequest())

    expect(response.status).toBe(200)
    expect(rpcMock).toHaveBeenCalledWith(
      'apply_invoice_delivery_provider_event',
      expect.objectContaining({ p_detail: 'General bounce Transient/General' }),
    )
  })

  it('fails loudly on a database error so the provider retries', async () => {
    verifyMock.mockReturnValue({
      type: 'email.delivered',
      created_at: '2026-07-24T08:00:00.000Z',
      data: baseData(),
    })
    rpcMock.mockResolvedValue({ data: null, error: { message: 'connection reset' } })

    const response = await deliveryRoute.handler(webhookRequest())

    expect(response.status).toBe(500)
  })
})
