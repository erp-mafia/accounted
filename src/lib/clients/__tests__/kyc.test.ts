import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import { KycCreateSchema, createClientKyc, hasFormerKycClients, loadFormerKycClients, loadLatestAnswerByCompany, loadLatestKycByCompany } from '../kyc'
import { awaitsAssessment } from '../kyc-fields'

const VALID = {
  risk_level: 'low',
  risk_reason: 'Enskild konsult med en svensk kund',
  pep: false,
  purpose: 'Bokföring och deklaration',
  identity_methods: ['bankid'],
}

describe('KycCreateSchema', () => {
  it('asks for what the act asks: a PEP yes says what was done, other says how', () => {
    expect(KycCreateSchema.safeParse(VALID).success).toBe(true)
    expect(KycCreateSchema.safeParse({ ...VALID, pep: true }).success).toBe(false)
    expect(KycCreateSchema.safeParse({ ...VALID, pep: true, pep_note: 'Kommunalråd; medlen från lön' }).success).toBe(true)
    expect(KycCreateSchema.safeParse({ ...VALID, identity_methods: ['other'] }).success).toBe(false)
    expect(KycCreateSchema.safeParse({ ...VALID, identity_methods: ['other'], identity_note: 'Pass' }).success).toBe(true)
    expect(KycCreateSchema.safeParse({ ...VALID, risk_level: 'medium' }).success).toBe(false)
    expect(KycCreateSchema.safeParse({ ...VALID, identity_methods: [] }).success).toBe(false)
  })

  it('trims, drops a note to a no, and keeps each method once', () => {
    const parsed = KycCreateSchema.parse({ ...VALID, risk_reason: '  Skäl  ', pep_note: 'Inte PEP', identity_methods: ['bankid', 'bankid', 'id_document'], identity_note: '' })
    expect(parsed).toMatchObject({ risk_reason: 'Skäl', pep_note: null, identity_methods: ['bankid', 'id_document'], identity_note: null })
  })
})

describe('loadLatestKycByCompany', () => {
  it('takes the newest record of each client of the team, dated on the Swedish day', async () => {
    const mock = createTableMockSupabase({
      byra_client_kyc: {
        data: [
          // Newest first, as the read orders them.
          { id: 'a2', company_id: 'company-a', risk_level: 'high', pep: true, created_at: '2026-12-06T23:30:00+00:00' },
          { id: 'a1', company_id: 'company-a', risk_level: 'low', pep: false, created_at: '2026-01-02T09:00:00+00:00' },
          { id: 'b1', company_id: 'company-b', risk_level: 'normal', pep: false, created_at: '2026-06-01T09:00:00+00:00' },
        ],
      },
    })
    const latest = await loadLatestKycByCompany(mock.supabase as unknown as SupabaseClient, 'team-1', ['company-a', 'company-b', 'company-c'])
    expect(latest).toEqual({
      // 23:30 UTC is past midnight in Stockholm.
      'company-a': { created_at: '2026-12-06T23:30:00+00:00', made_on: '2026-12-07', risk_level: 'high', pep: true },
      'company-b': { created_at: '2026-06-01T09:00:00+00:00', made_on: '2026-06-01', risk_level: 'normal', pep: false },
    })
    expect(mock.findCall('byra_client_kyc', 'eq')).toEqual(['team_id', 'team-1'])
    expect(mock.findCall('byra_client_kyc', 'in')).toEqual(['company_id', ['company-a', 'company-b', 'company-c']])
    expect(mock.findCall('byra_client_kyc', 'order')).toEqual(['created_at', { ascending: false }])
  })

  it('throws when the read fails, so the page leaves the column out', async () => {
    const mock = createTableMockSupabase({ byra_client_kyc: { data: null, error: { code: 'PGRST205', message: 'no table' } } })
    await expect(loadLatestKycByCompany(mock.supabase as unknown as SupabaseClient, 'team-1', ['company-a'])).rejects.toBeTruthy()
  })
})

