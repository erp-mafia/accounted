/**
 * The company side of Peppol through the v1 door of the operation registry
 * (src/lib/operations/peppol.ts):
 *   GET  /api/v1/companies/:companyId/peppol/registration    (peppol.get-registration)
 *   POST /api/v1/companies/:companyId/peppol/registration    (peppol.register)
 *   POST /api/v1/companies/:companyId/peppol/access-request  (peppol.request-access)
 *
 * The rules are the service's (lib/invoices/peppol-settings-service.ts):
 * owner/admin for registering, access before receiving, the personnummer
 * refusal, the access point contacted on commit only, and the plan rule
 * (lib/invoices/peppol-plan-rule.ts) applied on commit only: a paying company
 * has Peppol at once, one on the seeded trial is told it needs a paid plan.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerPeppolTransport, type PeppolTransport } from '@/lib/invoices/peppol-transport'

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
// The v1 door never reaches for a cookie-bound client. Registering and the
// access request take their own service-role client on every door (they also
// run as the person when approved under Att göra): here the same mock.
vi.mock('@/lib/supabase/server', async () => {
  const keys = await import('@/lib/auth/api-keys')
  return {
    createClient: vi.fn(() => { throw new Error('no session client on the v1 door') }),
    createServiceClient: vi.fn(() => keys.createServiceClientNoCookies()),
  }
})
const sendEmailMock = vi.fn()
vi.mock('@/lib/email/service', () => ({
  getEmailService: () => ({ sendEmail: (...a: unknown[]) => sendEmailMock(...a), isConfigured: () => true }),
}))

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { GET as registrationGet, POST as registrationPost } from '../registration/route'
import { POST as accessRequestPost } from '../access-request/route'
import { isIdempotencyClaim } from '@/tests/helpers'
import { peppolRegister, peppolRequestAccess } from '@/lib/operations/peppol'
import { createLogger } from '@/lib/logger'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

interface Resp {
  data?: unknown
  error?: unknown
  count?: number
}

/** Per-table queue mock (the last entry repeats); every (table, method, args) is recorded. */
function makeClient(byTable: Record<string, Resp | Resp[]>) {
  const queues = new Map<string, Resp[]>()
  for (const [t, val] of Object.entries(byTable)) queues.set(t, Array.isArray(val) ? [...val] : [val])
  const calls: Array<{ table: string; method: string; args: unknown[] }> = []
  const buildChain = (key: string): unknown =>
    new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === 'then') {
            return (resolve: (v: unknown) => void) => {
              const q = queues.get(key)
              resolve(q && q.length > 1 ? q.shift()! : (q?.[0] ?? { data: null, error: null }))
            }
          }
          return (...args: unknown[]) => {
            calls.push({ table: key, method: String(prop), args })
            return buildChain(key)
          }
        },
      },
    )
  const rpc = vi.fn((fn: string, ...args: unknown[]) => {
    calls.push({ table: 'rpc', method: fn, args })
    return buildChain(`rpc:${fn}`)
  })
  return { calls, from: vi.fn((table: string) => buildChain(table)), rpc }
}

const WRITES = new Set(['insert', 'update', 'upsert', 'delete'])
/** withApiV1's own bookkeeping (the idempotency cache) is not the operation's. */
const DOOR_TABLES = new Set(['idempotency_keys', 'company_members'])
const wrote = (client: ReturnType<typeof makeClient>) =>
  client.calls.some((c) => (!DOOR_TABLES.has(c.table) && WRITES.has(c.method)) || (c.table === 'rpc' && !isIdempotencyClaim(c)))

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const REG_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const BASE = `https://x.test/api/v1/companies/${COMPANY_ID}/peppol`
const role = (r: string) => ({ data: { company_id: COMPANY_ID, role: r }, error: null })

