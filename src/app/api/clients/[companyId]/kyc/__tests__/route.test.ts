import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createTableMockSupabase, parseJsonResponse } from '@/tests/helpers'
import type { ClientKycView } from '@/lib/clients/kyc-fields'

const session = createTableMockSupabase()
const service = createTableMockSupabase()
const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  membership: vi.fn(),
}))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: (...a: unknown[]) => mocks.requireAuth(...a) }))
vi.mock('@/lib/clients/fetch-client-overview', () => ({ getByraMembership: (...a: unknown[]) => mocks.membership(...a) }))
// Everything runs on the caller's session; the service role only reads the authors' names.
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(() => {
    throw new Error('not used')
  }),
  createServiceClient: vi.fn(() => service.supabase),
}))

import { GET, POST } from '../route'

const CLIENT = '11111111-1111-4111-8111-111111111111'
const ASSESSMENT_OLD = '22222222-2222-4222-8222-222222222222'
const ASSESSMENT_NOW = '33333333-3333-4333-8333-333333333333'

type ErrorBody = { error: { code: string; message?: string } }
type DataBody = { data: ClientKycView }

const VALID = {
  risk_level: 'normal',
  risk_reason: '  Konsultbolag med en kund i Sverige ',
  pep: false,
  pep_note: 'ignored',
  purpose: 'Löpande bokföring och bokslut',
  identity_methods: ['registry_extract', 'bankid', 'bankid'],
  identity_note: '',
}

function request(method: 'GET' | 'POST', body?: unknown, raw = false): Request {
  return new Request(`https://app.test/api/clients/${CLIENT}/kyc`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : raw ? (body as string) : JSON.stringify(body),
  })
}

const params = (companyId: string = CLIENT) => ({ params: Promise.resolve({ companyId }) })

const RECORD_ROW = {
  id: 'kyc-2',
  company_id: CLIENT,
  risk_level: 'high',
  risk_reason: 'Kontanthandel',
  pep: true,
  pep_note: 'Kommunalråd; medlen från lön; godkänd av byråns VD',
  purpose: 'Bokföring',
  identity_methods: ['registry_extract', 'other'],
  identity_note: 'Pass',
  beneficial_owner_assessment_id: ASSESSMENT_OLD,
  created_by: 'user-1',
  created_at: '2026-12-06T10:00:00+00:00',
}

function seed({ records = [RECORD_ROW], insert = { data: { id: 'kyc-3' } } as { data?: unknown; error?: unknown } } = {}) {
  session.setTable('companies', { data: { id: CLIENT } })
  session.setTable('byra_client_kyc', (chain) => (chain.some((c) => c.method === 'insert') ? insert : { data: records }))
  session.setTable('beneficial_owner_assessments', (chain) =>
    chain.some((c) => c.method === 'limit')
      ? { data: [{ id: ASSESSMENT_NOW, assessed_on: '2026-11-30', conclusion: 'no_beneficial_owner', owners: [] }] }
      : {
          data: [
            {
              id: ASSESSMENT_OLD,
              assessed_on: '2026-10-29',
              conclusion: 'owners_identified',
              owners: [{ party_id: 'p1', name: 'Anna Ägare', extent: '60 %' }, { party_id: 'p2' }],
            },
          ],
        },
  )
  service.setTable('profiles', { data: [{ id: 'user-1', email: 'byra@example.com', full_name: 'Berit Byrå' }] })
  session.setTable('rpc:byra_task_clients', { data: [{ team_id: 'team-1', company_id: CLIENT }] })
}

beforeEach(() => {
  vi.clearAllMocks()
  session.reset()
  service.reset()
  mocks.requireAuth.mockResolvedValue({ user: { id: 'user-1', email: 'byra@example.com' }, supabase: session.supabase, error: null })
  mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'member' })
  seed()
})