describe('the assessments that wait', () => {
  it("takes each client's newest answer on the team's links", async () => {
    const mock = createTableMockSupabase({
      client_connect_identities: {
        data: [
          { company_id: 'company-a', answered_at: '2026-12-19T10:00:00Z' },
          { company_id: 'company-a', answered_at: '2026-12-01T10:00:00Z' },
          { company_id: 'company-b', answered_at: '2026-12-02T10:00:00Z' },
        ],
      },
    })
    expect(await loadLatestAnswerByCompany(mock.supabase as unknown as SupabaseClient, 'team-1', ['company-a', 'company-b', 'company-c'])).toEqual({
      'company-a': '2026-12-19T10:00:00Z',
      'company-b': '2026-12-02T10:00:00Z',
    })
    expect(mock.findCall('client_connect_identities', 'eq')).toEqual(['team_id', 'team-1'])
    expect(mock.findCall('client_connect_identities', 'not')).toEqual(['answered_at', 'is', null])
  })

  it('wait while there is an answer and no record made after it', () => {
    expect(awaitsAssessment(undefined, null)).toBe(false)
    expect(awaitsAssessment('2026-12-19T10:00:00Z', null)).toBe(true)
    expect(awaitsAssessment('2026-12-19T10:00:00Z', { created_at: '2026-12-19T11:00:00Z' })).toBe(false)
    expect(awaitsAssessment('2026-12-19T10:00:00Z', { created_at: '2026-12-01T11:00:00Z' })).toBe(true)
  })
})

/** The team's records whose company embed, kept only for a live client of the team, is null: the anti-join. */
function expectFormerRecordsRead(session: ReturnType<typeof createTableMockSupabase>) {
  expect(session.findCall('byra_client_kyc', 'select')?.[0]).toContain('companies(id)')
  expect(session.findCalls('byra_client_kyc', 'eq')).toEqual([
    ['team_id', 'team-1'],
    ['companies.team_id', 'team-1'],
  ])
  expect(session.findCalls('byra_client_kyc', 'is')).toEqual([
    ['companies.archived_at', null],
    ['companies', null],
  ])
}

describe('hasFormerKycClients', () => {
  it('asks for one record of a former client of the team, on the caller session', async () => {
    const session = createTableMockSupabase({ byra_client_kyc: { data: [{ id: 'a1', company_id: 'company-a', companies: null }] } })
    expect(await hasFormerKycClients(session.supabase as unknown as SupabaseClient, 'team-1')).toBe(true)
    expectFormerRecordsRead(session)
    expect(session.findCall('byra_client_kyc', 'limit')).toEqual([1])

    const none = createTableMockSupabase({ byra_client_kyc: { data: [] } })
    expect(await hasFormerKycClients(none.supabase as unknown as SupabaseClient, 'team-1')).toBe(false)
  })

  it('throws when the read fails, so the page leaves the link out', async () => {
    const broken = createTableMockSupabase({ byra_client_kyc: { data: null, error: { code: 'PGRST205', message: 'no table' } } })
    await expect(hasFormerKycClients(broken.supabase as unknown as SupabaseClient, 'team-1')).rejects.toThrow('byra_client_kyc read failed')
  })
})