const SETTINGS = {
  data: { org_number: '559538-6219', company_name: 'Arcim Technology AB', vat_number: 'SE559538621901', city: 'Stockholm', country: 'SE', is_sandbox: false },
  error: null,
}
const GRANT = { company_id: COMPANY_ID, status: 'enabled', max_sends: 50, receive_enabled: true }
const registeredRow = {
  id: REG_ID,
  company_id: COMPANY_ID,
  user_id: 'user-1',
  provider: 'test-ap',
  provider_account_reference: 'SE5595386219',
  participant_scheme: '0007',
  participant_identifier: '5595386219',
  status: 'registered',
  business_card: {},
  document_types: [],
  registered_at: '2026-09-26T10:00:00.000Z',
  deregistered_at: null,
  last_error: 'raw provider prose',
  last_error_code: null,
  created_at: '2026-09-26T09:59:00.000Z',
  updated_at: '2026-09-26T10:00:00.000Z',
}

function makeTransport(overrides: Partial<PeppolTransport> = {}): PeppolTransport {
  return {
    provider: 'test-ap',
    tenantId: 'test-ap-account',
    lookupRecipient: vi.fn(),
    submit: vi.fn(),
    verifyWebhook: vi.fn(),
    retrieveEvidence: vi.fn(),
    registerRecipient: vi.fn().mockResolvedValue({
      status: 'registered',
      participant: { scheme: '0007', identifier: '5595386219' },
      providerAccountReference: 'SE5595386219',
      raw: {},
    }),
    unregisterRecipient: vi.fn(),
    ...overrides,
  }
}

function request(url: string, init: RequestInit = {}): Request {
  return new Request(url, {
    ...init,
    headers: {
      Authorization: 'Bearer test-fixture-not-a-real-key',
      'Idempotency-Key': crypto.randomUUID(),
      'Content-Type': 'application/json',
      ...((init.headers as Record<string, string>) ?? {}),
    },
  })
}

const params = { params: Promise.resolve({ companyId: COMPANY_ID }) }

let unregister: (() => void) | null = null
let transport: PeppolTransport

beforeEach(() => {
  vi.clearAllMocks()
  process.env.PEPPOL_TRANSPORT_PROVIDER = 'test-ap'
  delete process.env.PEPPOL_RECEIVING_MAX_REGISTRATIONS
  transport = makeTransport()
  unregister = registerPeppolTransport(transport)
  sendEmailMock.mockResolvedValue({ success: true })
  mockValidate.mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'CI key',
    scopes: ['companies:read', 'companies:write'],
    mode: 'live',
  })
})

afterEach(() => {
  unregister?.()
  unregister = null
  delete process.env.PEPPOL_TRANSPORT_PROVIDER
})

// ---------------------------------------------------------------------------

describe('GET /api/v1/companies/:companyId/peppol/registration', () => {
  const get = () => registrationGet(request(`${BASE}/registration`), params)

  it('401 when the API key is rejected', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    mockServiceClient.mockReturnValue(makeClient({}))
    expect((await get()).status).toBe(401)
  })

  it('403 without companies:read', async () => {
    mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, scopes: ['invoices:read'], mode: 'live' })
    mockServiceClient.mockReturnValue(makeClient({ company_members: role('member') }))
    expect((await get()).status).toBe(403)
  })

  it('answers the grant, eligibility and the registration with a qualified id and no raw provider text', async () => {
    mockServiceClient.mockReturnValue(makeClient({
      company_members: role('member'),
      peppol_registrations: { data: [registeredRow], error: null },
      company_settings: SETTINGS,
      peppol_access: { data: GRANT, error: null },
      // This month's sends: stamped, then unstamped.
      peppol_deliveries: [{ data: null, error: null, count: 2 }, { data: null, error: null, count: 0 }],
    }))
    const res = await get()
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data).toMatchObject({
      transport: { available: true, provider: 'test-ap', reason: null },
      receiving_supported: true,
      access: { status: 'enabled', receive_enabled: true, sent_count: 2 },
      participant: { ok: true, code: null },
      registration: { registration_id: REG_ID, status: 'registered', can_retry: false, stale_pending: false },
    })
    expect(body.data.registration.id).toBeUndefined()
    expect(body.data.registration.last_error).toBeUndefined()
  })

  it('tells a personnummer-based sole trader up front that it needs its own GLN and cannot be registered', async () => {
    mockServiceClient.mockReturnValue(makeClient({
      company_members: role('member'),
      peppol_registrations: { data: [], error: null },
      company_settings: { data: { org_number: '800101-1231', company_name: 'Firma', vat_number: null, city: null, country: 'SE' }, error: null },
    }))
    const body = await (await get()).json()
    expect(body.data.participant).toEqual({ ok: false, code: 'PEPPOL_SENDER_GLN_REQUIRED' })
    expect(body.data.receiving_participant).toEqual({ ok: false, code: 'PEPPOL_REGISTRATION_PERSONAL_NUMBER' })
    expect(body.data.registration).toBeNull()
  })

  it('lets a sole trader with its own GLN send, never receive', async () => {
    mockServiceClient.mockReturnValue(makeClient({
      company_members: role('member'),
      peppol_registrations: { data: [], error: null },
      company_settings: { data: { org_number: '800101-1231', company_name: 'Firma', vat_number: null, city: null, country: 'SE', entity_type: 'enskild_firma', peppol_gln: '7300010000001' }, error: null },
    }))
    const body = await (await get()).json()
    expect(body.data.participant).toEqual({ ok: true, code: null })
    expect(body.data.receiving_participant).toEqual({ ok: false, code: 'PEPPOL_REGISTRATION_PERSONAL_NUMBER' })
  })
})

