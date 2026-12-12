import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import {
  readAgreementCovered,
  readByraAgreements,
  readByraSubscriptions,
  readCompanyPayer,
  readCompanyPayerState,
  readCompanyPays,
  subscriptionPays,
  subscriptionStarting,
} from '../paying'

const COMPANY = 'c0000000-0000-4000-8000-000000000001'
const ACTIVE = { isSandbox: false, status: 'active', customerId: 'cus_1', subscriptionId: 'sub_1' }

describe('subscriptionPays', () => {
  it('counts only an active subscription of its own, outside a sandbox', () => {
    expect(subscriptionPays(ACTIVE)).toBe(true)
    for (const status of ['trialing', 'past_due', 'canceled', null]) expect(subscriptionPays({ ...ACTIVE, status })).toBe(false)
    expect(subscriptionPays({ ...ACTIVE, subscriptionId: null })).toBe(false)
    expect(subscriptionPays({ ...ACTIVE, customerId: null })).toBe(false)
    expect(subscriptionPays({ ...ACTIVE, isSandbox: true })).toBe(false)
  })
})

describe('subscriptionStarting', () => {
  it('names only a trialing subscription of its own, outside a sandbox: one started during the trial, before its first charge', () => {
    const starting = { ...ACTIVE, status: 'trialing' }
    expect(subscriptionStarting(starting)).toBe(true)
    for (const status of ['active', 'past_due', 'canceled', null]) expect(subscriptionStarting({ ...starting, status })).toBe(false)
    expect(subscriptionStarting({ ...starting, subscriptionId: null })).toBe(false)
    expect(subscriptionStarting({ ...starting, customerId: null })).toBe(false)
    expect(subscriptionStarting({ ...starting, isSandbox: true })).toBe(false)
  })
})

