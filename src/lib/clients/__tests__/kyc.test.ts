import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import { KycCreateSchema, createClientKyc, loadLatestKycByCompany } from '../kyc'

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