// ---------------------------------------------------------------------------

describe('POST /api/v1/companies/:companyId/peppol/registration', () => {
  const post = (query = '') => registrationPost(request(`${BASE}/registration${query}`, { method: 'POST' }), params)

  function ownerClient(overrides: Record<string, Resp | Resp[]> = {}) {
    return makeClient({
      company_members: role('owner'),
      company_settings: SETTINGS,
      peppol_access: { data: GRANT, error: null },
      peppol_registrations: [
        { data: [], error: null },                    // no registration yet
        { data: { id: REG_ID }, error: null },        // insert pending
        { data: registeredRow, error: null },         // finalize
      ],
      ...overrides,
    })
  }

  it('401 when the API key is rejected', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    mockServiceClient.mockReturnValue(makeClient({}))
    expect((await post()).status).toBe(401)
  })

  it('403 without companies:write', async () => {
    mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, scopes: ['companies:read'], mode: 'live' })
    mockServiceClient.mockReturnValue(makeClient({ company_members: role('owner') }))
    expect((await post()).status).toBe(403)
  })

  it('403 FORBIDDEN for a plain member, on a dry run too, before anything else is read', async () => {
    for (const query of ['', '?dry_run=true']) {
      const client = ownerClient({ company_members: role('member') })
      mockServiceClient.mockReturnValue(client)
      const res = await post(query)
      expect(res.status).toBe(403)
      expect((await res.json()).error.code).toBe('FORBIDDEN')
      expect(client.from).not.toHaveBeenCalledWith('peppol_access')
      expect(wrote(client)).toBe(false)
    }
    expect(transport.registerRecipient).not.toHaveBeenCalled()
  })

  it('403 PEPPOL_ACCESS_REQUIRED without the operators\' grant', async () => {
    mockServiceClient.mockReturnValue(ownerClient({ peppol_access: { data: null, error: null } }))
    const res = await post()
    expect(res.status).toBe(403)
    expect((await res.json()).error.code).toBe('PEPPOL_ACCESS_REQUIRED')
  })

  it('a send-only company chooses receiving itself: the choice is recorded and the id published', async () => {
    const client = ownerClient({
      peppol_access: [
        { data: { ...GRANT, receive_enabled: false }, error: null },  // send-only access
        { data: [{ company_id: COMPANY_ID }], error: null },          // the choice recorded
      ],
    })
    mockServiceClient.mockReturnValue(client)
    const res = await post()
    expect(res.status).toBe(201)
    expect(client.calls).toContainEqual({ table: 'peppol_access', method: 'update', args: [{ receive_enabled: true }] })
    expect(transport.registerRecipient).toHaveBeenCalledTimes(1)
  })

  it('publishes nothing when access was paused between the read and the choice', async () => {
    const client = ownerClient({
      peppol_access: [
        { data: { ...GRANT, receive_enabled: false }, error: null },
        { data: [], error: null },                                    // the guarded update matched nothing
      ],
    })
    mockServiceClient.mockReturnValue(client)
    const res = await post()
    expect(res.status).toBe(403)
    expect((await res.json()).error.code).toBe('PEPPOL_ACCESS_REQUIRED')
    expect(transport.registerRecipient).not.toHaveBeenCalled()
  })

  it('answers a failed company settings read as a failure, not as settings missing, and publishes nothing', async () => {
    const client = ownerClient({ company_settings: { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } } })
    mockServiceClient.mockReturnValue(client)
    const res = await post()
    const body = await res.json()
    expect(body.error.code).not.toBe('INVOICE_SEND_COMPANY_SETTINGS_MISSING')
    expect(res.status).toBeGreaterThanOrEqual(500)
    expect(transport.registerRecipient).not.toHaveBeenCalled()
    expect(wrote(client)).toBe(false)
  })

  it('422 PEPPOL_REGISTRATION_PERSONAL_NUMBER for a personnummer, on the dry run already', async () => {
    const client = ownerClient({ company_settings: { data: { org_number: '800101-1234', company_name: 'Firma', country: 'SE' }, error: null } })
    mockServiceClient.mockReturnValue(client)
    const res = await post('?dry_run=true')
    expect(res.status).toBe(422)
    expect((await res.json()).error.code).toBe('PEPPOL_REGISTRATION_PERSONAL_NUMBER')
    expect(wrote(client)).toBe(false)
  })

  it('409 PEPPOL_REGISTRATION_CAP_REACHED on the dry run when every receiving slot is taken', async () => {
    process.env.PEPPOL_RECEIVING_MAX_REGISTRATIONS = '10'
    try {
      mockServiceClient.mockReturnValue(ownerClient({
        peppol_registrations: [{ data: [], error: null }, { data: null, error: null, count: 10 }],
      }))
      const res = await post('?dry_run=true')
      expect(res.status).toBe(409)
      expect((await res.json()).error.code).toBe('PEPPOL_REGISTRATION_CAP_REACHED')
    } finally {
      delete process.env.PEPPOL_RECEIVING_MAX_REGISTRATIONS
    }
  })

  it('a dry run previews the participant id and contacts no network, writing nothing', async () => {
    const client = ownerClient()
    mockServiceClient.mockReturnValue(client)
    const res = await post('?dry_run=true')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.preview).toMatchObject({
      participant_id: '0007:5595386219',
      action: 'register',
      network_call: 'on_commit',
    })
    expect(transport.registerRecipient).not.toHaveBeenCalled()
    expect(wrote(client)).toBe(false)
  })

  it('publishes the participant id for an owner and answers 201 with the registration', async () => {
    const client = ownerClient()
    mockServiceClient.mockReturnValue(client)
    const res = await post()
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.data.registration).toMatchObject({ registration_id: REG_ID, status: 'registered', participant_identifier: '5595386219' })
    expect(transport.registerRecipient).toHaveBeenCalledWith(expect.objectContaining({
      participant: { scheme: '0007', identifier: '5595386219' },
      tenantReference: COMPANY_ID,
    }))
  })

  it('an admin may register too', async () => {
    mockServiceClient.mockReturnValue(ownerClient({ company_members: role('admin') }))
    expect((await post()).status).toBe(201)
  })

  it('approved under Att göra (the operation run as the person) records the choice and registers through service role', async () => {
    // The person's JWT reads peppol_access but may not write it, nor
    // peppol_registrations: the old "permission denied for table peppol_access".
    const refused = { data: null, error: { message: 'permission denied for table peppol_access', code: '42501' } }
    const session = ownerClient({
      peppol_access: [{ data: { ...GRANT, receive_enabled: false }, error: null }, refused],
      peppol_registrations: refused,
    })
    const service = ownerClient({
      peppol_access: [
        { data: { ...GRANT, receive_enabled: false }, error: null },
        { data: [{ company_id: COMPANY_ID }], error: null },
      ],
    })
    mockServiceClient.mockReturnValue(service)
    const outcome = await peppolRegister.run(
      { supabase: session as never, companyId: COMPANY_ID, userId: 'user-1', log: createLogger('test'), pendingOperationId: 'op-1' },
      {},
      { dryRun: false },
    )
    expect(outcome).toMatchObject({ ok: true, data: { registration: { registration_id: REG_ID, status: 'registered' } } })
    expect(session.calls.filter((c) => (c.table === 'peppol_access' || c.table === 'peppol_registrations') && WRITES.has(c.method))).toEqual([])
    expect(service.calls).toContainEqual({ table: 'peppol_access', method: 'update', args: [{ receive_enabled: true }] })
    expect(transport.registerRecipient).toHaveBeenCalledTimes(1)
  })
})