describe('readCompanyPayerState', () => {
  it('has its own subscription as payer when it was started during the trial: the lines wait for its first payment', async () => {
    const db = createTableMockSupabase({
      company_subscriptions: { data: { status: 'trialing', stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_1' } },
      company_settings: { data: { is_sandbox: false } },
    })
    expect(await readCompanyPayerState(db.supabase as unknown as SupabaseClient, COMPANY)).toEqual({
      payer: { kind: 'subscription', firstChargePending: true },
      subscriptionStarting: false,
    })
    expect(await readCompanyPayer(db.supabase as unknown as SupabaseClient, COMPANY)).toEqual({ kind: 'subscription', firstChargePending: true })
  })

  it('has no payer for a trialing subscription of the demo company', async () => {
    const db = createTableMockSupabase({
      company_subscriptions: { data: { status: 'trialing', stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_1' } },
      company_settings: { data: { is_sandbox: true } },
    })
    expect(await readCompanyPayer(db.supabase as unknown as SupabaseClient, COMPANY)).toBeNull()
  })

  it('says nothing is starting for an active subscription or for none', async () => {
    const active = createTableMockSupabase({
      company_subscriptions: { data: { status: 'active', stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_1' } },
      company_settings: { data: { is_sandbox: false } },
    })
    expect(await readCompanyPayerState(active.supabase as unknown as SupabaseClient, COMPANY)).toEqual({ payer: { kind: 'subscription' }, subscriptionStarting: false })
    const none = createTableMockSupabase({ company_subscriptions: { data: null }, company_settings: { data: { is_sandbox: false } } })
    expect(await readCompanyPayerState(none.supabase as unknown as SupabaseClient, COMPANY)).toEqual({ payer: null, subscriptionStarting: false })
  })
})

describe('readCompanyPays', () => {
  it('reads the company\'s subscription and sandbox flag', async () => {
    const db = createTableMockSupabase({
      company_subscriptions: { data: { status: 'active', stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_1' } },
      company_settings: { data: { is_sandbox: false } },
    })
    expect(await readCompanyPays(db.supabase as unknown as SupabaseClient, COMPANY)).toBe(true)
    expect(db.findCall('company_subscriptions', 'eq')).toEqual(['company_id', COMPANY])
  })

  it('reads a company with no subscription row (a trial grant, a free period) as not paying', async () => {
    const db = createTableMockSupabase({ company_subscriptions: { data: null }, company_settings: { data: { is_sandbox: false } } })
    expect(await readCompanyPays(db.supabase as unknown as SupabaseClient, COMPANY)).toBe(false)
  })

  it('throws on a failed read instead of guessing', async () => {
    const db = createTableMockSupabase({ company_subscriptions: { data: null, error: { message: 'boom' } } })
    await expect(readCompanyPays(db.supabase as unknown as SupabaseClient, COMPANY)).rejects.toThrow(/company_subscriptions read failed/)
  })
})

describe('readCompanyPayer', () => {
  const byra = {
    company_subscriptions: { data: null },
    company_settings: { data: { is_sandbox: false } },
    companies: { data: { team_id: 'team-1' } },
    teams: { data: { name: 'Byrån AB', kind: 'byra' } },
  }

  it('names its own subscription first', async () => {
    const db = createTableMockSupabase({
      company_subscriptions: { data: { status: 'active', stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_1' } },
      company_settings: { data: { is_sandbox: false } },
    })
    expect(await readCompanyPayer(db.supabase as unknown as SupabaseClient, COMPANY)).toEqual({ kind: 'subscription' })
  })

  it('names the byrå for a client its active agreement covers', async () => {
    const db = createTableMockSupabase({ ...byra, capability_grants: { data: [{ expires_at: null }] } })
    expect(await readCompanyPayer(db.supabase as unknown as SupabaseClient, COMPANY)).toEqual({ kind: 'byra', teamName: 'Byrån AB' })
  })

  it('names the byrå for a client it pays for on its own subscription, after its agreement ended', async () => {
    // The team's manual grants ended; the company holds the byrå's grants itself.
    const bySource = (chain: { method: string; args: unknown[] }[]) =>
      chain.some((c) => c.method === 'eq' && c.args[0] === 'source' && c.args[1] === 'byra')
        ? { data: [{ expires_at: '2027-01-04T00:00:00Z' }] }
        : { data: [{ expires_at: '2026-01-01T00:00:00Z' }] }
    const db = createTableMockSupabase({ ...byra, capability_grants: bySource })
    expect(await readCompanyPayer(db.supabase as unknown as SupabaseClient, COMPANY)).toEqual({ kind: 'byra', teamName: 'Byrån AB' })
  })

  it("says the lines go on the byrå's subscription for a client the byrå pays for there while that subscription pays", async () => {
    const paid = {
      ...byra,
      capability_grants: { data: [{ expires_at: '2099-01-01T00:00:00Z' }] },
      byra_company_payers: { data: [{ company_id: COMPANY, team_id: 'team-1' }] },
    }
    const team = (status: string) => ({ data: [{ team_id: 'team-1', status, stripe_customer_id: 'cus_t', stripe_subscription_id: 'sub_t', stripe_price_id: 'price_b' }] })
    for (const status of ['active', 'trialing']) {
      const db = createTableMockSupabase({ ...paid, team_subscriptions: team(status) })
      expect(await readCompanyPayer(db.supabase as unknown as SupabaseClient, COMPANY)).toEqual({ kind: 'byra', teamName: 'Byrån AB', subscription: true })
      expect(db.findCalls('byra_company_payers', 'eq')).toContainEqual(['payer', 'byra'])
    }
    // Still its byrå's to pay, by hand: a subscription behind on a payment takes no lines.
    const behind = createTableMockSupabase({ ...paid, team_subscriptions: team('past_due') })
    expect(await readCompanyPayer(behind.supabase as unknown as SupabaseClient, COMPANY)).toEqual({ kind: 'byra', teamName: 'Byrån AB' })
    // Covered by the byrå's agreement, never chosen for its subscription.
    const agreementOnly = createTableMockSupabase({ ...byra, capability_grants: { data: [{ expires_at: null }] }, team_subscriptions: team('active') })
    expect(await readCompanyPayer(agreementOnly.supabase as unknown as SupabaseClient, COMPANY)).toEqual({ kind: 'byra', teamName: 'Byrån AB' })
  })

  it('throws when the byrå\'s choice cannot be read, instead of guessing where the lines go', async () => {
    const db = createTableMockSupabase({ ...byra, capability_grants: { data: [{ expires_at: null }] }, byra_company_payers: { data: null, error: { message: 'boom' } } })
    await expect(readCompanyPayer(db.supabase as unknown as SupabaseClient, COMPANY)).rejects.toThrow(/byra_company_payers read failed/)
  })

  it('has no payer for a byrå client whose agreement ended, nor for a sandbox', async () => {
    const ended = createTableMockSupabase({ ...byra, capability_grants: { data: [{ expires_at: '2026-01-01T00:00:00Z' }] } })
    expect(await readCompanyPayer(ended.supabase as unknown as SupabaseClient, COMPANY)).toBeNull()
    const sandbox = createTableMockSupabase({ ...byra, company_settings: { data: { is_sandbox: true } }, capability_grants: { data: [{ expires_at: null }] } })
    expect(await readCompanyPays(sandbox.supabase as unknown as SupabaseClient, COMPANY)).toBe(false)
  })
})

describe('readCompanyPayer for a company covered by an agreement of its own', () => {
  // Arcim's shape: a subscription cancelled months ago, every paid key granted by hand.
  const own = (grants: unknown[], subscription: unknown = { status: 'canceled', stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_1' }) =>
    createTableMockSupabase({
      company_subscriptions: { data: subscription },
      company_settings: { data: { is_sandbox: false } },
      companies: { data: { team_id: 'team-personal' } },
      teams: { data: { name: 'Personal', kind: 'personal' } },
      capability_grants: { data: grants },
    })
  const COMP = { capability_key: 'ai', source: 'comp', team_id: null, expires_at: null }

  it('names the agreement for a comp or manual grant, read off the company\'s own paid-key grants', async () => {
    const db = own([COMP, { capability_key: 'multi_user', source: 'comp', team_id: null, expires_at: null }])
    expect(await readCompanyPayerState(db.supabase as unknown as SupabaseClient, COMPANY)).toEqual({ payer: { kind: 'agreement' }, subscriptionStarting: false })
    expect(db.findCalls('capability_grants', 'eq')).toContainEqual(['company_id', COMPANY])
    const manual = own([{ ...COMP, source: 'manual', expires_at: '2099-01-01T00:00:00Z' }], null)
    expect(await readCompanyPayer(manual.supabase as unknown as SupabaseClient, COMPANY)).toEqual({ kind: 'agreement' })
  })

  it('has no payer for a trial, a seat or an agreement that ended', async () => {
    for (const grant of [
      { ...COMP, source: 'trial', expires_at: '2099-01-01T00:00:00Z' },
      { ...COMP, capability_key: 'multi_user' },
      { ...COMP, source: 'manual', expires_at: '2026-01-01T00:00:00Z' },
    ]) {
      expect(await readCompanyPayer(own([grant]).supabase as unknown as SupabaseClient, COMPANY)).toBeNull()
    }
  })

  it('keeps its own subscription first, and a sandbox without a payer', async () => {
    const subscribed = own([COMP], { status: 'active', stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_1' })
    expect(await readCompanyPayer(subscribed.supabase as unknown as SupabaseClient, COMPANY)).toEqual({ kind: 'subscription' })
    const sandbox = createTableMockSupabase({ company_subscriptions: { data: null }, company_settings: { data: { is_sandbox: true } }, capability_grants: { data: [COMP] } })
    expect(await readCompanyPayer(sandbox.supabase as unknown as SupabaseClient, COMPANY)).toBeNull()
  })

  it('throws on a failed grants read instead of guessing', async () => {
    const db = createTableMockSupabase({
      company_subscriptions: { data: null },
      company_settings: { data: { is_sandbox: false } },
      capability_grants: { data: null, error: { message: 'boom' } },
    })
    await expect(readCompanyPayer(db.supabase as unknown as SupabaseClient, COMPANY)).rejects.toThrow(/capability_grants read failed/)
  })
})

describe('readAgreementCovered', () => {
  it('names the companies a live agreement grant covers', async () => {
    const db = createTableMockSupabase({
      capability_grants: {
        data: [
          { company_id: 'c1', capability_key: 'ai', source: 'comp', team_id: null, expires_at: null },
          { company_id: 'c2', capability_key: 'ai', source: 'trial', team_id: null, expires_at: null },
          { company_id: 'c2', capability_key: 'multi_user', source: 'manual', team_id: null, expires_at: null },
          { company_id: 'c3', capability_key: 'ai', source: 'stripe', team_id: null, expires_at: null },
        ],
      },
    })
    expect(await readAgreementCovered(db.supabase as unknown as SupabaseClient, ['c1', 'c2', 'c3'])).toEqual(new Set(['c1']))
  })

  it('throws on a failed read rather than bill nobody', async () => {
    const db = createTableMockSupabase({ capability_grants: { data: null, error: { message: 'boom' } } })
    await expect(readAgreementCovered(db.supabase as unknown as SupabaseClient, ['c1'])).rejects.toThrow(/capability_grants read failed/)
  })

  it('reads every grant of a hundred companies, past the 1000 rows one PostgREST answer holds', async () => {
    const companies = Array.from({ length: 100 }, (_, i) => `c${String(i).padStart(3, '0')}`)
    // In id order: eleven trial grants for each company first, then the one
    // agreement grant that covers the last company.
    const trial = companies.flatMap((company, c) =>
      Array.from({ length: 11 }, (_, k) => ({ id: `g${String(c * 11 + k).padStart(5, '0')}`, company_id: company, capability_key: 'ai', source: 'trial', team_id: null, expires_at: null })),
    )
    const rows = [...trial, { id: 'g99999', company_id: 'c099', capability_key: 'ai', source: 'manual', team_id: null, expires_at: null }]
    const ranges: Array<[number, number]> = []
    const orders: unknown[][] = []
    // PostgREST's max-rows: at most 1000 rows per answer, without an error;
    // .range() picks the page.
    const service = {
      from: () => {
        let range: [number, number] = [0, rows.length - 1]
        const builder = {
          select: () => builder,
          in: () => builder,
          order: (...args: unknown[]) => {
            orders.push(args)
            return builder
          },
          range: (from: number, to: number) => {
            range = [from, to]
            ranges.push(range)
            return builder
          },
          then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
            Promise.resolve({ data: rows.slice(range[0], Math.min(range[1] + 1, range[0] + 1000)), error: null }).then(resolve, reject),
        }
        return builder
      },
    }
    expect(await readAgreementCovered(service as unknown as SupabaseClient, companies)).toEqual(new Set(['c099']))
    expect(ranges).toEqual([
      [0, 999],
      [1000, 1999],
    ])
    expect(orders).toContainEqual(['id', { ascending: true }])
  })
})

describe('readByraAgreements', () => {
  it('maps each covered client to its byrå, leaving personal teams and seat grants out', async () => {
    const db = createTableMockSupabase({
      companies: { data: [{ id: 'c1', team_id: 't1' }, { id: 'c2', team_id: 't2' }, { id: 'c3', team_id: null }] },
      teams: { data: [{ id: 't1', name: 'Byrån AB', kind: 'byra' }, { id: 't2', name: 'Eget', kind: 'personal' }] },
      capability_grants: { data: [{ team_id: 't1', expires_at: null }, { team_id: 't2', expires_at: null }] },
    })
    expect(await readByraAgreements(db.supabase as unknown as SupabaseClient, ['c1', 'c2', 'c3'])).toEqual(new Map([['c1', { teamId: 't1', teamName: 'Byrån AB' }]]))
    expect(db.findCalls('capability_grants', 'neq')).toContainEqual(['capability_key', 'multi_user'])
  })

  it('maps a client the byrå pays for on its own subscription to its byrå', async () => {
    const bySource = (chain: { method: string; args: unknown[] }[]) =>
      chain.some((c) => c.method === 'eq' && c.args[0] === 'source' && c.args[1] === 'byra')
        ? { data: [{ company_id: 'c1', expires_at: '2027-01-04T00:00:00Z' }, { company_id: 'c4', expires_at: '2026-01-01T00:00:00Z' }] }
        : { data: [] }
    const db = createTableMockSupabase({
      companies: { data: [{ id: 'c1', team_id: 't1' }, { id: 'c4', team_id: 't1' }] },
      teams: { data: [{ id: 't1', name: 'Byrån AB', kind: 'byra' }] },
      capability_grants: bySource,
    })
    expect(await readByraAgreements(db.supabase as unknown as SupabaseClient, ['c1', 'c4'])).toEqual(new Map([['c1', { teamId: 't1', teamName: 'Byrån AB' }]]))
  })

  it("carries the byrå's subscription for a client the byrå pays for there, and none for a client under its agreement alone", async () => {
    const db = createTableMockSupabase({
      companies: { data: [{ id: 'c1', team_id: 't1' }, { id: 'c2', team_id: 't1' }] },
      teams: { data: [{ id: 't1', name: 'Byrån AB', kind: 'byra' }] },
      capability_grants: { data: [{ team_id: 't1', company_id: 'c1', expires_at: null }] },
      byra_company_payers: { data: [{ company_id: 'c1', team_id: 't1' }] },
      team_subscriptions: { data: [{ team_id: 't1', status: 'active', stripe_customer_id: 'cus_t', stripe_subscription_id: 'sub_t', stripe_price_id: 'price_b' }] },
    })
    expect(await readByraAgreements(db.supabase as unknown as SupabaseClient, ['c1', 'c2'])).toEqual(
      new Map([
        ['c1', { teamId: 't1', teamName: 'Byrån AB', subscription: { customerId: 'cus_t', subscriptionId: 'sub_t', priceId: 'price_b', firstChargePending: false } }],
        ['c2', { teamId: 't1', teamName: 'Byrån AB' }],
      ]),
    )
  })

  it('throws on a failed read rather than bill a byrå client to nobody', async () => {
    const db = createTableMockSupabase({ companies: { data: null, error: { message: 'boom' } } })
    await expect(readByraAgreements(db.supabase as unknown as SupabaseClient, ['c1'])).rejects.toThrow(/companies read failed/)
  })
})

describe('readByraSubscriptions', () => {
  const TEAM_OF = new Map([['c1', 't1'], ['c2', 't1'], ['c3', 't2']])
  const row = (over: Record<string, unknown> = {}) => ({ team_id: 't1', status: 'active', stripe_customer_id: 'cus_t', stripe_subscription_id: 'sub_t', stripe_price_id: 'price_b', ...over })
  const read = (payers: unknown[], teams: unknown[]) => {
    const db = createTableMockSupabase({ byra_company_payers: { data: payers }, team_subscriptions: { data: teams } })
    return { db, result: readByraSubscriptions(db.supabase as unknown as SupabaseClient, TEAM_OF) }
  }

  it("names the byrå's subscription for the clients the byrå chose to pay for, and for no other client of the byrå", async () => {
    const { db, result } = read([{ company_id: 'c1', team_id: 't1' }], [row()])
    expect(await result).toEqual(new Map([['c1', { customerId: 'cus_t', subscriptionId: 'sub_t', priceId: 'price_b', firstChargePending: false }]]))
    expect(db.findCall('byra_company_payers', 'in')).toEqual(['company_id', ['c1', 'c2', 'c3']])
    expect(db.findCalls('byra_company_payers', 'eq')).toContainEqual(['payer', 'byra'])
    // Only the teams of the chosen clients are read.
    expect(db.findCall('team_subscriptions', 'in')).toEqual(['team_id', ['t1']])
  })

  it("says the first charge is pending while the byrå's subscription is trialing", async () => {
    const { result } = read([{ company_id: 'c1', team_id: 't1' }], [row({ status: 'trialing' })])
    expect((await result).get('c1')).toEqual({ customerId: 'cus_t', subscriptionId: 'sub_t', priceId: 'price_b', firstChargePending: true })
  })

  it('takes no lines on a subscription that does not pay: behind, unpaid, incomplete, paused, ended, or without its Stripe ids', async () => {
    for (const over of [
      { status: 'past_due' },
      { status: 'unpaid' },
      { status: 'incomplete' },
      { status: 'incomplete_expired' },
      { status: 'paused' },
      { status: 'canceled' },
      { status: null },
      { stripe_subscription_id: null },
      { stripe_customer_id: null },
    ]) {
      const { result } = read([{ company_id: 'c1', team_id: 't1' }], [row(over)])
      expect(await result).toEqual(new Map())
    }
    // A byrå that only ever made a customer, or has no row at all.
    expect(await read([{ company_id: 'c1', team_id: 't1' }], []).result).toEqual(new Map())
  })

  it('leaves out a choice made by a byrå the company has since left, and reads no subscription for it', async () => {
    const { db, result } = read([{ company_id: 'c1', team_id: 't9' }], [row({ team_id: 't9' })])
    expect(await result).toEqual(new Map())
    expect(db.tables()).not.toContain('team_subscriptions')
  })

  it('throws on a failed read instead of guessing', async () => {
    const payers = createTableMockSupabase({ byra_company_payers: { data: null, error: { message: 'boom' } } })
    await expect(readByraSubscriptions(payers.supabase as unknown as SupabaseClient, TEAM_OF)).rejects.toThrow(/byra_company_payers read failed/)
    const teams = createTableMockSupabase({ byra_company_payers: { data: [{ company_id: 'c1', team_id: 't1' }] }, team_subscriptions: { data: null, error: { message: 'boom' } } })
    await expect(readByraSubscriptions(teams.supabase as unknown as SupabaseClient, TEAM_OF)).rejects.toThrow(/team_subscriptions read failed/)
  })
})
