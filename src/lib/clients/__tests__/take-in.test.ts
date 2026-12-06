import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { decideTakeIn, listTakeInCandidates, readPendingTakeIn, requestTakeIn, takeInNotice, type TakeInCandidate } from '../take-in'

const mock = createTableMockSupabase()
const service = mock.supabase as never

const OWN = 'aaaaaaaa-0000-4000-8000-000000000001'
const PERSONAL_B = 'aaaaaaaa-0000-4000-8000-000000000002'
const OTHER_BYRA_CLIENT = 'aaaaaaaa-0000-4000-8000-000000000003'
const ASKED_ELSEWHERE = 'aaaaaaaa-0000-4000-8000-000000000004'

const companies = [
  { id: OWN, name: 'Gammalt namn AB', org_number: '5566778899', team_id: 'personal-1', teams: { kind: 'personal' } },
  { id: PERSONAL_B, name: 'Bageriet', org_number: null, team_id: null, teams: null },
  { id: OTHER_BYRA_CLIENT, name: 'Annan byrås klient AB', org_number: null, team_id: 'byra-2', teams: { kind: 'byra' } },
  { id: ASKED_ELSEWHERE, name: 'Frågat AB', org_number: null, team_id: 'personal-4', teams: { kind: 'personal' } },
]

beforeEach(() => {
  vi.clearAllMocks()
  mock.reset()
  mock.setTable('companies', { data: companies, error: null })
  mock.setTable('company_settings', { data: [{ company_id: OWN, company_name: 'Kundbolaget AB', org_number: '556677-8899' }], error: null })
  mock.setTable('company_team_transfer_requests', { data: [{ company_id: ASKED_ELSEWHERE, team_id: 'byra-3', status: 'pending' }], error: null })
  // The byrå's owners and admins among the people who asked.
  mock.setTable('team_members', { data: [{ user_id: 'user-1' }, { user_id: 'user-2' }], error: null })
})

