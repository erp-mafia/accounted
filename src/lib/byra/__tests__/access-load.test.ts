import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'

const mocks = vi.hoisted(() => ({ membership: vi.fn() }))
vi.mock('@/lib/clients/fetch-client-overview', () => ({ getByraMembership: (...a: unknown[]) => mocks.membership(...a) }))

import { byraAccessHref, byraConnectionsReaching, keyReach, loadByraAccess } from '../access'

const session = createTableMockSupabase()
const service = createTableMockSupabase()
/** The table mock stands in for a client: only from() is read. */
const asClient = (mock: { supabase: unknown }) => mock.supabase as SupabaseClient

const key = (patch: Record<string, unknown>) => ({
  id: 'k',
  user_id: 'anna',
  name: 'MCP-klient (OAuth)',
  client: 'claude',
  scopes: ['reports:read', 'transactions:read', 'transactions:write'],
  mode: 'live',
  rate_limit_rpm: 100,
  last_used_at: '2026-12-18T10:00:00Z',
  created_at: '2026-10-01T10:00:00Z',
  company_id: null,
  service_account_id: null,
  agent_identity_id: null,
  ...patch,
})

beforeEach(() => {
  vi.clearAllMocks()
  session.reset()
  service.reset()
  mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'owner' })
  session.setTable('companies', { data: [{ id: 'c1', name: 'Hamnen' }, { id: 'c2', name: 'Sjöbris' }, { id: 'c3', name: 'Tallmo' }] })
  session.setTable('company_settings', { data: [] })
  session.setTable('team_members', { data: [{ user_id: 'anna', role: 'owner', all_companies: true }, { user_id: 'johan', role: 'member', all_companies: true }] })
  session.setTable('company_members', {
    data: [
      { id: '1', company_id: 'c1', user_id: 'anna', role: 'owner' },
      { id: '2', company_id: 'c2', user_id: 'anna', role: 'owner' },
      { id: '3', company_id: 'c3', user_id: 'anna', role: 'owner' },
      { id: '4', company_id: 'c1', user_id: 'johan', role: 'member' },
      { id: '5', company_id: 'c2', user_id: 'lina', role: 'owner' },
    ],
  })
  service.setTable('api_keys', (chain) => {
    const accounts = chain.some((c) => c.method === 'not')
    if (accounts) return { data: [key({ id: 'sa-key', user_id: 'anna', name: 'Lager', client: null, scopes: ['transactions:write'], company_id: 'c3', service_account_id: 'sa1' })] }
    return {
      data: [
        key({ id: 'claude-anna', agent_identity_id: 'ident-1' }),
        key({ id: 'payroll-key', name: 'Lönesystemet', client: null, scopes: ['payroll:read', 'payroll:write'] }),
        key({ id: 'chatgpt-johan', user_id: 'johan', client: 'chatgpt' }),
        key({ id: 'lina-gpt', user_id: 'lina', client: 'chatgpt' }),
        key({ id: 'elsewhere', user_id: 'johan', name: 'Annat', client: null }),
      ],
    }
  })
  service.setTable('service_accounts', { data: [{ id: 'sa1', name: 'Lager', sponsor_user_id: 'anna', company_id: 'c3' }] })
  service.setTable('api_key_companies', {
    data: [
      { api_key_id: 'payroll-key', company_id: 'c1', access: 'write' },
      { api_key_id: 'payroll-key', company_id: 'c2', access: 'write' },
      { api_key_id: 'elsewhere', company_id: 'not-a-client', access: 'write' },
      { api_key_id: 'chatgpt-johan', company_id: 'c1', access: 'read' },
    ],
  })
  service.setTable('agent_identities', { data: [{ id: 'ident-1', paused_at: '2026-12-18T09:00:00Z' }] })
  service.setTable('profiles', {
    data: [
      { id: 'anna', email: 'a@b.test', full_name: 'Anna Ek' },
      { id: 'johan', email: 'j@b.test', full_name: 'Johan Berg' },
      { id: 'lina', email: 'l@s.test', full_name: 'Lina Sjöberg' },
    ],
  })
})

describe('keyReach', () => {
  it('is the person’s clients, narrowed by the key’s company list', () => {
    expect(keyReach(['c1', 'c2'], null)).toEqual(['c1', 'c2'])
    expect(keyReach(['c1', 'c2'], ['C2'])).toEqual(['c2'])
    expect(keyReach(['c1'], [])).toEqual([])
  })
})

