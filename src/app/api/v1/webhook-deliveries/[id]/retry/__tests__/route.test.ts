/**
 * Integration tests for POST /api/v1/webhook-deliveries/:id/retry.
 *
 * The route lives outside the /companies/{companyId}/ tree (deliveries
 * already carry their company_id; nesting would force callers to
 * round-trip company resolution from the delivery id). Tenancy is still
 * enforced: the route resolves the delivery's company_id, then verifies
 * the caller is a member of that company via company_members.
 *
 * Closes the Phase 6 PR-1 (#496) integration-test debt for the retry
 * route.
 */

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

beforeAll(() => {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error(`retry route tests require NODE_ENV=test`)
  }
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return {
    ...actual,
    validateApiKey: vi.fn(),
    createServiceClientNoCookies: vi.fn(),
  }
})

vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return { ...actual, createClient: vi.fn().mockReturnValue({}) }
})

vi.mock('@/lib/webhooks/url-guard', async () => {
  const actual = await vi.importActual<typeof import('@/lib/webhooks/url-guard')>(
    '@/lib/webhooks/url-guard',
  )
  return {
    ...actual,
    validateWebhookUrl: vi.fn(),
  }
})

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { validateWebhookUrl } from '@/lib/webhooks/url-guard'
import { POST as retryDelivery } from '../route'
import { createTableMockSupabase } from '@/tests/helpers'
import { createIdempotencyKeysFake } from '@/tests/idempotency-fake'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>
const mockUrlGuard = validateWebhookUrl as ReturnType<typeof vi.fn>

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const WEBHOOK_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const DELIVERY_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const NEW_DELIVERY_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const USER_ID = 'user-1'

function makeRequest(url: string, init?: RequestInit): Request {
  return new Request(url, {
    ...init,
    headers: {
      Authorization: 'Bearer test-fixture-not-a-real-key',
      ...(init?.headers ?? {}),
    },
  })
}

function idParams(id: string) {
  return { params: Promise.resolve({ id }) }
}

const DEAD_DELIVERY = {
  id: DELIVERY_ID,
  webhook_id: WEBHOOK_ID,
  company_id: COMPANY_ID,
  event_type: 'invoice.paid',
  payload: { invoice_id: 'inv_x' },
  previous_attributes: null,
  api_version: '2026-05-12',
  status: 'dead' as const,
}

const ACTIVE_WEBHOOK = {
  id: WEBHOOK_ID,
  webhook_url: 'https://example.com/hooks',
  active: true,
  disabled_at: null,
  verified_at: '2026-05-15T12:00:00Z',
  verification_grace_ends_at: null,
}

beforeEach(() => {
  vi.clearAllMocks()
  mockValidate.mockResolvedValue({
    userId: USER_ID,
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'CI key',
    scopes: ['webhooks:manage'],
    mode: 'live',
  })
  mockUrlGuard.mockResolvedValue({
    ok: true,
    hostname: 'example.com',
    resolvedAddresses: ['203.0.113.42'],
  })
})