describe('listTakeInCandidates', () => {
  it("offers the person's companies outside every byrå, by their display name", async () => {
    const rows = await listTakeInCandidates(service, { userId: 'user-1', teamId: 'byra-1' })
    expect(rows).toEqual([
      { companyId: PERSONAL_B, name: 'Bageriet', orgNumber: null, pending: false, declined: false, ownedByYou: false, trialEndsAt: null },
      { companyId: OWN, name: 'Kundbolaget AB', orgNumber: '556677-8899', pending: false, declined: false, ownedByYou: false, trialEndsAt: null },
    ])
    // Membership, archive and this byrå's own clients are filtered in the query.
    const filters = mock.findCalls('companies', 'eq').map((a) => a[0])
    expect(filters).toContain('company_members.user_id')
    expect(mock.findCall('companies', 'is')).toEqual(['archived_at', null])
    expect(mock.findCall('companies', 'or')).toEqual(['team_id.is.null,team_id.neq.byra-1'])
  })

  it("marks the companies whose owner said no to this byrå lately, and reads only those noes", async () => {
    const lately = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString()
    const long = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString()
    mock.setTable('company_team_transfer_requests', {
      data: [
        { company_id: OWN, team_id: 'byra-1', status: 'declined', decided_at: lately },
        { company_id: PERSONAL_B, team_id: 'byra-1', status: 'declined', decided_at: long },
      ],
      error: null,
    })
    const rows = await listTakeInCandidates(service, { userId: 'user-1', teamId: 'byra-1' })
    expect(rows.find((r) => r.companyId === OWN)).toMatchObject({ pending: false, declined: true })
    expect(rows.find((r) => r.companyId === PERSONAL_B)).toMatchObject({ pending: false, declined: false })
    expect(mock.findCall('company_team_transfer_requests', 'or')).toEqual(['status.eq.pending,and(status.eq.declined,team_id.eq.byra-1)'])
  })

  it("marks the companies this byrå already asked about", async () => {
    mock.setTable('company_team_transfer_requests', { data: [{ company_id: OWN, team_id: 'byra-1', requested_by: 'user-2', status: 'pending' }], error: null })
    const rows = await listTakeInCandidates(service, { userId: 'user-1', teamId: 'byra-1' })
    expect(rows.find((r) => r.companyId === OWN)?.pending).toBe(true)
    expect(rows.find((r) => r.companyId === ASKED_ELSEWHERE)?.pending).toBe(false)
    expect(mock.findCall('team_members', 'in')).toEqual(['role', ['owner', 'admin']])
  })

  it("marks the companies the byrå person owns, never as waiting on an answer from themselves", async () => {
    mock.setTable('companies', {
      data: companies.map((c) => (c.id === OWN ? { ...c, company_members: [{ user_id: 'user-1', role: 'owner' }] } : { ...c, company_members: [{ user_id: 'user-1', role: 'admin' }] })),
      error: null,
    })
    mock.setTable('company_team_transfer_requests', { data: [{ company_id: OWN, team_id: 'byra-1', requested_by: 'user-1', status: 'pending' }], error: null })
    const rows = await listTakeInCandidates(service, { userId: 'user-1', teamId: 'byra-1' })
    expect(rows.find((r) => r.companyId === OWN)).toMatchObject({ ownedByYou: true, pending: false, declined: false })
    expect(rows.find((r) => r.companyId === PERSONAL_B)).toMatchObject({ ownedByYou: false })
    expect(mock.findCall('companies', 'select')?.[0]).toContain('company_members!inner(user_id, role)')
  })

  it("says when each company's trial ends, from one grouped read of the companies' grants", async () => {
    const ends = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString()
    mock.setTable('capability_grants', {
      data: [
        { id: 'g1', company_id: OWN, team_id: null, capability_key: 'ai', expires_at: ends, source: 'trial' },
        { id: 'g2', company_id: PERSONAL_B, team_id: null, capability_key: 'ai', expires_at: ends, source: 'trial' },
        { id: 'g3', company_id: PERSONAL_B, team_id: null, capability_key: 'ai', expires_at: null, source: 'stripe' },
      ],
      error: null,
    })
    const rows = await listTakeInCandidates(service, { userId: 'user-1', teamId: 'byra-1' })
    expect(rows.find((r) => r.companyId === OWN)?.trialEndsAt).toBe(ends)
    // A company that pays is not on a trial, whatever its trial rows say.
    expect(rows.find((r) => r.companyId === PERSONAL_B)?.trialEndsAt).toBeNull()
    expect(mock.findCalls('capability_grants', 'in').filter(([column]) => column === 'company_id')).toEqual([
      ['company_id', [OWN, PERSONAL_B, ASKED_ELSEWHERE]],
    ])
  })

  it('does not count an ask made by someone who no longer runs the byrå', async () => {
    mock.setTable('company_team_transfer_requests', { data: [{ company_id: OWN, team_id: 'byra-1', requested_by: 'gone', status: 'pending' }], error: null })
    const rows = await listTakeInCandidates(service, { userId: 'user-1', teamId: 'byra-1' })
    expect(rows.find((r) => r.companyId === OWN)).toMatchObject({ pending: false, declined: false })
  })
})