describe('loadByraAccess', () => {
  it('is null outside every byrå team', async () => {
    mocks.membership.mockResolvedValue(null)
    expect(await loadByraAccess(asClient(session), asClient(service), 'anna')).toBeNull()
  })

  it('tells a member it is for the owners and admins, and reads no key', async () => {
    mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'member' })
    expect(await loadByraAccess(asClient(session), asClient(service), 'johan')).toEqual(expect.objectContaining({ allowed: false }))
    expect(service.supabase.from).not.toHaveBeenCalled()
  })

  it('lists the people on each side with the clients they reach', async () => {
    const data = await loadByraAccess(asClient(session), asClient(service), 'anna')
    if (!data?.allowed) throw new Error('expected the picture')
    expect(data.people.map((p) => [p.name, p.side, p.role, p.companyIds.length])).toEqual([
      ['Anna Ek', 'byra', 'owner', 3],
      ['Lina Sjöberg', 'client', 'owner', 1],
      ['Johan Berg', 'byra', 'member', 1],
    ])
  })

  it('reaches clients by membership and company list, leaves out keys that reach none, and marks what stands out', async () => {
    const data = await loadByraAccess(asClient(session), asClient(service), 'anna')
    if (!data?.allowed) throw new Error('expected the picture')
    const byId = new Map(data.connections.map((c) => [c.id, c]))
    expect(byId.has('elsewhere')).toBe(false)

    expect(byId.get('claude-anna')).toEqual(expect.objectContaining({ actorType: 'mcp_oauth', companyIds: ['c1', 'c2', 'c3'], paused: true, reach: 'propose', side: 'byra' }))
    expect(byId.get('payroll-key')).toEqual(expect.objectContaining({ actorType: 'api_key', actorLabel: 'Lönesystemet', companyIds: ['c1', 'c2'], reach: 'self', personName: 'Anna Ek' }))
    expect(byId.get('payroll-key')?.permissions['payroll.write']).toBe('self')
    expect(byId.get('chatgpt-johan')).toEqual(expect.objectContaining({ companyIds: ['c1'], readOnly: true, reach: 'read' }))
    expect(byId.get('lina-gpt')).toEqual(expect.objectContaining({ side: 'client', companyIds: ['c2'] }))
    expect(byId.get('sa-key')).toEqual(expect.objectContaining({ actorType: 'service_account', actorLabel: 'Lager', companyIds: ['c3'], personName: 'Anna Ek' }))
  })

  it('reads keys only for the clients’ people and companies, never a hash', async () => {
    await loadByraAccess(asClient(session), asClient(service), 'anna')
    const selects = service.calls.filter((c) => c.table === 'api_keys' && c.method === 'select').map((c) => String(c.args[0]))
    expect(selects.every((s) => !s.includes('hash'))).toBe(true)
    const peopleRead = service.calls.find((c) => c.table === 'api_keys' && c.method === 'in' && c.args[0] === 'user_id')
    expect(new Set(peopleRead?.args[1] as string[])).toEqual(new Set(['anna', 'johan', 'lina']))
  })
})

describe('loadByraAccess: what the byrå limits', () => {
  const load = async () => {
    const data = await loadByraAccess(asClient(session), asClient(service), 'anna')
    if (!data?.allowed) throw new Error('not allowed')
    return data.connections
  }
  const claude = key({ id: 'k-limited', agent_identity_id: 'agent-1', scopes: ['reports:read', 'transactions:write', 'pending_operations:approve'] })
  const onlyKey = (row: ReturnType<typeof key>) =>
    service.setTable('api_keys', (chain) => ({ data: chain.some((c) => c.method === 'not') ? [] : [row] }))

  it('narrows what the connection may do, keeps what its key gives, and says the byrå may change it', async () => {
    onlyKey(claude)
    service.setTable('connection_limits', {
      data: [
        { id: 'l1', agent_identity_id: 'agent-1', company_id: null, paused: false, levels: { 'bookkeeping.write': 'propose' } },
        { id: 'l2', agent_identity_id: 'agent-1', company_id: 'c2', paused: true, levels: {} },
      ],
    })
    const [connection] = await load()
    expect(connection.granted['bookkeeping.write']).toBe('self')
    expect(connection.permissions['bookkeeping.write']).toBe('propose')
    expect(connection).toMatchObject({ paused: false, mayLimit: true, reach: 'propose' })
    expect(connection.limits).toEqual({ paused: false, levels: { 'bookkeeping.write': 'propose' }, exceptions: [{ companyId: 'c2', paused: true, levels: {} }] })
    expect(service.calls).toContainEqual(expect.objectContaining({ table: 'connection_limits', method: 'eq', args: ['team_id', 'team-1'] }))
  })

  it('tells a pause by the byrå from one by the person it acts for', async () => {
    onlyKey(claude)
    service.setTable('connection_limits', { data: [{ id: 'l1', agent_identity_id: 'agent-1', company_id: null, paused: true, levels: {} }] })
    service.setTable('agent_identities', { data: [{ id: 'agent-1', paused_at: null }] })
    expect((await load())[0]).toMatchObject({ paused: true, pausedByPerson: false })
    service.setTable('connection_limits', { data: [] })
    service.setTable('agent_identities', { data: [{ id: 'agent-1', paused_at: '2026-12-18T10:00:00Z' }] })
    expect((await load())[0]).toMatchObject({ paused: true, pausedByPerson: true })
  })

  it('leaves a client’s own connection to the client', async () => {
    onlyKey(key({ ...claude, user_id: 'lina' }))
    service.setTable('connection_limits', { data: [] })
    expect((await load())[0]).toMatchObject({ side: 'client', mayLimit: false })
  })

  it('shows the page without limits, and lets none be set, before the table is there', async () => {
    onlyKey(claude)
    service.setTable('connection_limits', { data: null, error: { code: 'PGRST205', message: 'not found' } })
    expect((await load())[0]).toMatchObject({ mayLimit: false, limits: { paused: false, levels: {}, exceptions: [] } })
  })

  it('throws on a level it does not understand, rather than show the connection as freer than it is', async () => {
    onlyKey(claude)
    service.setTable('connection_limits', { data: [{ id: 'l1', agent_identity_id: 'agent-1', company_id: null, paused: false, levels: { 'bookkeeping.write': 'maybe' } }] })
    await expect(load()).rejects.toThrow()
  })
})

