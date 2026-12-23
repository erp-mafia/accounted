/**
 * The v1 doors of the firm's agreements and time invoicing
 * (lib/operations/byra-invoicing.ts), on the real withApiV1 wrapper: auth,
 * scope, who in the firm is let in, the input contract and the envelope. What
 * the drafts and the tables hold is tests/tool-pg/byra-invoicing.tool.test.ts.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase, parseJsonResponse } from '@/tests/helpers'

beforeAll(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

const mocks = vi.hoisted(() => ({ membership: vi.fn(), create: vi.fn() }))
vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return { ...actual, validateApiKey: vi.fn(), createServiceClientNoCookies: vi.fn() }
})
vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return { ...actual, createClient: vi.fn().mockReturnValue({}) }
})
vi.mock('@/lib/clients/fetch-client-overview', () => ({ getByraMembership: (...a: unknown[]) => mocks.membership(...a) }))
vi.mock('@/lib/byra/time/invoicing/create', () => ({ createTimeInvoices: (...a: unknown[]) => mocks.create(...a) }))

import { createServiceClientNoCookies, validateApiKey } from '@/lib/auth/api-keys'
import { GET as EARNINGS } from '../earnings/route'
import { GET as TO_INVOICE } from '../to-invoice/route'
import { POST as INVOICES } from '../invoices/route'
import { GET as AGREEMENTS, PUT as SET } from '../../byra-agreements/route'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const OWN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ALFA = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ME = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const TEAM = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const key = (extra: Record<string, unknown> = {}) => ({
  userId: ME,
  companyId: OWN,
  apiKeyId: 'ak_1',
  apiKeyName: 'Byråns planering',
  scopes: ['time:read', 'time:write', 'invoices:write'],
  mode: 'live',
  allowedCompanyIds: null,
  readOnlyCompanyIds: null,
  ...extra,
})

interface Body {
  data: { clients: Array<Record<string, unknown>>; agreements: unknown[] } & Record<string, unknown>
  error: { code: string; message_en: string }
}
const invoices = { through: '2026-11-30', clients: [{ company_id: ALFA, expected_amount: 1800 }] }
const DOORS = [
  ['GET to-invoice', TO_INVOICE, 'GET', undefined, 'time:read'],
  ['GET earnings', EARNINGS, 'GET', undefined, 'time:read'],
  ['POST invoices', INVOICES, 'POST', invoices, 'invoices:write'],
  ['GET agreements', AGREEMENTS, 'GET', undefined, 'time:read'],
  ['PUT agreement', SET, 'PUT', { company_id: ALFA, model: 'hourly', hourly_rate: 1100 }, 'time:write'],
] as const
let run = 0
async function call(handler: unknown, method: string, body?: unknown, query = '') {
  const request = new Request(`https://x.test/api/v1/companies/${OWN}/byra${query}`, {
    method,
    headers: { Authorization: 'Bearer test-fixture-not-a-real-key', 'Content-Type': 'application/json', ...(method === 'GET' ? {} : { 'Idempotency-Key': `run-${++run}` }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return parseJsonResponse<Body>(await (handler as (request: Request, ctx: unknown) => Promise<Response>)(request, { params: Promise.resolve({ companyId: OWN }) }))
}

let db: ReturnType<typeof createTableMockSupabase>
beforeEach(() => {
  vi.clearAllMocks()
  mockValidate.mockResolvedValue(key())
  mocks.membership.mockResolvedValue({ teamId: TEAM, teamName: 'Byrån', role: 'owner' })
  mocks.create.mockResolvedValue({ clients: [{ company_id: ALFA, client_name: 'Alfa AB', status: 'created', invoice_id: ME, customer_id: ME, customer_name: 'Alfa AB', customer_created: false, hours: 2, amount: 1800, lines: [], refusal: null }] })
  db = createTableMockSupabase({
    company_members: { data: { company_id: OWN, role: 'owner' } },
    companies: { data: [{ id: ALFA, name: 'Alfa AB', team_id: TEAM, archived_at: null }] },
    company_settings: { data: [] },
    byra_invoicing: { data: { company_id: OWN, default_hourly_rate: 900 } },
    byra_client_agreements: (chain) => {
      const row = (chain.find((c) => c.method === 'insert')?.args[0] ?? null) as Record<string, unknown> | null
      return { data: row ? { id: ALFA, ...row } : [] }
    },
    byra_billed_periods: { data: [] },
    byra_time_entries: {
      data: [{ id: ME, user_id: ME, kind: 'client', invoice_id: null, company_id: ALFA, client_name: 'Alfa AB', activity: 'Lön', worked_on: '2026-11-03', hours: 2, billable_hours: 2, note: 'Bara för oss', updated_at: '' }],
    },
    customers: { data: [] },
    articles: { data: [] },
  })
  ;(createServiceClientNoCookies as ReturnType<typeof vi.fn>).mockReturnValue(db.supabase)
})

describe.each(DOORS)('%s', (_name, handler, method, body, scope) => {
  it('answers 401 without a key and 403 without its scope', async () => {
    mockValidate.mockResolvedValue({ error: 'invalid', status: 401 })
    expect((await call(handler, method, body)).status).toBe(401)
    mockValidate.mockResolvedValue(key({ scopes: ['reports:read'] }))
    const { status, body: res } = await call(handler, method, body)
    expect([status, JSON.stringify(res)]).toEqual([403, expect.stringContaining(scope)])
  })

  it("answers 403 to the firm's members and to a key limited to certain companies", async () => {
    mocks.membership.mockResolvedValue({ teamId: TEAM, teamName: 'Byrån', role: 'member' })
    expect((await call(handler, method, body)).status).toBe(403)
    mocks.membership.mockResolvedValue(null)
    expect((await call(handler, method, body)).status).toBe(403)
    mocks.membership.mockResolvedValue({ teamId: TEAM, teamName: 'Byrån', role: 'owner' })
    mockValidate.mockResolvedValue(key({ allowedCompanyIds: [OWN] }))
    expect((await call(handler, method, body)).status).toBe(403)
    expect(mocks.create).not.toHaveBeenCalled()
  })

  it('answers 403 for a company the firm does not invoice from, and 404 before it has chosen one', async () => {
    db.setTable('byra_invoicing', { data: { company_id: ALFA, default_hourly_rate: 900 } })
    expect((await call(handler, method, body)).status).toBe(403)
    db.setTable('byra_invoicing', { data: null })
    const { status, body: res } = await call(handler, method, body)
    expect([status, res.error.message_en]).toEqual([404, expect.stringContaining('has not chosen the company')])
  })
})

describe('what they answer', () => {
  it("lists what a client is to be invoiced, without the firm's own notes", async () => {
    const { status, body } = await call(TO_INVOICE, 'GET', undefined, '?through=2026-11-30')
    expect(status).toBe(200)
    expect(body.data.clients).toEqual([expect.objectContaining({ company_id: ALFA, hours: 2, amount: 1800, time_entry_ids: [ME], activities_without_price: [] })])
    expect(JSON.stringify(body)).not.toContain('Bara för oss')
    expect((await call(TO_INVOICE, 'GET', undefined, '?through=2026-11-31')).status).toBe(400)
  })

  it('gives what each client earns per hour over whole months, named by month', async () => {
    const { status, body } = await call(EARNINGS, 'GET', undefined, '?from=2026-11&to=2026-11')
    expect(status).toBe(200)
    expect(body.data).toMatchObject({
      period: { from: '2026-11-01', to: '2026-11-30' },
      total: { hours: 2, amount: 1800, per_hour: 900 },
      clients: [{ company_id: ALFA, agreement: null, hours: 2, per_hour: 900, activities_without_price: [] }],
      activities: [{ activity: 'Lön', per_hour: 900 }],
      time: { billable_share: 100 },
    })
    for (const query of ['?from=2026-11', '?from=2026-13&to=2026-13', '?from=2026-11&to=2099-01', '?from=2026-11&to=2026-10']) {
      expect((await call(EARNINGS, 'GET', undefined, query)).status, query).toBe(400)
    }
  })

  it('makes a customer card only for a key that may, and refuses a client named twice', async () => {
    expect((await call(INVOICES, 'POST', invoices)).status).toBeLessThan(300)
    expect(mocks.create.mock.lastCall?.[2]).toMatchObject({ mayCreateCustomer: false })
    mockValidate.mockResolvedValue(key({ scopes: ['invoices:write', 'customers:write'] }))
    await call(INVOICES, 'POST', invoices)
    expect(mocks.create.mock.lastCall?.[2]).toMatchObject({ mayCreateCustomer: true })
    mocks.create.mockClear()
    expect((await call(INVOICES, 'POST', { ...invoices, clients: [{ company_id: ALFA }, { company_id: ALFA.toUpperCase() }] })).status).toBe(400)
    expect((await call(INVOICES, 'POST', { ...invoices, clients: [] })).status).toBe(400)
    expect(mocks.create).not.toHaveBeenCalled()
  })

  it('sets an agreement as the caller, and lists it', async () => {
    const { status, body } = await call(SET, 'PUT', { company_id: ALFA, model: 'hourly', hourly_rate: 1100 })
    expect(status).toBe(200)
    expect(JSON.stringify(body.data)).toContain('1100')
    expect(db.findCall('byra_client_agreements', 'insert')?.[0]).toMatchObject({ team_id: TEAM, company_id: ALFA, hourly_rate: 1100, updated_by: ME })
    expect((await call(SET, 'PUT', { company_id: ALFA, model: 'fixed' })).status).toBe(400)
    expect((await call(AGREEMENTS, 'GET')).status).toBe(200)
  })
})
