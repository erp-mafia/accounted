import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import type { RegisterFacts } from '@/lib/company-lookup/register-facts'

const registry = vi.hoisted(() => ({ fetchRegisterFacts: vi.fn() }))
vi.mock('@/lib/company-lookup/register-facts', () => registry)

const limit = vi.hoisted(() => ({ checkRateLimit: vi.fn() }))
vi.mock('@/lib/auth/rate-limit-http', () => limit)

import { loadLinkedRegisterChecks, loadRegisterCheck, registerAskAllowed, runRegisterCheck } from '../register-check'

const NOW = new Date('2026-12-17T12:00:00Z')
const SCOPE = { teamId: 'team-1', companyId: 'company-1' }
const FACTS: RegisterFacts = {
  name: 'Exempel AB',
  org_number: '5560360793',
  active: true,
  business: null,
  signatories: null,
  remarks: [],
  people: [],
  beneficial_owners: { statement: null, registered_on: null, owners: [{ name: 'Anna Ägare', extent: null }] },
}
const row = (checked_at: string, org_number = '5560360793') => ({ id: 'check-1', org_number, facts: FACTS, checked_at })

const session = createTableMockSupabase()
const service = createTableMockSupabase()
const asClient = (mock: typeof session) => mock.supabase as unknown as SupabaseClient
const run = () => runRegisterCheck(asClient(session), asClient(service), SCOPE, 'user-1', NOW)

beforeEach(() => {
  vi.clearAllMocks()
  session.reset()
  service.reset()
  session.setTable('byra_client_register_checks', { data: [] })
  service.setTable('companies', { data: { org_number: '556036-0793' } })
  service.setTable('company_settings', { data: null })
  service.setTable('byra_client_register_checks', { data: { ...row('2026-12-17T12:00:00Z'), id: 'check-2' } })
  service.setTable('client_connect_identities', { data: [] })
  service.setTable('rpc:reserve_external_call', { data: { ok: true } })
  registry.fetchRegisterFacts.mockResolvedValue({ status: 'found', facts: FACTS })
})

describe('registerAskAllowed', () => {
  it('counts two asks about one client a day, for the team', async () => {
    limit.checkRateLimit.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false })
    expect([await registerAskAllowed(SCOPE), await registerAskAllowed(SCOPE)]).toEqual([true, false])
    expect(limit.checkRateLimit).toHaveBeenCalledWith({ prefix: 'kyc:register-check', identifier: 'team-1:company-1', maxRequests: 2, windowMs: 86_400_000 })
  })
})

describe('runRegisterCheck', () => {
  it('reads the registers by the client\'s own number and keeps the answer, by the service role', async () => {
    const result = await run()
    expect(result).toEqual({ status: 'checked', check: { id: 'check-2', facts: FACTS, checked_on: '2026-12-17' } })
    expect(registry.fetchRegisterFacts).toHaveBeenCalledWith('5560360793', { purpose: 'kyc' })
    expect(service.payloads('byra_client_register_checks', 'insert')).toEqual([
      { team_id: 'team-1', company_id: 'company-1', org_number: '5560360793', facts: FACTS, checked_by: 'user-1' },
    ])
    expect(session.findCall('byra_client_register_checks', 'insert')).toBeUndefined()
  })

  it('answers a check under four weeks old again without a new read, and counts none', async () => {
    session.setTable('byra_client_register_checks', { data: [row('2026-11-20T12:00:00Z')] })
    expect(await run()).toMatchObject({ status: 'checked', check: { id: 'check-1', checked_on: '2026-11-20' } })
    expect(registry.fetchRegisterFacts).not.toHaveBeenCalled()
    expect(service.findCall('rpc:reserve_external_call', 'rpc')).toBeUndefined()
  })

  it('reads again after four weeks, and when the client has another number now', async () => {
    session.setTable('byra_client_register_checks', { data: [row('2026-11-19T11:00:00Z')] })
    expect(await run()).toMatchObject({ check: { id: 'check-2' } })
    session.setTable('byra_client_register_checks', { data: [row('2026-12-17T11:00:00Z', '5590001003')] })
    expect(await run()).toMatchObject({ check: { id: 'check-2' } })
    expect(registry.fetchRegisterFacts).toHaveBeenCalledTimes(2)
  })

  it('asks nothing for an enskild firma, whose number is a personnummer, or without a number', async () => {
    service.setTable('companies', { data: { org_number: '190001019802' } })
    expect(await run()).toEqual({ status: 'not_applicable' })
    service.setTable('companies', { data: { org_number: null } })
    expect(await run()).toEqual({ status: 'not_applicable' })
    expect(registry.fetchRegisterFacts).not.toHaveBeenCalled()
  })

  it('keeps nothing when the registers give no answer', async () => {
    for (const answer of [{ status: 'not_found' }, { status: 'unavailable', reason: 'rate_limited' }]) {
      registry.fetchRegisterFacts.mockResolvedValue(answer)
      expect(await run()).toEqual(answer)
    }
    expect(service.findCall('byra_client_register_checks', 'insert')).toBeUndefined()
  })
})