describe('/api/clients/:companyId/kyc', () => {
  it('answers 401 without a session', async () => {
    mocks.requireAuth.mockResolvedValue({ user: null, supabase: session.supabase, error: NextResponse.json({ error: 'auth' }, { status: 401 }) })
    expect((await GET(request('GET'), params())).status).toBe(401)
    expect((await POST(request('POST', VALID), params())).status).toBe(401)
    expect(session.supabase.from).not.toHaveBeenCalled()
  })

  it('answers 403 outside every byrå team', async () => {
    mocks.membership.mockResolvedValue(null)
    const { status, body } = await parseJsonResponse<ErrorBody>(await GET(request('GET'), params()))
    expect(status).toBe(403)
    expect(body.error.code).toBe('FORBIDDEN')
    expect(session.supabase.from).not.toHaveBeenCalled()
  })

  it("answers 404 for a malformed id and for a company that is not one of the team's live clients", async () => {
    expect((await GET(request('GET'), params('nope'))).status).toBe(404)

    session.setTable('companies', { data: null })
    const { status, body } = await parseJsonResponse<ErrorBody>(await POST(request('POST', VALID), params()))
    expect(status).toBe(404)
    expect(body.error.code).toBe('NOT_FOUND')
    expect(session.findCalls('companies', 'eq')).toEqual(expect.arrayContaining([['id', CLIENT], ['team_id', 'team-1']]))
    expect(session.findCall('companies', 'is')).toEqual(['archived_at', null])
    expect(session.findCall('byra_client_kyc', 'insert')).toBeUndefined()
  })

  it("reads a former client's records, read-only, for the team's owner and admin", async () => {
    for (const role of ['owner', 'admin'] as const) {
      session.reset()
      seed()
      // Left the team or deleted: not among the live clients, and no longer writable.
      session.setTable('companies', { data: null })
      session.setTable('rpc:byra_task_clients', { data: [] })
      mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role })
      const { status, body } = await parseJsonResponse<DataBody>(await GET(request('GET'), params()))
      expect(status, role).toBe(200)
      expect(body.data.can_write).toBe(false)
      expect(body.data.records.map((r) => r.id)).toEqual(['kyc-2'])
      expect(body.data.records[0]?.beneficial_owners?.names).toEqual(['Anna Ägare'])
      // What the company has now is not asked: it takes no new record, and the caller reads only the linked ones.
      expect(body.data.beneficial_owners).toBeNull()
      expect(session.findCall('beneficial_owner_assessments', 'limit')).toBeUndefined()
      // Whether the caller reads a record of the team about it, asked on their own session.
      expect(session.findCall('byra_client_kyc', 'limit')).toEqual([1])
      expect(session.findCalls('byra_client_kyc', 'eq')).toEqual(expect.arrayContaining([['team_id', 'team-1'], ['company_id', CLIENT]]))
    }
  })

  it('answers 404 for a former client to a plain member, to an admin without a record of it, and to a new record', async () => {
    session.setTable('companies', { data: null })
    let res = await parseJsonResponse<ErrorBody>(await GET(request('GET'), params()))
    expect(res.status).toBe(404)
    expect(session.findCall('byra_client_kyc', 'select')).toBeUndefined()

    mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'admin' })
    seed({ records: [] })
    session.setTable('companies', { data: null })
    res = await parseJsonResponse<ErrorBody>(await GET(request('GET'), params()))
    expect(res.status).toBe(404)
    expect(res.body.error.code).toBe('NOT_FOUND')

    seed()
    session.setTable('companies', { data: null })
    mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'owner' })
    res = await parseJsonResponse<ErrorBody>(await POST(request('POST', VALID), params()))
    expect(res.status).toBe(404)
    expect(session.findCall('byra_client_kyc', 'insert')).toBeUndefined()
  })

  it('reads the records newest first with the assessment each links to, its author, and the assessment now', async () => {
    const { status, body } = await parseJsonResponse<DataBody>(await GET(request('GET'), params()))
    expect(status).toBe(200)
    expect(body.data.beneficial_owners).toEqual({ assessment_id: ASSESSMENT_NOW, assessed_on: '2026-11-30', conclusion: 'no_beneficial_owner', names: [] })
    expect(body.data.can_write).toBe(true)
    expect(body.data.records).toEqual([
      {
        id: 'kyc-2',
        risk_level: 'high',
        risk_reason: 'Kontanthandel',
        pep: true,
        pep_note: 'Kommunalråd; medlen från lön; godkänd av byråns VD',
        purpose: 'Bokföring',
        identity_methods: ['registry_extract', 'other'],
        identity_note: 'Pass',
        beneficial_owners: { assessment_id: ASSESSMENT_OLD, assessed_on: '2026-10-29', conclusion: 'owners_identified', names: ['Anna Ägare'] },
        register_check: null,
        created_by_name: 'Berit Byrå',
        created_at: '2026-12-06T10:00:00+00:00',
        made_on: '2026-12-06',
      },
    ])
    expect(session.findCalls('byra_client_kyc', 'eq')).toEqual(expect.arrayContaining([['team_id', 'team-1'], ['company_id', CLIENT]]))
    expect(session.findCall('byra_client_kyc', 'order')).toEqual(['created_at', { ascending: false }])
    // The linked assessments are read for this company alone.
    expect(session.findCalls('beneficial_owner_assessments', 'eq')).toEqual(expect.arrayContaining([['company_id', CLIENT]]))
    expect(session.findCall('beneficial_owner_assessments', 'in')).toEqual(['id', [ASSESSMENT_OLD]])
  })

  it('names somebody with two grounds once, and two people who share a name twice', async () => {
    seed({ records: [] })
    const owners = [
      { party_id: 'p1', name: 'Karl Lindqvist', control: 'votes' },
      { party_id: 'p1', name: 'Karl Lindqvist', control: 'indirect' },
      { party_id: 'p2', name: 'Karl Lindqvist', control: 'votes' },
    ]
    session.setTable('beneficial_owner_assessments', { data: [{ id: ASSESSMENT_NOW, assessed_on: '2026-11-30', conclusion: 'owners_identified', owners }] })
    const { body } = await parseJsonResponse<DataBody>(await GET(request('GET'), params()))
    expect(body.data.beneficial_owners).toMatchObject({ names: ['Karl Lindqvist', 'Karl Lindqvist'] })
  })

  it('answers no records and no assessment for a client without either', async () => {
    seed({ records: [] })
    session.setTable('beneficial_owner_assessments', { data: [] })
    const { status, body } = await parseJsonResponse<DataBody>(await GET(request('GET'), params()))
    expect(status).toBe(200)
    expect(body.data).toEqual({ records: [], beneficial_owners: null, register_check: null, register_check_due: false, can_write: true, client_answer: null, set_up_for: { vat: false, salaries: false }, books: 'none' })
    expect(session.findCall('beneficial_owner_assessments', 'in')).toBeUndefined()
  })

  it('gives the latest register check and the one each record rests on, and says when to read the registers', async () => {
    const facts = { name: 'Klient AB', org_number: '5560360793', beneficial_owners: { statement: null, registered_on: null, owners: [] } }
    service.setTable('companies', { data: { org_number: '5560360793' } })
    session.setTable('byra_client_kyc', { data: [{ ...RECORD_ROW, register_check_id: 'check-1' }] })
    session.setTable('byra_client_register_checks', { data: [{ id: 'check-1', org_number: '5560360793', facts, checked_at: '2020-01-02T10:00:00Z' }] })
    const { body } = await parseJsonResponse<DataBody>(await GET(request('GET'), params()))
    const check = { id: 'check-1', facts, checked_on: '2020-01-02' }
    expect(body.data).toMatchObject({ register_check: check, register_check_due: true, records: [{ id: 'kyc-2', register_check: check }] })

    // A viewer reads it but starts no read of the registers.
    session.setTable('rpc:byra_task_clients', { data: [] })
    expect((await parseJsonResponse<DataBody>(await GET(request('GET'), params()))).body.data.register_check_due).toBe(false)
  })

  it("reads the client's books and set-up only for a caller who may make a record", async () => {
    const read = () => ['fiscal_periods', 'company_settings'].map((table) => service.findCalls(table, 'select').some(([columns]) => String(columns).match(/period_start|vat_registered/)))
    // A team member who only handles the client's invoices: the client is theirs to open, its books are not.
    session.setTable('rpc:byra_task_clients', { data: [] })
    const refused = (await parseJsonResponse<DataBody>(await GET(request('GET'), params()))).body.data
    expect([refused.books, refused.set_up_for, refused.can_write]).toEqual([null, null, false])
    expect(read()).toEqual([false, false])

    session.setTable('rpc:byra_task_clients', { data: [{ team_id: 'team-1', company_id: CLIENT }] })
    const allowed = (await parseJsonResponse<DataBody>(await GET(request('GET'), params()))).body.data
    expect([allowed.books, allowed.set_up_for, allowed.can_write]).toEqual(['none', { vat: false, salaries: false }, true])
    expect(read()).toEqual([true, true])
  })

  it("carries the client's own BankID identification and PEP answer from its connect link, the answered one first", async () => {
    seed({ records: [] })
    session.setTable('client_connect_identities', {
      data: [
        { given_name: 'Bo', surname: 'Berg', signatory: false, pep: null, pep_note: null, answered_at: null, identified_at: '2026-12-16T09:00:00Z' },
        { given_name: 'Anna', surname: 'Andersson', signatory: true, pep: true, pep_note: 'Kommunalråd', answered_at: '2026-12-15T10:01:00Z', identified_at: '2026-12-15T10:00:00Z' },
      ],
    })
    const { body } = await parseJsonResponse<DataBody>(await GET(request('GET'), params()))
    expect(body.data.client_answer).toEqual({ name: 'Anna Andersson', signatory: true, identified_on: '2026-12-15', pep: true, pep_note: 'Kommunalråd' })
  })

  it("says a viewer of the client may not write, asking the table's own write rule for this pair", async () => {
    session.setTable('rpc:byra_task_clients', { data: [] })
    const { status, body } = await parseJsonResponse<DataBody>(await GET(request('GET'), params()))
    expect(status).toBe(200)
    expect(body.data.can_write).toBe(false)
    expect(session.findCall('rpc:byra_task_clients', 'rpc')).toEqual([{ p_for_write: true }])
    expect(session.findCalls('rpc:byra_task_clients', 'eq')).toEqual([
      ['team_id', 'team-1'],
      ['company_id', CLIENT],
    ])
  })

  it('answers 400 for a body that leaves out what the act asks', async () => {
    const bodies: unknown[] = [
      {},
      { ...VALID, risk_level: 'medium' },
      { ...VALID, risk_reason: '   ' },
      { ...VALID, purpose: '' },
      { ...VALID, pep: 'no' },
      { ...VALID, pep: true, pep_note: '  ' },
      { ...VALID, identity_methods: [] },
      { ...VALID, identity_methods: ['passport'] },
      { ...VALID, identity_methods: ['other'], identity_note: null },
      { ...VALID, risk_reason: 'x'.repeat(2001) },
    ]
    for (const body of bodies) {
      expect((await POST(request('POST', body), params())).status, JSON.stringify(body)).toBe(400)
    }
    expect((await POST(request('POST', '{not json', true), params())).status).toBe(400)
    expect(session.findCall('byra_client_kyc', 'insert')).toBeUndefined()
  })

  it('records a new assessment on the caller session, trimmed, and answers 201 with the records', async () => {
    const { status, body } = await parseJsonResponse<DataBody>(await POST(request('POST', VALID), params()))
    expect(status).toBe(201)
    expect(session.payloads('byra_client_kyc', 'insert')).toEqual([
      {
        team_id: 'team-1',
        company_id: CLIENT,
        risk_level: 'normal',
        risk_reason: 'Konsultbolag med en kund i Sverige',
        pep: false,
        // A note to a no is dropped; the table keeps none.
        pep_note: null,
        purpose: 'Löpande bokföring och bokslut',
        identity_methods: ['registry_extract', 'bankid'],
        identity_note: null,
      },
    ])
    // Who, when and the beneficial owner link are the database's to set.
    const payload = session.payloads('byra_client_kyc', 'insert')[0] as Record<string, unknown>
    expect(payload).not.toHaveProperty('created_by')
    expect(payload).not.toHaveProperty('beneficial_owner_assessment_id')
    expect(body.data.records.map((r) => r.id)).toEqual(['kyc-2'])
  })

  it('keeps a yes to the PEP question with what was done', async () => {
    const res = await POST(request('POST', { ...VALID, pep: true, pep_note: ' Kommunalråd; medlen från lön ' }), params())
    expect(res.status).toBe(201)
    expect(session.payloads('byra_client_kyc', 'insert')[0]).toMatchObject({ pep: true, pep_note: 'Kommunalråd; medlen från lön' })
  })

  it('answers 403 for a viewer of the client and 404 for a company that just left the client list', async () => {
    seed({ insert: { error: { code: '42501', message: 'new row violates row-level security policy' } } })
    let res = await parseJsonResponse<ErrorBody>(await POST(request('POST', VALID), params()))
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('FORBIDDEN')

    seed({ insert: { error: { code: '22023', message: 'not a client' } } })
    res = await parseJsonResponse<ErrorBody>(await POST(request('POST', VALID), params()))
    expect(res.status).toBe(404)
  })

  it('answers a retryable 503 while the table is not there yet', async () => {
    seed({ insert: { error: { code: 'PGRST205', message: 'no table' } } })
    const res = await parseJsonResponse<ErrorBody>(await POST(request('POST', VALID), params()))
    expect(res.status).toBe(503)
    expect(res.body.error.code).toBe('TRANSIENT_ERROR')
  })
})