describe('byraConnectionsReaching: who of the byrå reaches one client, for its Användare', () => {
  beforeEach(() => {
    service.setTable('companies', { data: { team_id: 'team-1' } })
    service.setTable('teams', { data: { id: 'team-1', name: 'Byrån', kind: 'byra' } })
    service.setTable('team_members', { data: [{ user_id: 'anna', role: 'owner', all_companies: true }, { user_id: 'johan', role: 'member', all_companies: true }] })
    service.setTable('company_members', {
      data: [
        { id: '1', company_id: 'c1', user_id: 'anna', role: 'owner' },
        { id: '4', company_id: 'c1', user_id: 'johan', role: 'member' },
        { id: '6', company_id: 'c1', user_id: 'lina', role: 'owner' },
      ],
    })
  })

  it('counts the byrå\'s own connections that reach the client, as Åtkomst lists them, and none of the client\'s', async () => {
    const reach = await byraConnectionsReaching(asClient(service), 'c1', 'anna')
    // Anna's AI sign-in and payroll key, Johan's read-only key: Lina's own key and the service account homed elsewhere are not the byrå's at c1.
    expect(reach).toEqual({ teamId: 'team-1', teamName: 'Byrån', connections: 3, viewerManagesByra: true })
    expect(service.calls).toContainEqual(expect.objectContaining({ table: 'companies', method: 'eq', args: ['id', 'c1'] }))
    expect(service.calls).toContainEqual(expect.objectContaining({ table: 'company_members', method: 'in', args: ['company_id', ['c1']] }))
    // Read on the service client only: the person asking need not be of the byrå.
    expect(session.supabase.from).not.toHaveBeenCalled()
  })

  it('says whether the person asking manages the byrå, and so may open its Åtkomst', async () => {
    expect((await byraConnectionsReaching(asClient(service), 'c1', 'johan'))?.viewerManagesByra).toBe(false)
    expect((await byraConnectionsReaching(asClient(service), 'c1', 'lina'))?.viewerManagesByra).toBe(false)

    // An admin limited to chosen clients does not.
    const teamRow = (all_companies: boolean) => ({ data: [{ user_id: 'anna', role: 'admin', all_companies }] })
    service.setTable('team_members', teamRow(true))
    expect((await byraConnectionsReaching(asClient(service), 'c1', 'anna'))?.viewerManagesByra).toBe(true)
    service.setTable('team_members', teamRow(false))
    expect((await byraConnectionsReaching(asClient(service), 'c1', 'anna'))?.viewerManagesByra).toBe(false)
  })

  it('is null for a company that is not a byrå\'s client, and reads no key', async () => {
    service.setTable('teams', { data: { id: 'team-1', name: 'Anna', kind: 'personal' } })
    expect(await byraConnectionsReaching(asClient(service), 'c1', 'anna')).toBeNull()
    service.setTable('companies', { data: { team_id: null } })
    expect(await byraConnectionsReaching(asClient(service), 'c1', 'anna')).toBeNull()
    expect(service.calls.some((c) => c.table === 'api_keys')).toBe(false)
  })

  it('throws when the company read fails', async () => {
    service.setTable('companies', { data: null, error: { message: 'boom' } })
    await expect(byraConnectionsReaching(asClient(service), 'c1', 'anna')).rejects.toBeTruthy()
  })

  it('links to Åtkomst filtered to the client', () => {
    expect(byraAccessHref('c1')).toBe('/byra/access?client=c1')
  })
})