describe('requestTakeIn', () => {
  it('opens an ask for a candidate', async () => {
    const result = await requestTakeIn(service, { userId: 'user-1', teamId: 'byra-1', companyId: OWN })
    expect(result).toMatchObject({ ok: true, created: true, candidate: { companyId: OWN, pending: true } })
    expect(mock.payloads('company_team_transfer_requests', 'insert')).toEqual([{ company_id: OWN, team_id: 'byra-1', requested_by: 'user-1' }])
  })

  it('opens nothing twice', async () => {
    mock.setTable('company_team_transfer_requests', { data: [{ company_id: OWN, team_id: 'byra-1', requested_by: 'user-1', status: 'pending' }], error: null })
    const result = await requestTakeIn(service, { userId: 'user-1', teamId: 'byra-1', companyId: OWN })
    expect(result).toMatchObject({ ok: true, created: false })
    expect(mock.payloads('company_team_transfer_requests', 'insert')).toEqual([])
  })

  it("refuses another byrå's client as not found", async () => {
    mock.setTable('company_members', { data: { user_id: 'user-1' }, error: null })
    mock.setTable('company_team_transfer_requests', [{ data: [], error: null }, { data: [], error: null }])
    const result = await requestTakeIn(service, { userId: 'user-1', teamId: 'byra-1', companyId: OTHER_BYRA_CLIENT })
    expect(result).toEqual({ ok: false, reason: 'not_found' })
    expect(mock.payloads('company_team_transfer_requests', 'insert')).toEqual([])
  })

  it('asks nothing while the pause after a no runs', async () => {
    mock.setTable('company_team_transfer_requests', { data: [{ company_id: OWN, team_id: 'byra-1', status: 'declined', decided_at: new Date().toISOString() }], error: null })
    const result = await requestTakeIn(service, { userId: 'user-1', teamId: 'byra-1', companyId: OWN })
    expect(result).toEqual({ ok: false, reason: 'declined' })
    expect(mock.payloads('company_team_transfer_requests', 'insert')).toEqual([])
  })

  it('says another byrå waits on the owner', async () => {
    mock.setTable('company_members', { data: { user_id: 'user-1' }, error: null })
    const result = await requestTakeIn(service, { userId: 'user-1', teamId: 'byra-1', companyId: ASKED_ELSEWHERE })
    expect(result).toEqual({ ok: false, reason: 'pending_elsewhere' })
  })

  it("reads a lost race on the one-pending index as another byrå's ask", async () => {
    mock.setTable('company_team_transfer_requests', [
      { data: [], error: null },
      { data: null, error: { message: 'duplicate key', code: '23505' } as never },
      { data: { id: 'req-9', team_id: 'byra-3', requested_by: 'someone' }, error: null },
    ])
    const result = await requestTakeIn(service, { userId: 'user-1', teamId: 'byra-1', companyId: OWN })
    expect(result).toEqual({ ok: false, reason: 'pending_elsewhere' })
  })

  it("reads a lost race with a colleague at the same byrå as already asked, with no second mail", async () => {
    mock.setTable('company_team_transfer_requests', [
      { data: [], error: null },
      { data: null, error: { message: 'duplicate key', code: '23505' } as never },
      { data: { id: 'req-9', team_id: 'byra-1', requested_by: 'user-2' }, error: null },
    ])
    const result = await requestTakeIn(service, { userId: 'user-1', teamId: 'byra-1', companyId: OWN })
    expect(result).toMatchObject({ ok: true, created: false, candidate: { companyId: OWN, pending: true } })
    expect(mock.payloads('company_team_transfer_requests', 'update')).toEqual([])
  })

  it('takes over the open ask of someone who no longer runs the byrå, so the owner is mailed again', async () => {
    mock.setTable('company_team_transfer_requests', [
      { data: [{ company_id: OWN, team_id: 'byra-1', requested_by: 'gone', status: 'pending' }], error: null },
      { data: null, error: { message: 'duplicate key', code: '23505' } as never },
      { data: { id: 'req-9', team_id: 'byra-1', requested_by: 'gone' }, error: null },
      { data: [{ id: 'req-9' }], error: null },
    ])
    const result = await requestTakeIn(service, { userId: 'user-1', teamId: 'byra-1', companyId: OWN })
    expect(result).toMatchObject({ ok: true, created: true, candidate: { companyId: OWN, pending: true } })
    expect(mock.payloads('company_team_transfer_requests', 'update')).toEqual([{ requested_by: 'user-1' }])
    const filters = mock.findCalls('company_team_transfer_requests', 'eq').map((a) => a.join('='))
    expect(filters).toEqual(expect.arrayContaining(['id=req-9', 'status=pending', 'requested_by=gone']))
  })
})