// ---------------------------------------------------------------------------

describe('POST /api/v1/companies/:companyId/peppol/access-request', () => {
  const post = (body: unknown = {}, query = '') =>
    accessRequestPost(request(`${BASE}/access-request${query}`, { method: 'POST', body: JSON.stringify(body) }), params)

  const requestedRow = { company_id: COMPANY_ID, status: 'requested', max_sends: null, receive_enabled: true, requested_at: '2026-09-26T10:00:00.000Z' }
  // Part of the plan: the add-on cases use ADDON_RULE_ROW.
  const RULE_ROW = { company_id: COMPANY_ID, status: 'requested', max_sends: null, receive_enabled: true, request_note: null, enabled_at: null, included_in_plan: true }
  const ADDON_RULE_ROW = { ...RULE_ROW, included_in_plan: false }
  const ENABLED_ROW = { ...requestedRow, status: 'enabled', max_sends: 10, enabled_at: '2026-09-26T10:00:01.000Z', enabled_by: 'automatic: paid plan' }
  const PARTICIPANT = { company_id: COMPANY_ID, ...SETTINGS.data, entity_type: 'aktiebolag' }
  const STRIPE_GRANT = { company_id: COMPANY_ID, team_id: null, expires_at: null, source: 'stripe' }
  // The seeded 30-day trial: unexpired, but it does not open Peppol.
  const TRIAL_GRANT = { company_id: COMPANY_ID, team_id: null, expires_at: '2999-01-01T00:00:00.000Z', source: 'trial' }

  it('401 when the API key is rejected', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    mockServiceClient.mockReturnValue(makeClient({}))
    expect((await post()).status).toBe(401)
  })

  it('403 without companies:write', async () => {
    mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, scopes: ['companies:read'], mode: 'live' })
    mockServiceClient.mockReturnValue(makeClient({ company_members: role('member') }))
    expect((await post()).status).toBe(403)
  })

  it('400 VALIDATION_ERROR for a note over 1800 characters or an unknown type', async () => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: role('member') }))
    expect((await post({ note: 'x'.repeat(1801) })).status).toBe(400)
    expect((await post({ wants_receiving: 'yes' })).status).toBe(400)
  })

  it('409 PEPPOL_ACCESS_ALREADY_ENABLED for a company that has access, on the dry run too', async () => {
    for (const query of ['', '?dry_run=true']) {
      const client = makeClient({
        company_members: role('member'),
        company_settings: SETTINGS,
        peppol_access: { data: GRANT, error: null },
      })
      mockServiceClient.mockReturnValue(client)
      const res = await post({}, query)
      expect(res.status).toBe(409)
      expect((await res.json()).error.code).toBe('PEPPOL_ACCESS_ALREADY_ENABLED')
      expect(wrote(client)).toBe(false)
    }
  })

  it('422 PEPPOL_SENDER_GLN_REQUIRED for a sole trader without its own GLN, on the dry run too, recording nothing', async () => {
    for (const query of ['', '?dry_run=true']) {
      const client = makeClient({
        company_members: role('owner'),
        company_settings: { data: { org_number: '800101-1231', company_name: 'Firma', country: 'SE', entity_type: 'enskild_firma', is_sandbox: false }, error: null },
        peppol_access: { data: null, error: null },
      })
      mockServiceClient.mockReturnValue(client)
      const res = await post({ wants_receiving: true }, query)
      expect(res.status).toBe(422)
      expect((await res.json()).error.code).toBe('PEPPOL_SENDER_GLN_REQUIRED')
      expect(wrote(client)).toBe(false)
      expect(sendEmailMock).not.toHaveBeenCalled()
    }
  })

  it('422 PEPPOL_REGISTRATION_PERSONAL_NUMBER when a sole trader with a GLN asks to receive, recording nothing', async () => {
    const client = makeClient({
      company_members: role('owner'),
      company_settings: { data: { org_number: '800101-1231', company_name: 'Firma', country: 'SE', entity_type: 'enskild_firma', peppol_gln: '7300010000001', is_sandbox: false }, error: null },
      peppol_access: { data: null, error: null },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await post({ wants_receiving: true })
    expect(res.status).toBe(422)
    expect((await res.json()).error.code).toBe('PEPPOL_REGISTRATION_PERSONAL_NUMBER')
    expect(wrote(client)).toBe(false)
  })

  it('a dry run records nothing, mails nobody and says whether Peppol would switch on', async () => {
    const client = makeClient({
      company_members: role('owner'),
      company_settings: SETTINGS,
      peppol_access: { data: null, error: null },
      companies: { data: [{ id: COMPANY_ID, team_id: null }], error: null },
      capability_grants: { data: [TRIAL_GRANT], error: null },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await post({ wants_receiving: true }, '?dry_run=true')
    expect(res.status).toBe(200)
    expect((await res.json()).data.preview).toMatchObject({
      current_status: 'none',
      would_create_request: true,
      wants_receiving: true,
      switches_on_now: false,
      plan_required: true,
    })
    expect(sendEmailMock).not.toHaveBeenCalled()
    expect(wrote(client)).toBe(false)
  })

  it('switches Peppol on at once for a paying company, receiving as it chose, and mails nobody', async () => {
    const client = makeClient({
      company_members: role('owner'),
      company_settings: [SETTINGS, SETTINGS, { data: [PARTICIPANT], error: null }],
      peppol_access: [
        { data: null, error: null },                  // no row yet
        { data: requestedRow, error: null },          // upsert
        { data: [RULE_ROW], error: null },            // the plan rule reads the open row
        { data: [{ company_id: COMPANY_ID }], error: null }, // switched on
        { data: ENABLED_ROW, error: null },           // summary
      ],
      companies: { data: [{ id: COMPANY_ID, team_id: null }], error: null },
      capability_grants: { data: [STRIPE_GRANT], error: null },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await post({ wants_receiving: true, note: 'Vi fakturerar kommuner.' })
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.data).toMatchObject({
      created: true,
      plan_required: false,
      access: { status: 'enabled', send_enabled: true, receive_enabled: true, max_sends: 10 },
    })
    expect(client.calls).toContainEqual(expect.objectContaining({ table: 'peppol_access', method: 'upsert' }))
    const enable = client.calls.find((c) => c.table === 'peppol_access' && c.method === 'update')
    expect(enable?.args[0]).toMatchObject({ status: 'enabled', enabled_by: 'automatic: paid plan', max_sends: 10, receive_enabled: true })
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('approved under Att göra (the operation run as the person) records the request and switches Peppol on through service role', async () => {
    // The person's JWT reads peppol_access but may not write it: approved
    // from the dashboard's Att göra the request answered "Failed to request
    // Peppol access: permission denied for table peppol_access".
    const refused = { data: null, error: { message: 'permission denied for table peppol_access', code: '42501' } }
    const session = makeClient({
      company_members: role('owner'),
      company_settings: SETTINGS,
      peppol_access: refused,
    })
    const service = makeClient({
      company_settings: { data: [PARTICIPANT], error: null },
      peppol_access: [
        { data: null, error: null },
        { data: { ...requestedRow, receive_enabled: false }, error: null },
        { data: [{ ...RULE_ROW, receive_enabled: false }], error: null },
        { data: [{ company_id: COMPANY_ID }], error: null },
        { data: { ...ENABLED_ROW, receive_enabled: false }, error: null },
      ],
      companies: { data: [{ id: COMPANY_ID, team_id: null }], error: null },
      capability_grants: { data: [STRIPE_GRANT], error: null },
    })
    mockServiceClient.mockReturnValue(service)
    const outcome = await peppolRequestAccess.run(
      { supabase: session as never, companyId: COMPANY_ID, userId: 'user-1', log: createLogger('test'), pendingOperationId: 'op-1' },
      { wants_receiving: false },
      { dryRun: false },
    )
    expect(outcome).toMatchObject({ ok: true, data: { created: true, plan_required: false, access: { status: 'enabled', send_enabled: true } } })
    expect(session.calls.filter((c) => c.table === 'peppol_access' && WRITES.has(c.method))).toEqual([])
    expect(service.calls).toContainEqual(expect.objectContaining({ table: 'peppol_access', method: 'upsert' }))
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('orders the add-on for a paying company whose Peppol is not part of its plan, and asks support to open it', async () => {
    const newRow = { ...requestedRow, included_in_plan: false }
    const client = makeClient({
      company_members: role('owner'),
      company_settings: [SETTINGS, SETTINGS, { data: [PARTICIPANT], error: null }],
      peppol_access: [
        { data: null, error: null },                  // no row yet
        { data: newRow, error: null },                // upsert
        { data: [ADDON_RULE_ROW], error: null },      // the plan rule reads the open row
        { data: newRow, error: null },                // summary
      ],
      companies: { data: [{ id: COMPANY_ID, team_id: null }], error: null },
      capability_grants: { data: [STRIPE_GRANT], error: null },
      usage_consents: { data: [], error: null },
      usage_requests: [
        { data: [], error: null },                    // no open request today
        { data: { id: 'request-1', created_at: '2026-12-07T10:00:00.000Z' }, error: null },
      ],
      profiles: { data: { email: 'owner@example.test' }, error: null },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await post({ wants_receiving: true })
    expect(res.status).toBe(201)
    expect((await res.json()).data).toMatchObject({
      created: true,
      plan_required: false,
      addon_required: true,
      access: { status: 'requested', send_enabled: false },
    })
    expect(client.calls.some((c) => c.table === 'peppol_access' && c.method === 'update')).toBe(false)
    expect(client.calls).toContainEqual(expect.objectContaining({
      table: 'usage_requests',
      method: 'insert',
      args: [expect.objectContaining({ company_id: COMPANY_ID, kind: 'peppol_addon' })],
    }))
    expect(sendEmailMock).toHaveBeenCalledTimes(1)
    const mail = sendEmailMock.mock.calls[0][0] as { subject: string; text: string }
    expect(mail.subject).toContain('E-faktura via Peppol, tillägg')
    expect(mail.text).toContain("'peppol_addon', 4900, 0")
  })

  // The API door opens no charge: an order through it asks, whoever pays for the company.
  it('never opens the add-on itself, even for a company with a payer: the order is mailed to support', async () => {
    const newRow = { ...requestedRow, included_in_plan: false }
    const client = makeClient({
      company_members: role('owner'),
      company_settings: [SETTINGS, SETTINGS, { data: [PARTICIPANT], error: null }],
      peppol_access: [
        { data: null, error: null },                  // no row yet
        { data: newRow, error: null },                // upsert
        { data: [ADDON_RULE_ROW], error: null },      // the plan rule reads the open row
        { data: newRow, error: null },                // summary
      ],
      companies: { data: [{ id: COMPANY_ID, team_id: null }], error: null },
      capability_grants: { data: [STRIPE_GRANT], error: null },
      // Its own active subscription: the payer a press in the app would open the add-on for.
      company_subscriptions: { data: { status: 'active', stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_1' }, error: null },
      usage_consents: { data: [], error: null },
      usage_requests: [
        { data: [], error: null },                    // no open request today
        { data: { id: 'request-2', created_at: '2026-12-07T10:00:00.000Z' }, error: null },
      ],
      profiles: { data: { email: 'owner@example.test' }, error: null },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await post()
    expect(res.status).toBe(201)
    expect((await res.json()).data).toMatchObject({ plan_required: false, addon_required: true, access: { status: 'requested', send_enabled: false } })
    expect(client.calls.filter((c) => c.table === 'usage_consents' && WRITES.has(c.method))).toEqual([])
    expect(client.calls).toContainEqual(expect.objectContaining({ table: 'usage_requests', method: 'insert', args: [expect.objectContaining({ kind: 'peppol_addon' })] }))
    const mail = sendEmailMock.mock.calls[0][0] as { text: string }
    expect(mail.text).toContain('Betalas av: eget abonnemang')
    expect(mail.text).toContain("'peppol_addon', 4900, 0")
  })

  it('keeps the request of a company on the seeded trial and mails the person who asked', async () => {
    const client = makeClient({
      company_members: role('owner'),
      company_settings: SETTINGS,
      peppol_access: [
        { data: null, error: null },                  // no row yet
        { data: requestedRow, error: null },          // upsert
        { data: [RULE_ROW], error: null },            // the plan rule reads the open row
        { data: requestedRow, error: null },          // summary
      ],
      companies: { data: [{ id: COMPANY_ID, team_id: null }], error: null },
      capability_grants: { data: [TRIAL_GRANT], error: null },
      profiles: { data: { email: 'member@example.test' }, error: null },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await post({ wants_receiving: true })
    expect(res.status).toBe(201)
    expect((await res.json()).data).toMatchObject({ created: true, plan_required: true, access: { status: 'requested', send_enabled: false } })
    expect(client.calls.some((c) => c.table === 'peppol_access' && c.method === 'update')).toBe(false)
    expect(sendEmailMock).toHaveBeenCalledTimes(1)
    expect(sendEmailMock.mock.calls[0][0]).toMatchObject({ to: 'member@example.test', subject: 'Peppol kräver ett betalt abonnemang' })
  })

  it('answers 200 without a second mail when a request is already open', async () => {
    mockServiceClient.mockReturnValue(makeClient({
      company_members: role('member'),
      company_settings: SETTINGS,
      peppol_access: [
        { data: requestedRow, error: null },          // the open request
        { data: [RULE_ROW], error: null },            // the plan rule reads it
        { data: requestedRow, error: null },          // summary
      ],
      companies: { data: [{ id: COMPANY_ID, team_id: null }], error: null },
      capability_grants: { data: [], error: null },
    }))
    const res = await post()
    expect(res.status).toBe(200)
    expect((await res.json()).data).toMatchObject({ created: false, plan_required: true })
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('403 FORBIDDEN when a member asks for receiving: it publishes the company, like registering', async () => {
    for (const query of ['', '?dry_run=true']) {
      const client = makeClient({ company_members: role('member'), company_settings: SETTINGS, peppol_access: { data: null, error: null } })
      mockServiceClient.mockReturnValue(client)
      const res = await post({ wants_receiving: true }, query)
      expect(res.status).toBe(403)
      expect((await res.json()).error.code).toBe('FORBIDDEN')
      expect(wrote(client)).toBe(false)
    }
  })

  it('403 PEPPOL_ACCESS_DISABLED for a company the operators switched off, recording nothing', async () => {
    const client = makeClient({
      company_members: role('member'),
      company_settings: SETTINGS,
      peppol_access: { data: { ...requestedRow, status: 'disabled', disabled_at: '2026-11-14T10:00:00.000Z' }, error: null },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await post()
    expect(res.status).toBe(403)
    expect((await res.json()).error.code).toBe('PEPPOL_ACCESS_DISABLED')
    expect(wrote(client)).toBe(false)
  })
})