describe('loadFormerKycClients', () => {
  const RECORDS = {
    data: [
      // Newest first, as the read orders them; the caller's RLS decides which come back.
      { id: 'a2', company_id: 'company-a', risk_level: 'high', pep: false, created_at: '2026-11-02T09:00:00+00:00' },
      { id: 'b1', company_id: 'company-b', risk_level: 'normal', pep: false, created_at: '2026-06-01T09:00:00+00:00' },
      { id: 'c1', company_id: 'company-c', risk_level: 'low', pep: false, created_at: '2026-05-01T09:00:00+00:00' },
      { id: 'a1', company_id: 'company-a', risk_level: 'low', pep: false, created_at: '2026-01-02T09:00:00+00:00' },
      { id: 'd1', company_id: 'company-d', risk_level: 'low', pep: true, created_at: '2025-03-01T09:00:00+00:00' },
    ],
  }

  it('lists the clients that left the team or were deleted, by name, with the record in force', async () => {
    const session = createTableMockSupabase({ byra_client_kyc: RECORDS })
    const service = createTableMockSupabase({
      companies: {
        data: [
          // Deleted by its owner late on 30 November UTC: 1 December in Sweden.
          { id: 'company-a', name: 'Gammalt namn AB', org_number: '5560000000', team_id: 'team-1', archived_at: '2026-11-30T23:30:00+00:00' },
          { id: 'company-b', name: 'Bolaget B AB', org_number: null, team_id: null, archived_at: null },
          // Still a live client: not former.
          { id: 'company-c', name: 'Levande AB', org_number: null, team_id: 'team-1', archived_at: null },
          // Moved to another team and deleted there later: it left this byrå first.
          { id: 'company-d', name: 'Annan byrå AB', org_number: null, team_id: 'team-2', archived_at: '2026-12-01T10:00:00+00:00' },
        ],
      },
      company_settings: { data: [{ company_id: 'company-a', company_name: 'Alfa AB', org_number: '556000-0000' }] },
    })

    const former = await loadFormerKycClients(session.supabase as unknown as SupabaseClient, service.supabase as unknown as SupabaseClient, 'team-1')

    expect(former).toEqual([
      {
        companyId: 'company-a',
        name: 'Alfa AB',
        orgNumber: '556000-0000',
        ended: { kind: 'deleted', on: '2026-12-01' },
        kyc: { created_at: '2026-11-02T09:00:00+00:00', made_on: '2026-11-02', risk_level: 'high', pep: false },
      },
      {
        companyId: 'company-d',
        name: 'Annan byrå AB',
        orgNumber: null,
        ended: { kind: 'left' },
        kyc: { created_at: '2025-03-01T09:00:00+00:00', made_on: '2025-03-01', risk_level: 'low', pep: true },
      },
      {
        companyId: 'company-b',
        name: 'Bolaget B AB',
        orgNumber: null,
        ended: { kind: 'left' },
        kyc: { created_at: '2026-06-01T09:00:00+00:00', made_on: '2026-06-01', risk_level: 'normal', pep: false },
      },
    ])
    // The records on the caller's session, the team's only; the names on the service role, for those ids alone.
    expectFormerRecordsRead(session)
    expect(session.tables()).toEqual(['byra_client_kyc'])
    expect(service.findCall('companies', 'in')).toEqual(['id', ['company-a', 'company-b', 'company-c', 'company-d']])
    expect(service.findCall('company_settings', 'in')).toEqual(['company_id', ['company-a', 'company-b', 'company-c', 'company-d']])
  })

  it('reads no names when the caller reads no record', async () => {
    const session = createTableMockSupabase({ byra_client_kyc: { data: [] } })
    const service = createTableMockSupabase()
    expect(await loadFormerKycClients(session.supabase as unknown as SupabaseClient, service.supabase as unknown as SupabaseClient, 'team-1')).toEqual([])
    expect(service.supabase.from).not.toHaveBeenCalled()
  })

  it('throws when a read fails', async () => {
    const service = createTableMockSupabase({ companies: { data: null, error: { message: 'down' } }, company_settings: { data: [] } })
    const session = createTableMockSupabase({ byra_client_kyc: RECORDS })
    await expect(
      loadFormerKycClients(session.supabase as unknown as SupabaseClient, service.supabase as unknown as SupabaseClient, 'team-1'),
    ).rejects.toThrow('companies read failed')
    const broken = createTableMockSupabase({ byra_client_kyc: { data: null, error: { code: 'PGRST205', message: 'no table' } } })
    await expect(
      loadFormerKycClients(broken.supabase as unknown as SupabaseClient, service.supabase as unknown as SupabaseClient, 'team-1'),
    ).rejects.toBeTruthy()
  })
})

describe('createClientKyc', () => {
  const scope = { teamId: 'team-1', companyId: 'company-a' }
  const input = KycCreateSchema.parse(VALID)

  it("writes the team, the client and the answers, never who or when: those are the database's", async () => {
    const mock = createTableMockSupabase({ byra_client_kyc: { data: { id: 'kyc-1' } } })
    expect(await createClientKyc(mock.supabase as unknown as SupabaseClient, scope, input)).toEqual({ ok: true, id: 'kyc-1' })
    const row = mock.payloads('byra_client_kyc', 'insert')[0] as Record<string, unknown>
    expect(row).toMatchObject({ team_id: 'team-1', company_id: 'company-a', risk_level: 'low', pep: false, pep_note: null })
    expect(Object.keys(row)).not.toEqual(expect.arrayContaining(['created_by']))
    expect(Object.keys(row)).not.toEqual(expect.arrayContaining(['created_at']))
  })

  it('answers the refusals of RLS and the guard in words, and throws anything else', async () => {
    const viewer = createTableMockSupabase({ byra_client_kyc: { data: null, error: { code: '42501', message: 'rls' } } })
    expect(await createClientKyc(viewer.supabase as unknown as SupabaseClient, scope, input)).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    const gone = createTableMockSupabase({ byra_client_kyc: { data: null, error: { code: '22023', message: 'not a client' } } })
    expect(await createClientKyc(gone.supabase as unknown as SupabaseClient, scope, input)).toMatchObject({ ok: false, code: 'NOT_FOUND' })
    const broken = createTableMockSupabase({ byra_client_kyc: { data: null, error: { code: '08006', message: 'down' } } })
    await expect(createClientKyc(broken.supabase as unknown as SupabaseClient, scope, input)).rejects.toMatchObject({ code: '08006' })
  })
})