describe('requestTakeIn for a company the byrå person owns', () => {
  const owned = companies.map((c) => (c.id === OWN ? { ...c, company_members: [{ user_id: 'user-1', role: 'owner' }] } : c))

  beforeEach(() => {
    mock.setTable('companies', { data: owned, error: null })
    mock.setTable('rpc:accept_company_team_transfer', { data: 'byra-1', error: null })
  })

  it('moves the company at once through an ask and the one function, and opens nothing to wait on', async () => {
    mock.setTable('company_team_transfer_requests', [
      { data: [], error: null },
      { data: { id: 'req-new' }, error: null },
      { data: { id: 'req-new', status: 'pending' }, error: null },
    ])
    const result = await requestTakeIn(service, { userId: 'user-1', teamId: 'byra-1', companyId: OWN })
    expect(result).toMatchObject({ ok: true, created: false, moved: true, candidate: { companyId: OWN, ownedByYou: true, pending: false } })
    expect(mock.payloads('company_team_transfer_requests', 'insert')).toEqual([{ company_id: OWN, team_id: 'byra-1', requested_by: 'user-1' }])
    expect(mock.findCall('rpc:accept_company_team_transfer', 'rpc')).toEqual([{ p_request_id: 'req-new', p_user_id: 'user-1' }])
  })

  it("answers the owner's own earlier ask instead of opening a second", async () => {
    mock.setTable('company_team_transfer_requests', [
      { data: [{ company_id: OWN, team_id: 'byra-1', requested_by: 'user-1', status: 'pending' }], error: null },
      { data: null, error: { message: 'duplicate key', code: '23505' } as never },
      { data: { id: 'req-old', team_id: 'byra-1', requested_by: 'user-1' }, error: null },
      { data: { id: 'req-old', status: 'pending' }, error: null },
    ])
    const result = await requestTakeIn(service, { userId: 'user-1', teamId: 'byra-1', companyId: OWN })
    expect(result).toMatchObject({ ok: true, moved: true })
    expect(mock.payloads('company_team_transfer_requests', 'update')).toEqual([])
    expect(mock.findCall('rpc:accept_company_team_transfer', 'rpc')).toEqual([{ p_request_id: 'req-old', p_user_id: 'user-1' }])
  })

  it('takes over an open ask left by someone who no longer runs the byrå, so the function accepts it', async () => {
    mock.setTable('team_members', { data: [{ user_id: 'user-1' }], error: null })
    mock.setTable('company_team_transfer_requests', [
      { data: [{ company_id: OWN, team_id: 'byra-1', requested_by: 'gone', status: 'pending' }], error: null },
      { data: null, error: { message: 'duplicate key', code: '23505' } as never },
      { data: { id: 'req-9', team_id: 'byra-1', requested_by: 'gone' }, error: null },
      { data: null, error: null },
      { data: { id: 'req-9', status: 'pending' }, error: null },
    ])
    const result = await requestTakeIn(service, { userId: 'user-1', teamId: 'byra-1', companyId: OWN })
    expect(result).toMatchObject({ ok: true, moved: true })
    expect(mock.payloads('company_team_transfer_requests', 'update')).toEqual([{ requested_by: 'user-1' }])
  })

  it("leaves another byrå's open ask alone", async () => {
    mock.setTable('company_team_transfer_requests', [
      { data: [], error: null },
      { data: null, error: { message: 'duplicate key', code: '23505' } as never },
      { data: { id: 'req-9', team_id: 'byra-3', requested_by: 'someone' }, error: null },
    ])
    const result = await requestTakeIn(service, { userId: 'user-1', teamId: 'byra-1', companyId: OWN })
    expect(result).toEqual({ ok: false, reason: 'pending_elsewhere' })
    expect(mock.findCalls('rpc:accept_company_team_transfer', 'rpc')).toEqual([])
  })

  it("reads the function's refusal as refused", async () => {
    mock.setTable('company_team_transfer_requests', [
      { data: [], error: null },
      { data: { id: 'req-new' }, error: null },
      { data: { id: 'req-new', status: 'pending' }, error: null },
    ])
    mock.setTable('rpc:accept_company_team_transfer', { data: null, error: { message: 'already a byrå client', code: '22023' } as never })
    const result = await requestTakeIn(service, { userId: 'user-1', teamId: 'byra-1', companyId: OWN })
    expect(result).toMatchObject({ ok: false, reason: 'refused' })
  })
})

describe('readPendingTakeIn', () => {
  it("names the byrå and the person who asked", async () => {
    mock.setTable('company_team_transfer_requests', { data: { id: 'req-1', team_id: 'byra-1', requested_by: 'user-9', created_at: '2026-11-29T10:00:00Z' }, error: null })
    mock.setTable('teams', { data: { name: 'Byrån' }, error: null })
    mock.setTable('profiles', { data: { full_name: ' ', email: 'radgivare@byran.se' }, error: null })
    expect(await readPendingTakeIn(service, OWN)).toEqual({
      id: 'req-1',
      teamId: 'byra-1',
      byraName: 'Byrån',
      requestedBy: 'radgivare@byran.se',
      createdAt: '2026-11-29T10:00:00Z',
    })
  })

  it('is null without an open ask', async () => {
    mock.setTable('company_team_transfer_requests', { data: null, error: null })
    expect(await readPendingTakeIn(service, OWN)).toBeNull()
  })
})

