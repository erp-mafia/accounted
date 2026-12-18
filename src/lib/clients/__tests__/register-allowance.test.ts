import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { reserveRegisterRead } from '../register-allowance'

const TEAM = '11111111-2222-4333-8444-555555555555'
const NOW = new Date('2026-12-17T12:00:00Z')

const rpc = vi.fn()
const filters = vi.fn()
let identified: { company_id: string }[] = []

/** The identities the query asks for, and the RPC beside them. */
function service(): Pick<SupabaseClient, 'from' | 'rpc'> {
  const chain: Record<string, unknown> = {}
  for (const method of ['select', 'eq', 'is', 'order']) {
    chain[method] = (...args: unknown[]) => {
      filters(method, ...args)
      return chain
    }
  }
  chain.range = async () => ({ data: identified, error: null })
  return { from: () => chain, rpc } as unknown as Pick<SupabaseClient, 'from' | 'rpc'>
}
const reserve = () => reserveRegisterRead(service(), TEAM, NOW)
const allowanceAsked = async () => {
  await reserve()
  return (rpc.mock.lastCall as [string, { p_purpose_cap: number }])[1].p_purpose_cap
}
const clients = (n: number) => Array.from({ length: n }, (_, i) => ({ company_id: `c-${i}` }))

beforeEach(() => {
  vi.clearAllMocks()
  identified = []
  rpc.mockResolvedValue({ data: { ok: true }, error: null })
})
afterEach(() => vi.unstubAllEnvs())

describe('reserveRegisterRead', () => {
  it('counts the read for the team and the quota cycle before the registers are asked', async () => {
    expect(await reserve()).toEqual({ ok: true })
    expect(rpc).toHaveBeenCalledWith('reserve_external_call', {
      p_provider: 'kyc_reads',
      p_cycle_start: '2026-11-22',
      p_purpose: 'team_11111111222243338444555555555555',
      p_purpose_cap: 10,
      // 200 calls, four to a read.
      p_total_cap: 50,
      p_subject: null,
      p_subject_day_cap: null,
    })
  })

  it('gives one more read per client whose firmatecknare identified, once per client, up to the ceiling', async () => {
    identified = [{ company_id: 'a' }, { company_id: 'a' }, { company_id: 'b' }]
    expect(await allowanceAsked()).toBe(12)
    identified = clients(40)
    expect(await allowanceAsked()).toBe(25)
  })

  it("counts only a firmatecknare's identification, for a live client of the team", async () => {
    await reserve()
    expect(filters).toHaveBeenCalledWith('eq', 'team_id', TEAM)
    expect(filters).toHaveBeenCalledWith('eq', 'signatory', true)
    expect(filters).toHaveBeenCalledWith('eq', 'companies.team_id', TEAM)
    expect(filters).toHaveBeenCalledWith('is', 'companies.archived_at', null)
  })

  it("refuses when the team's reads are used, with when new ones come and whether a client can give one more", async () => {
    rpc.mockResolvedValue({ data: { ok: false, scope: 'purpose' }, error: null })
    expect(await reserve()).toEqual({ ok: false, scope: 'team', limit: { allowance: 10, can_earn: true, frees_on: '2026-12-22' } })
    identified = clients(20)
    expect(await reserve()).toMatchObject({ limit: { allowance: 25, can_earn: false } })
  })

  it('refuses when the shared reads are used, and takes an answer it cannot read as no', async () => {
    for (const data of [{ ok: false, scope: 'total' }, null, {}]) {
      rpc.mockResolvedValue({ data, error: null })
      expect(await reserve()).toEqual({ ok: false, scope: 'pool' })
    }
  })

  it('throws when the read cannot be counted: nothing is read uncounted', async () => {
    rpc.mockResolvedValue({ data: null, error: { code: 'PGRST202', message: 'no function' } })
    await expect(reserve()).rejects.toMatchObject({ code: 'PGRST202' })
  })

  it('reads both numbers from the environment', async () => {
    vi.stubEnv('TIC_KYC_READS_PER_TEAM', '2')
    vi.stubEnv('TIC_KYC_READS_PER_TEAM_MAX', '3')
    expect(await allowanceAsked()).toBe(2)
    identified = clients(9)
    expect(await allowanceAsked()).toBe(3)
  })
})
