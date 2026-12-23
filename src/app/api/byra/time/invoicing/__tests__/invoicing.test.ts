/**
 * The app's three writes behind Fakturera tid: the firm's settings, a client's
 * agreement and the invoice drafts. Under test: who is let in, what a body
 * must be, and the answers. What the drafts hold is
 * tests/tool-pg/byra-invoicing.tool.test.ts, against a real database.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createTableMockSupabase, parseJsonResponse } from '@/tests/helpers'

const session = createTableMockSupabase()
const service = createTableMockSupabase()
const mocks = vi.hoisted(() => ({ requireAuth: vi.fn(), membership: vi.fn(), create: vi.fn() }))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: (...a: unknown[]) => mocks.requireAuth(...a) }))
vi.mock('@/lib/clients/fetch-client-overview', () => ({ getByraMembership: (...a: unknown[]) => mocks.membership(...a) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: () => service.supabase }))
vi.mock('@/lib/byra/time/invoicing/create', () => ({ createTimeInvoices: (...a: unknown[]) => mocks.create(...a) }))

import { PUT as SETTINGS } from '../settings/route'
import { PUT as AGREEMENT } from '../agreement/route'
import { POST as INVOICES } from '../invoices/route'

const OWN = '11111111-1111-4111-8111-111111111111'
const ALFA = '22222222-2222-4222-8222-222222222222'
const ME = '33333333-3333-4333-8333-333333333333'
const CARD = '44444444-4444-4444-8444-444444444444'

type Body = { data: Record<string, unknown>; error: { code: string; details?: Record<string, unknown> } }
type Handler = (request: Request, ctx: { params: Promise<Record<string, never>> }) => Promise<Response>
const call = async (handler: unknown, method: string, payload: unknown) =>
  parseJsonResponse<Body>(
    await (handler as Handler)(new Request('https://app.test/api/byra/time/invoicing', { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }), {
      params: Promise.resolve({}),
    }),
  )
const settings = { company_id: OWN, default_hourly_rate: 950 }
const agreement = { company_id: ALFA, model: 'capped', fixed_price: 3600, billing_interval: 'month', included_hours: 4 }
const invoices = { through: '2026-11-30', clients: [{ company_id: ALFA, expected_amount: 1800 }] }
const DOORS = [
  ['settings', SETTINGS, 'PUT', settings],
  ['agreement', AGREEMENT, 'PUT', agreement],
  ['invoices', INVOICES, 'POST', invoices],
] as const
const wrote = () => service.calls.some((entry) => ['insert', 'upsert', 'update', 'delete'].includes(entry.method))

beforeEach(() => {
  vi.clearAllMocks()
  session.reset()
  service.reset()
  mocks.requireAuth.mockResolvedValue({ user: { id: ME }, supabase: session.supabase, error: null })
  mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'owner' })
  mocks.create.mockResolvedValue({ clients: [{ company_id: ALFA, status: 'created' }] })
  service.setTable('byra_invoicing', (chain) => ({ data: chain.find((c) => c.method === 'upsert')?.args[0] ?? { company_id: OWN, default_hourly_rate: 900 } }))
  service.setTable('company_members', { data: { role: 'owner' } })
  service.setTable('byra_client_agreements', (chain) => {
    const row = (chain.find((c) => c.method === 'insert' || c.method === 'update')?.args[0] ?? null) as Record<string, unknown> | null
    return { data: row ? { id: 'a1', ...row } : [] }
  })
  service.setTable('companies', { data: [{ id: ALFA, name: 'Alfa AB', team_id: 'team-1', archived_at: null }] })
  service.setTable('company_settings', { data: [] })
  service.setTable('byra_time_entries', { data: [] })
  service.setTable('byra_billed_periods', { data: [] })
})

describe.each(DOORS)('%s', (_name, handler, method, body) => {
  it('answers 401 without a session', async () => {
    mocks.requireAuth.mockResolvedValue({ user: null, supabase: session.supabase, error: NextResponse.json({ error: 'auth' }, { status: 401 }) })
    expect((await call(handler, method, body)).status).toBe(401)
    expect(service.calls).toEqual([])
  })

  it("answers 403 outside every byrå team, to the team's members, and to one with no say in the firm's books", async () => {
    mocks.membership.mockResolvedValue(null)
    expect((await call(handler, method, body)).status).toBe(403)
    mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'member' })
    expect((await call(handler, method, body)).status).toBe(403)
    // Running the team is not enough: the prices and drafts are the company's.
    mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'admin' })
    service.setTable('company_members', { data: { role: 'viewer' } })
    expect((await call(handler, method, body)).status).toBe(403)
    expect(wrote()).toBe(false)
    expect(mocks.create).not.toHaveBeenCalled()
  })

  it('answers 400 for an empty body, before anything is read', async () => {
    expect((await call(handler, method, {})).status).toBe(400)
    expect(service.calls).toEqual([])
  })
})

describe.each([DOORS[1], DOORS[2]])('%s before a company is chosen', (_name, handler, method, body) => {
  it('answers 404 and says where it is chosen', async () => {
    service.setTable('byra_invoicing', { data: null })
    const { status, body: res } = await call(handler, method, body)
    expect(status).toBe(404)
    expect(res.error.details).toMatchObject({ reason: 'invoicing_not_set_up' })
  })
})

describe('PUT settings', () => {
  it("saves the company and the price as the caller, on the caller's own team", async () => {
    const { status, body } = await call(SETTINGS, 'PUT', settings)
    expect([status, body.data]).toEqual([200, expect.objectContaining(settings)])
    expect(service.findCall('byra_invoicing', 'upsert')?.[0]).toEqual({ team_id: 'team-1', ...settings, updated_by: ME })
  })

  it('refuses another company once hours are invoiced from the first', async () => {
    service.setTable('byra_time_entries', { data: [{ id: 'e1' }] })
    const { status, body } = await call(SETTINGS, 'PUT', { ...settings, company_id: ALFA })
    expect(status).toBe(409)
    expect(body.error.details).toMatchObject({ reason: 'already_invoiced_from_another_company' })
    expect(wrote()).toBe(false)
  })

  it('answers 400 for a price that is none', async () => {
    for (const default_hourly_rate of [0, -1, 950.005, '950']) expect((await call(SETTINGS, 'PUT', { ...settings, default_hourly_rate })).status).toBe(400)
  })
})

describe('PUT agreement', () => {
  it('answers 400 for terms that do not hold together', async () => {
    for (const bad of [
      { company_id: ALFA, model: 'fixed' },
      { company_id: ALFA, model: 'capped', fixed_price: 3600, billing_interval: 'month' },
      { company_id: ALFA, client_name: 'Alfa AB', model: 'hourly' },
      { model: 'hourly' },
    ]) {
      expect((await call(AGREEMENT, 'PUT', bad)).status, JSON.stringify(bad)).toBe(400)
    }
    expect(service.calls).toEqual([])
  })

  it("answers 404 for a customer card outside the firm's company", async () => {
    service.setTable('customers', { data: null })
    const { status, body } = await call(AGREEMENT, 'PUT', { ...agreement, customer_id: CARD })
    expect([status, body.error.details]).toEqual([404, { customer_id: CARD }])
    expect(service.calls.filter((entry) => entry.table === 'customers' && entry.method === 'eq').map((entry) => entry.args)).toContainEqual(['company_id', OWN])
    expect(wrote()).toBe(false)
  })

  it('refuses the firm itself', async () => {
    expect((await call(AGREEMENT, 'PUT', { ...agreement, company_id: OWN })).status).toBe(400)
    expect(wrote()).toBe(false)
  })
})

describe('POST invoices', () => {
  it("makes the drafts in the chosen company as the caller, and answers every client's outcome", async () => {
    const outcome = [{ company_id: ALFA, status: 'refused', refusal: { code: 'CONFLICT', message_sv: 'x', message_en: 'x' } }]
    mocks.create.mockResolvedValue({ clients: outcome })
    const { status, body } = await call(INVOICES, 'POST', invoices)
    expect([status, body.data]).toEqual([201, { clients: outcome }])
    const [scope, input, options] = mocks.create.mock.calls[0] as [Record<string, unknown>, Record<string, unknown>, Record<string, unknown>]
    expect(scope).toMatchObject({ teamId: 'team-1', userId: ME, companyId: OWN })
    expect(input).toMatchObject({ through: '2026-11-30', clients: [{ company_id: ALFA, expected_amount: 1800, group_by: 'activity' }] })
    expect(options).toMatchObject({ mayCreateCustomer: true })
  })

  it('answers 400 for no client, a client named twice, and a day that is none', async () => {
    for (const bad of [{ ...invoices, clients: [] }, { ...invoices, clients: [{ company_id: ALFA }, { company_id: ALFA }] }, { ...invoices, through: '2026-11-31' }]) {
      expect((await call(INVOICES, 'POST', bad)).status, JSON.stringify(bad)).toBe(400)
    }
    expect(mocks.create).not.toHaveBeenCalled()
  })
})