describe('decideTakeIn', () => {
  const params = { requestId: 'req-1', companyId: OWN, userId: 'owner-1' }

  it('finds no ask on another company', async () => {
    mock.setTable('company_team_transfer_requests', { data: null, error: null })
    expect(await decideTakeIn(service, { ...params, decision: 'accept' })).toEqual({ ok: false, reason: 'not_found' })
    expect(mock.findCalls('company_team_transfer_requests', 'eq')).toContainEqual(['company_id', OWN])
  })

  it('refuses an answered ask', async () => {
    mock.setTable('company_team_transfer_requests', { data: { id: 'req-1', status: 'declined' }, error: null })
    expect(await decideTakeIn(service, { ...params, decision: 'accept' })).toEqual({ ok: false, reason: 'not_pending' })
  })

  it('moves the company on a yes, through the one function', async () => {
    mock.setTable('company_team_transfer_requests', { data: { id: 'req-1', status: 'pending' }, error: null })
    mock.setTable('rpc:accept_company_team_transfer', { data: 'byra-1', error: null })
    expect(await decideTakeIn(service, { ...params, decision: 'accept' })).toEqual({ ok: true })
    expect(mock.findCall('rpc:accept_company_team_transfer', 'rpc')).toEqual([{ p_request_id: 'req-1', p_user_id: 'owner-1' }])
  })

  it("reads the function's refusal as an ask that no longer holds", async () => {
    mock.setTable('company_team_transfer_requests', { data: { id: 'req-1', status: 'pending' }, error: null })
    mock.setTable('rpc:accept_company_team_transfer', { data: null, error: { message: 'already a byrå client', code: '22023' } as never })
    expect(await decideTakeIn(service, { ...params, decision: 'accept' })).toMatchObject({ ok: false, reason: 'refused' })
  })

  it('throws on any other failure', async () => {
    mock.setTable('company_team_transfer_requests', { data: { id: 'req-1', status: 'pending' }, error: null })
    mock.setTable('rpc:accept_company_team_transfer', { data: null, error: { message: 'connection lost', code: '08006' } as never })
    await expect(decideTakeIn(service, { ...params, decision: 'accept' })).rejects.toThrow('connection lost')
  })

  it('declines on a no', async () => {
    mock.setTable('company_team_transfer_requests', [{ data: { id: 'req-1', status: 'pending' }, error: null }, { data: [{ id: 'req-1' }], error: null }])
    expect(await decideTakeIn(service, { ...params, decision: 'decline' })).toEqual({ ok: true })
    expect(mock.payloads('company_team_transfer_requests', 'update')).toEqual([
      expect.objectContaining({ status: 'declined', decided_by: 'owner-1' }),
    ])
  })
})

describe('takeInNotice', () => {
  const candidate = (over: Partial<TakeInCandidate>): TakeInCandidate => ({
    companyId: OWN,
    name: 'Kundbolaget AB',
    orgNumber: null,
    pending: false,
    declined: false,
    ownedByYou: false,
    trialEndsAt: null,
    ...over,
  })

  it('counts the companies the byrå can act on now, with the soonest trial end among them', () => {
    expect(
      takeInNotice([
        candidate({ companyId: '1', trialEndsAt: '2026-12-20T10:00:00+00:00' }),
        candidate({ companyId: '2', ownedByYou: true, trialEndsAt: '2026-12-08T10:00:00+00:00' }),
        candidate({ companyId: '3' }),
        // Waiting on the owner, or refused lately: nothing to do now, and its trial is not the byrå's to count.
        candidate({ companyId: '4', pending: true, trialEndsAt: '2026-12-05T10:00:00+00:00' }),
        candidate({ companyId: '5', declined: true, trialEndsAt: '2026-12-05T10:00:00+00:00' }),
      ]),
    ).toEqual({ count: 3, soonestTrialEndsAt: '2026-12-08T10:00:00+00:00' })
  })

  it('has no trial date when none of them is on a trial', () => {
    expect(takeInNotice([candidate({})])).toEqual({ count: 1, soonestTrialEndsAt: null })
  })

  it('says nothing when there is nothing to take in', () => {
    expect(takeInNotice([])).toBeNull()
    expect(takeInNotice([candidate({ pending: true }), candidate({ declined: true })])).toBeNull()
  })
})