describe('POST /api/v1/webhook-deliveries/:id/retry', () => {
  it('re-enqueues a dead delivery as a fresh pending row', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        webhook_deliveries: [
          { data: DEAD_DELIVERY, error: null }, // lookup
          { data: { id: NEW_DELIVERY_ID }, error: null }, // insert
        ],
        company_members: { data: { company_id: COMPANY_ID }, error: null },
        webhooks: { data: ACTIVE_WEBHOOK, error: null },
      }).supabase,
    )

    const res = await retryDelivery(
      makeRequest(`https://x.test/api/v1/webhook-deliveries/${DELIVERY_ID}/retry`, {
        method: 'POST',
      }),
      idParams(DELIVERY_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.webhook_delivery_id).toBe(NEW_DELIVERY_ID)
    expect(body.data.status).toBe('pending')
  })

  it('honours Idempotency-Key: a repeat answers the first retry and queues no second delivery', async () => {
    // The wrapper cannot replay here (no :companyId in the URL); the handler
    // does, keyed by the delivery's company once the company gate passed.
    const idempotency = createIdempotencyKeysFake()
    const mock = createTableMockSupabase({
      webhook_deliveries: [
        { data: DEAD_DELIVERY, error: null }, // first call: lookup
        { data: { id: NEW_DELIVERY_ID }, error: null }, // first call: insert
        { data: DEAD_DELIVERY, error: null }, // second call: lookup
      ],
      company_members: { data: { company_id: COMPANY_ID }, error: null },
      webhooks: { data: ACTIVE_WEBHOOK, error: null },
    })
    const tableFrom = mock.supabase.from
    mock.supabase.from = vi.fn((table: string) =>
      table === 'idempotency_keys' ? (idempotency.table() as never) : tableFrom(table),
    ) as typeof tableFrom
    ;(mock.supabase as unknown as { rpc: typeof idempotency.rpc }).rpc = idempotency.rpc
    mockServiceClient.mockReturnValue(mock.supabase)

    const call = () =>
      retryDelivery(
        makeRequest(`https://x.test/api/v1/webhook-deliveries/${DELIVERY_ID}/retry`, {
          method: 'POST',
          headers: { 'Idempotency-Key': 'retry-once' },
        }),
        idParams(DELIVERY_ID),
      )

    const first = await call()
    expect(first.status).toBe(200)
    const firstBody = await first.json()

    const second = await call()
    expect(second.status).toBe(200)
    expect(second.headers.get('Idempotent-Replayed')).toBe('true')
    expect((await second.json()).data.webhook_delivery_id).toBe(firstBody.data.webhook_delivery_id)

    expect(mock.payloads('webhook_deliveries', 'insert')).toHaveLength(1)
    expect(idempotency.rows).toHaveLength(1)
    expect(idempotency.rows[0]).toMatchObject({ company_id: COMPANY_ID, key: 'retry-once', scope: 'api_route' })
  })

  it('stores no refusal under the key: a retry after the delivery became retryable is judged again', async () => {
    const idempotency = createIdempotencyKeysFake()
    const mock = createTableMockSupabase({
      webhook_deliveries: [
        { data: { ...DEAD_DELIVERY, status: 'pending' }, error: null }, // first call: not retryable yet
        { data: DEAD_DELIVERY, error: null }, // second call: lookup
        { data: { id: NEW_DELIVERY_ID }, error: null }, // second call: insert
      ],
      company_members: { data: { company_id: COMPANY_ID }, error: null },
      webhooks: { data: ACTIVE_WEBHOOK, error: null },
    })
    const tableFrom = mock.supabase.from
    mock.supabase.from = vi.fn((table: string) =>
      table === 'idempotency_keys' ? (idempotency.table() as never) : tableFrom(table),
    ) as typeof tableFrom
    ;(mock.supabase as unknown as { rpc: typeof idempotency.rpc }).rpc = idempotency.rpc
    mockServiceClient.mockReturnValue(mock.supabase)

    const call = () =>
      retryDelivery(
        makeRequest(`https://x.test/api/v1/webhook-deliveries/${DELIVERY_ID}/retry`, {
          method: 'POST',
          headers: { 'Idempotency-Key': 'retry-later' },
        }),
        idParams(DELIVERY_ID),
      )

    expect((await call()).status).toBe(400)
    expect(idempotency.rows).toHaveLength(0)
    const second = await call()
    expect(second.status).toBe(200)
    expect(second.headers.get('Idempotent-Replayed')).toBeNull()
    expect(idempotency.rows[0]).toMatchObject({ key: 'retry-later', state: 'completed' })
  })

  it('requires payroll:read for salary_run.* / agi.* retries (elevated-scope gate)', async () => {
    // Caller has webhooks:manage but NOT payroll:read. Original create
    // would have rejected the subscription; retry must reject the
    // re-emission identically so a stripped-down key can't replay payroll
    // payloads to its receiver.
    mockValidate.mockResolvedValueOnce({
      userId: USER_ID,
      companyId: COMPANY_ID,
      apiKeyId: 'ak_1',
      apiKeyName: 'CI key',
      scopes: ['webhooks:manage'],
      mode: 'live',
    })
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        webhook_deliveries: {
          data: { ...DEAD_DELIVERY, event_type: 'salary_run.booked' },
          error: null,
        },
        company_members: { data: { company_id: COMPANY_ID }, error: null },
      }).supabase,
    )

    const res = await retryDelivery(
      makeRequest(`https://x.test/api/v1/webhook-deliveries/${DELIVERY_ID}/retry`, {
        method: 'POST',
      }),
      idParams(DELIVERY_ID),
    )

    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.error.code).toBe('INSUFFICIENT_SCOPE')
    expect(body.error.details.required_scope).toBe('payroll:read')
  })

  it.each([
    ['company_question.answered', 'agent:read'],
    ['pending_operation.approved', 'pending_operations:read'],
  ])('requires the scope create does to retry %s: %s', async (eventType, scope) => {
    // The default key holds webhooks:manage only.
    const mock = createTableMockSupabase({
      webhook_deliveries: { data: { ...DEAD_DELIVERY, event_type: eventType }, error: null },
      company_members: { data: { company_id: COMPANY_ID }, error: null },
    })
    mockServiceClient.mockReturnValue(mock.supabase)

    const res = await retryDelivery(
      makeRequest(`https://x.test/api/v1/webhook-deliveries/${DELIVERY_ID}/retry`, {
        method: 'POST',
      }),
      idParams(DELIVERY_ID),
    )

    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.error.code).toBe('INSUFFICIENT_SCOPE')
    expect(body.error.details.required_scope).toBe(scope)
    expect(mock.findCalls('webhook_deliveries', 'insert')).toEqual([])
  })

  it('retries a company_question.* delivery for a key holding agent:read', async () => {
    mockValidate.mockResolvedValueOnce({
      userId: USER_ID,
      companyId: COMPANY_ID,
      apiKeyId: 'ak_1',
      apiKeyName: 'CI key',
      scopes: ['webhooks:manage', 'agent:read'],
      mode: 'live',
    })
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        webhook_deliveries: [
          { data: { ...DEAD_DELIVERY, event_type: 'company_question.filed' }, error: null }, // lookup
          { data: { id: NEW_DELIVERY_ID }, error: null }, // insert
        ],
        company_members: { data: { company_id: COMPANY_ID }, error: null },
        webhooks: { data: ACTIVE_WEBHOOK, error: null },
      }).supabase,
    )

    const res = await retryDelivery(
      makeRequest(`https://x.test/api/v1/webhook-deliveries/${DELIVERY_ID}/retry`, {
        method: 'POST',
      }),
      idParams(DELIVERY_ID),
    )

    expect(res.status).toBe(200)
    expect((await res.json()).data.webhook_delivery_id).toBe(NEW_DELIVERY_ID)
  })

  it('refuses to retry a live delivery (pending/in_flight/failed)', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        webhook_deliveries: { data: { ...DEAD_DELIVERY, status: 'failed' }, error: null },
        company_members: { data: { company_id: COMPANY_ID }, error: null },
      }).supabase,
    )

    const res = await retryDelivery(
      makeRequest(`https://x.test/api/v1/webhook-deliveries/${DELIVERY_ID}/retry`, {
        method: 'POST',
      }),
      idParams(DELIVERY_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(body.error.details.message).toMatch(/dead or delivered/i)
  })

  it('does not send again a delivery whose personal details have left its payload, and enqueues nothing', async () => {
    const { supabase: client, calls } = createTableMockSupabase({
      webhook_deliveries: [
        {
          data: {
            ...DEAD_DELIVERY,
            status: 'delivered',
            payload: { invoice: { id: 'inv_x', customer: { name: null, email: null } } },
            personal_details_removed_at: '2026-06-15T02:00:00Z',
          },
          error: null,
        },
        { data: { id: NEW_DELIVERY_ID }, error: null },
      ],
      company_members: { data: { company_id: COMPANY_ID }, error: null },
      webhooks: { data: ACTIVE_WEBHOOK, error: null },
    })
    mockServiceClient.mockReturnValue(client)

    const res = await retryDelivery(
      makeRequest(`https://x.test/api/v1/webhook-deliveries/${DELIVERY_ID}/retry`, {
        method: 'POST',
      }),
      idParams(DELIVERY_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(body.error.details).toMatchObject({ field: 'created_at' })
    expect(body.error.details.message).toMatch(/30 days/)
    // The lookup reads the marker: a mock answers any select, so name it.
    const lookup = calls.find((c) => c.table === 'webhook_deliveries' && c.method === 'select')
    expect(String(lookup?.args[0])).toContain('personal_details_removed_at')
    // Only the lookup ran: no insert, no webhook read.
    expect(client.from.mock.calls.filter(([t]) => t === 'webhook_deliveries')).toHaveLength(1)
    expect(client.from).not.toHaveBeenCalledWith('webhooks')
  })

  it('returns 404 NOT_FOUND when the caller is not a member of the delivery company', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        webhook_deliveries: { data: DEAD_DELIVERY, error: null },
        // Non-member → 404, not 403, so we don't leak delivery existence.
        company_members: { data: null, error: null },
      }).supabase,
    )

    const res = await retryDelivery(
      makeRequest(`https://x.test/api/v1/webhook-deliveries/${DELIVERY_ID}/retry`, {
        method: 'POST',
      }),
      idParams(DELIVERY_ID),
    )

    expect(res.status).toBe(404)
  })

  it('refuses to retry against a disabled webhook', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        webhook_deliveries: { data: DEAD_DELIVERY, error: null },
        company_members: { data: { company_id: COMPANY_ID }, error: null },
        webhooks: {
          data: { ...ACTIVE_WEBHOOK, active: false, disabled_at: '2026-05-15T11:00:00Z' },
          error: null,
        },
      }).supabase,
    )

    const res = await retryDelivery(
      makeRequest(`https://x.test/api/v1/webhook-deliveries/${DELIVERY_ID}/retry`, {
        method: 'POST',
      }),
      idParams(DELIVERY_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
  })

  it('refuses to retry when the webhook URL fails the SSRF re-check', async () => {
    mockUrlGuard.mockResolvedValueOnce({
      ok: false,
      reason: 'private_address',
      detail: '10.0.0.1 is private',
    })
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        webhook_deliveries: { data: DEAD_DELIVERY, error: null },
        company_members: { data: { company_id: COMPANY_ID }, error: null },
        webhooks: { data: ACTIVE_WEBHOOK, error: null },
      }).supabase,
    )

    const res = await retryDelivery(
      makeRequest(`https://x.test/api/v1/webhook-deliveries/${DELIVERY_ID}/retry`, {
        method: 'POST',
      }),
      idParams(DELIVERY_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(body.error.details.reason).toBe('private_address')
  })

  it('returns 404 NOT_FOUND when the delivery does not exist', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        webhook_deliveries: { data: null, error: null },
      }).supabase,
    )

    const res = await retryDelivery(
      makeRequest(`https://x.test/api/v1/webhook-deliveries/${DELIVERY_ID}/retry`, {
        method: 'POST',
      }),
      idParams(DELIVERY_ID),
    )

    expect(res.status).toBe(404)
  })

  it('returns 404 NOT_FOUND when the original webhook has been deleted', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        webhook_deliveries: { data: DEAD_DELIVERY, error: null },
        company_members: { data: { company_id: COMPANY_ID }, error: null },
        webhooks: { data: null, error: null }, // webhook deleted between dead and retry
      }).supabase,
    )

    const res = await retryDelivery(
      makeRequest(`https://x.test/api/v1/webhook-deliveries/${DELIVERY_ID}/retry`, {
        method: 'POST',
      }),
      idParams(DELIVERY_ID),
    )

    expect(res.status).toBe(404)
  })
})