describe("the byrå's allowance", () => {
  const reserved = () => service.calls.filter((c) => c.table === 'rpc:reserve_external_call' && c.method === 'rpc').map((c) => c.args)

  it('asks the registers nothing when the reads are used, and says when new ones come', async () => {
    service.setTable('rpc:reserve_external_call', { data: { ok: false, scope: 'purpose' } })
    expect(await run()).toEqual({ status: 'limit_reached', allowance: 10, can_earn: true, frees_on: '2026-12-22' })
    expect(registry.fetchRegisterFacts).not.toHaveBeenCalled()
    expect(reserved()).toHaveLength(1)
  })

  it("answers as a register that cannot be read when every byrå's shared reads are used", async () => {
    service.setTable('rpc:reserve_external_call', { data: { ok: false, scope: 'total' } })
    expect(await run()).toEqual({ status: 'unavailable', reason: 'rate_limited' })
    expect(registry.fetchRegisterFacts).not.toHaveBeenCalled()
  })
})

describe('loadRegisterCheck', () => {
  const load = () => loadRegisterCheck(asClient(session), asClient(service), SCOPE, NOW)

  it('says when a new assessment should read the registers', async () => {
    expect(await load()).toEqual({ check: null, due: true })
    session.setTable('byra_client_register_checks', { data: [row('2026-12-16T12:00:00Z')] })
    expect(await load()).toMatchObject({ check: { id: 'check-1' }, due: false })
    session.setTable('byra_client_register_checks', { data: [row('2026-11-01T12:00:00Z')] })
    expect(await load()).toMatchObject({ check: { id: 'check-1' }, due: true })
  })

  it('reads a missing table (code before its migration) as no check; another failure throws', async () => {
    session.setTable('byra_client_register_checks', { data: null, error: { code: 'PGRST205', message: 'no table' } })
    expect(await load()).toEqual({ check: null, due: true })
    session.setTable('byra_client_register_checks', { data: null, error: { code: '57014', message: 'timeout' } })
    await expect(load()).rejects.toThrow('byra_client_register_checks read failed')
  })
})

describe('loadLinkedRegisterChecks', () => {
  it('gives each record the check it rests on', async () => {
    session.setTable('byra_client_kyc', { data: [{ id: 'kyc-1', register_check_id: 'check-1' }, { id: 'kyc-2', register_check_id: 'gone' }] })
    session.setTable('byra_client_register_checks', { data: [row('2026-12-11T12:00:00Z')] })
    const linked = await loadLinkedRegisterChecks(asClient(session), SCOPE, ['kyc-1', 'kyc-2'])
    expect([...linked.keys()]).toEqual(['kyc-1'])
  })

  it('reads a missing column (code before its migration) as none', async () => {
    session.setTable('byra_client_kyc', { data: null, error: { code: '42703', message: 'no column' } })
    expect((await loadLinkedRegisterChecks(asClient(session), SCOPE, ['kyc-1'])).size).toBe(0)
  })
})