describe('POST /api/v1/webhook-deliveries/:id/retry: per-key company access', () => {
  // The URL carries no companyId, so the company comes from the delivery row.
  // A key's company allowlist and per-company read-only access must hold here
  // exactly as they do on /companies/{companyId}/... routes.
  const OTHER_COMPANY_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'

  function keyWith(extra: Record<string, unknown>) {
    mockValidate.mockResolvedValue({
      userId: USER_ID,
      companyId: OTHER_COMPANY_ID,
      apiKeyId: 'ak_1',
      apiKeyName: 'CI key',
      scopes: ['webhooks:manage'],
      mode: 'live',
      ...extra,
    })
  }

  function happySupabase(role = 'owner') {
    const client = createTableMockSupabase({
      webhook_deliveries: [
        { data: DEAD_DELIVERY, error: null }, // lookup
        { data: { id: NEW_DELIVERY_ID }, error: null }, // insert
      ],
      company_members: { data: { company_id: COMPANY_ID, role }, error: null },
      webhooks: { data: ACTIVE_WEBHOOK, error: null },
    }).supabase
    mockServiceClient.mockReturnValue(client)
    return client
  }

  function retry() {
    return retryDelivery(
      makeRequest(`https://x.test/api/v1/webhook-deliveries/${DELIVERY_ID}/retry`, { method: 'POST' }),
      idParams(DELIVERY_ID),
    )
  }

  function deliveryTableCalls(client: ReturnType<typeof createTableMockSupabase>['supabase']): number {
    return client.from.mock.calls.filter(([t]) => t === 'webhook_deliveries').length
  }

  it('answers 404 NOT_FOUND for a delivery of a member company outside the key allowlist, and enqueues nothing', async () => {
    keyWith({ allowedCompanyIds: [OTHER_COMPANY_ID], readOnlyCompanyIds: null })
    const client = happySupabase()

    const res = await retry()

    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.error.code).toBe('NOT_FOUND')
    // Indistinguishable from an unknown delivery id: the delivery's company
    // is not named to a key that cannot reach it.
    expect(JSON.stringify(body.error.details ?? {})).not.toContain(COMPANY_ID)
    // Only the lookup ran: no insert, no webhook read.
    expect(deliveryTableCalls(client)).toBe(1)
    expect(client.from).not.toHaveBeenCalledWith('webhooks')
  })

  it('retries a delivery of a company inside the key allowlist (case-insensitive)', async () => {
    keyWith({ allowedCompanyIds: [OTHER_COMPANY_ID, COMPANY_ID.toUpperCase()], readOnlyCompanyIds: null })
    const client = happySupabase()

    const res = await retry()

    expect(res.status).toBe(200)
    expect((await res.json()).data.webhook_delivery_id).toBe(NEW_DELIVERY_ID)
    expect(deliveryTableCalls(client)).toBe(2)
  })

  it('retries for a key without an allowlist (every membership reachable)', async () => {
    keyWith({ allowedCompanyIds: null, readOnlyCompanyIds: null })
    happySupabase()

    const res = await retry()

    expect(res.status).toBe(200)
  })

  it('refuses a key with read-only access to the delivery company with 403 CONNECTION_READ_ONLY', async () => {
    keyWith({ allowedCompanyIds: [COMPANY_ID], readOnlyCompanyIds: [COMPANY_ID] })
    const client = happySupabase()

    const res = await retry()

    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.error.code).toBe('FORBIDDEN')
    expect(body.error.details.code).toBe('CONNECTION_READ_ONLY')
    expect(deliveryTableCalls(client)).toBe(1)
  })

  it('refuses a viewer membership with 403 ROLE_READ_ONLY', async () => {
    keyWith({ allowedCompanyIds: null, readOnlyCompanyIds: null })
    const client = happySupabase('viewer')

    const res = await retry()

    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.error.code).toBe('FORBIDDEN')
    expect(body.error.details.code).toBe('ROLE_READ_ONLY')
    expect(deliveryTableCalls(client)).toBe(1)
  })

  it('returns 401 without a bearer token', async () => {
    const res = await retryDelivery(
      new Request(`https://x.test/api/v1/webhook-deliveries/${DELIVERY_ID}/retry`, { method: 'POST' }),
      idParams(DELIVERY_ID),
    )
    expect(res.status).toBe(401)
  })
})
