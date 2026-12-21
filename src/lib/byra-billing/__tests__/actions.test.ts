import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type Stripe from 'stripe'
import { createRowsMockSupabase } from '@/tests/helpers'
import type { Logger } from '@/lib/logger'

const mailMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/email/send-byra-pay-request', () => ({ sendByraPayRequestMail: (...a: unknown[]) => mailMock(...a) }))

import { activateByraPays, readByraPayRequest, releaseByraPaidCompany, requestCompanyPays, stopByraPays } from '../actions'

const TEAM = '7e000000-0000-4000-8000-000000000001'
const OTHER_TEAM = '7e000000-0000-4000-8000-000000000002'
const A = 'c0000000-0000-4000-8000-00000000000a'
const B = 'c0000000-0000-4000-8000-00000000000b'
const ELSEWHERE = 'c0000000-0000-4000-8000-00000000000e'
const BYRA_OWNER = 'a0000000-0000-4000-8000-0000000000b1'
const CLIENT_OWNER = 'a0000000-0000-4000-8000-0000000000c1'
const NOW = Date.parse('2026-12-03T12:00:00Z')
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger

type Write = { table: string; method: string; row: unknown }

function world(opts: {
  payers?: Array<Record<string, unknown>>
  teamSubscription?: Record<string, unknown> | null
  licence?: Array<Record<string, unknown>>
  /** Companies' own subscriptions. */
  companySubscriptions?: Array<Record<string, unknown>>
  /** A payer row a delete removes, as the real table would (the rows mock applies no delete). */
  deletes?: string
  /** Another change replaced the row a stop or a reminder read: its conditional write finds nothing. */
  replaced?: boolean
  /** Another manager's change holds the byrå's subscription. */
  locked?: boolean
} = {}) {
  const writes: Write[] = []
  const payers = (opts.payers ?? []).map((row) => ({ ...row }))
  const db = createRowsMockSupabase(
    {
      companies: [
        { id: A, team_id: TEAM, archived_at: null, name: 'Bageriet AB' },
        { id: B, team_id: TEAM, archived_at: null, name: 'Cykelverkstan AB' },
        { id: ELSEWHERE, team_id: OTHER_TEAM, archived_at: null, name: 'Annans AB' },
      ],
      teams: [{ id: TEAM, name: 'Byrån AB', kind: 'byra' }],
      team_members: [{ team_id: TEAM, user_id: BYRA_OWNER }],
      company_members: [
        // The byrå person who made the company is its owner too.
        { company_id: A, user_id: BYRA_OWNER, role: 'owner' },
        { company_id: A, user_id: CLIENT_OWNER, role: 'owner' },
        { company_id: B, user_id: BYRA_OWNER, role: 'owner' },
      ],
      profiles: [
        { id: CLIENT_OWNER, email: 'Agare@Bageriet.se', deleted_at: null },
        { id: BYRA_OWNER, email: 'agare@byran.se', deleted_at: null },
      ],
      byra_company_payers: payers,
      team_subscriptions: opts.teamSubscription ? [{ ...opts.teamSubscription }] : [],
      company_subscriptions: (opts.companySubscriptions ?? []).map((row) => ({ ...row })),
      capability_grants: (opts.licence ?? [{ team_id: TEAM, source: 'manual', capability_key: 'ai', expires_at: '2026-12-31T22:59:59.000Z' }]).map((r) => ({ ...r })),
    },
    writes,
    {
      // Conditional writes answer the rows they matched, as PostgREST's .select() does.
      answerWrite: (write) => {
        if (write.table === 'byra_company_payers' && write.method === 'delete') {
          if (opts.replaced) return { data: [], error: null }
          if (opts.deletes) {
            const at = payers.findIndex((row) => row.company_id === opts.deletes)
            if (at >= 0) payers.splice(at, 1)
          }
          return { data: [{ company_id: opts.deletes ?? 'removed' }], error: null }
        }
        if (write.table === 'byra_company_payers' && write.method === 'update') {
          return { data: opts.replaced ? [] : [{ updated_at: '2026-12-03T12:00:01Z' }], error: null }
        }
        if (write.table === 'team_subscriptions' && write.method === 'update') {
          return { data: opts.locked ? [] : [{ team_id: TEAM }], error: null }
        }
        return undefined
      },
    },
  )
  return { db: db.supabase as unknown as SupabaseClient, writes, mock: db }
}

function subscription(status: string, quantity = 1): Stripe.Subscription {
  return {
    id: 'sub_team',
    status,
    customer: 'cus_team',
    metadata: { team_id: TEAM },
    default_payment_method: null,
    items: { data: [{ id: 'si_byra', quantity, price: { id: 'price_byra' }, current_period_end: Date.parse('2027-01-01T00:00:00Z') / 1000 }] },
  } as unknown as Stripe.Subscription
}

function stripeMock(live: Stripe.Subscription | null) {
  const retrieve = vi.fn(async () => {
    if (!live) throw Object.assign(new Error('No such subscription'), { code: 'resource_missing' })
    return live
  })
  // Read page after page (for await), as Stripe's list is.
  const list = vi.fn(() => ({
    async *[Symbol.asyncIterator]() {
      if (live) yield live
    },
  }))
  const update = vi.fn(async (_id: string, params: { items: Array<{ quantity: number }> }) => subscription(live?.status ?? 'active', params.items[0]!.quantity))
  const cancel = vi.fn(async () => subscription('canceled'))
  const customersCreate = vi.fn(async () => ({ id: 'cus_new' }))
  const sessionsCreate = vi.fn(async () => ({ url: 'https://checkout.stripe.test/s' }))
  const customersUpdate = vi.fn(async () => ({}))
  const stripe = {
    subscriptions: { retrieve, list, update, cancel },
    customers: { create: customersCreate, update: customersUpdate },
    checkout: { sessions: { create: sessionsCreate } },
  } as unknown as Stripe
  return { stripe, retrieve, update, cancel, customersCreate, customersUpdate, sessionsCreate }
}

const ACTIVATE = {
  teamId: TEAM,
  teamName: 'Byrån AB',
  companyId: B,
  userId: BYRA_OWNER,
  userEmail: 'agare@byran.se',
  appOrigin: 'https://app.test',
  locale: 'sv' as const,
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  vi.stubEnv('STRIPE_PRICE_BYRA_COMPANY', 'price_byra')
  mailMock.mockReset()
  mailMock.mockResolvedValue({ emailSent: true })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('activateByraPays', () => {
  it('adds the company to a subscription that charges, at once', async () => {
    const { db, writes } = world({
      payers: [{ company_id: A, team_id: TEAM, payer: 'byra', chosen_at: '2026-12-01T00:00:00Z' }],
      teamSubscription: { team_id: TEAM, stripe_customer_id: 'cus_team', stripe_subscription_id: 'sub_team', status: 'active' },
    })
    const { stripe, update, sessionsCreate } = stripeMock(subscription('active', 1))
    expect(await activateByraPays(db, stripe, ACTIVATE)).toEqual({ ok: true, kind: 'activated' })
    expect(writes).toContainEqual(
      expect.objectContaining({ table: 'byra_company_payers', method: 'upsert', row: expect.objectContaining({ company_id: B, payer: 'byra', chosen_by: BYRA_OWNER }) }),
    )
    expect(update).toHaveBeenCalledWith('sub_team', { items: [{ id: 'si_byra', quantity: 2 }], proration_behavior: 'create_prorations' })
    expect(sessionsCreate).not.toHaveBeenCalled()
    const granted = writes.filter((w) => w.table === 'capability_grants' && w.method === 'upsert').flatMap((w) => w.row as Array<{ company_id: string }>)
    expect(new Set(granted.map((g) => g.company_id))).toEqual(new Set([A, B]))
  })

  it('asks to try again when the subscription ended between its read and the hold, writing nothing', async () => {
    const { db, writes } = world({
      teamSubscription: { team_id: TEAM, stripe_customer_id: 'cus_team', stripe_subscription_id: 'sub_team', status: 'active' },
    })
    const { stripe, retrieve, update } = stripeMock(subscription('active', 1))
    retrieve.mockResolvedValueOnce(subscription('active', 1)).mockResolvedValueOnce(subscription('canceled', 1))
    expect(await activateByraPays(db, stripe, ACTIVATE)).toEqual({ ok: false, reason: 'busy' })
    expect(update).not.toHaveBeenCalled()
    expect(writes.some((w) => w.table === 'byra_company_payers')).toBe(false)
  })

  it('takes the choice back when Stripe refuses the new count, only while it is still the one written', async () => {
    const { db, writes, mock } = world({
      teamSubscription: { team_id: TEAM, stripe_customer_id: 'cus_team', stripe_subscription_id: 'sub_team', status: 'active' },
    })
    const { stripe, update } = stripeMock(subscription('active', 0))
    update.mockRejectedValue(new Error('card_declined'))
    await expect(activateByraPays(db, stripe, ACTIVATE)).rejects.toThrow('card_declined')
    expect(writes.filter((w) => w.table === 'byra_company_payers').map((w) => w.method)).toEqual(['upsert', 'delete'])
    // A newer choice made in between is not the row written, and stays.
    expect(mock.findCalls('byra_company_payers', 'eq').map((args) => args[0])).toContain('updated_at')
  })

  it('opens Stripe Checkout for the first company, its first charge at the test end', async () => {
    const { db, writes } = world()
    const { stripe, customersCreate, sessionsCreate } = stripeMock(null)
    expect(await activateByraPays(db, stripe, ACTIVATE)).toEqual({ ok: true, kind: 'checkout', url: 'https://checkout.stripe.test/s' })
    // The team's alone, so two admins at once and a renamed byrå get the one customer; name and email after.
    expect(customersCreate).toHaveBeenCalledWith({ metadata: { team_id: TEAM } }, { idempotencyKey: `byra-customer-${TEAM}` })
    expect(writes).toContainEqual(expect.objectContaining({ table: 'team_subscriptions', row: { team_id: TEAM, stripe_customer_id: 'cus_new' } }))
    const params = (sessionsCreate.mock.calls[0] as unknown[])[0] as Record<string, unknown> & { metadata: Record<string, string>; subscription_data: Record<string, unknown> }
    expect(params).toMatchObject({
      mode: 'subscription',
      customer: 'cus_new',
      line_items: [{ price: 'price_byra', quantity: 1 }],
      automatic_tax: { enabled: true },
      metadata: { team_id: TEAM, activate_company_id: B, chosen_by: BYRA_OWNER },
      success_url: 'https://app.test/settings/byra-billing?ctx=byra&access=paid',
      cancel_url: 'https://app.test/settings/byra-billing?ctx=byra',
    })
    // Never a company id: the webhook would read it as the company's own subscription.
    expect(params.metadata).not.toHaveProperty('company_id')
    expect(params.subscription_data).toEqual({ metadata: { team_id: TEAM, activate_company_id: B }, trial_end: Date.parse('2026-12-31T22:59:59.000Z') / 1000 })
    // Nothing is chosen until the card is in.
    expect(writes.some((w) => w.table === 'byra_company_payers')).toBe(false)
  })

  it('opens Checkout under the address of the person paying now, not the one a customer was first made with', async () => {
    const { db } = world({ teamSubscription: { team_id: TEAM, stripe_customer_id: 'cus_team', stripe_subscription_id: null } })
    const { stripe, customersCreate, customersUpdate, sessionsCreate } = stripeMock(null)
    // The access token still carries the address the account had before.
    expect((await activateByraPays(db, stripe, { ...ACTIVATE, userEmail: 'gammal@byran.se' })).ok).toBe(true)
    expect(customersCreate).not.toHaveBeenCalled()
    expect(customersUpdate).toHaveBeenCalledWith('cus_team', { email: 'agare@byran.se' })
    expect(customersUpdate.mock.invocationCallOrder[0]!).toBeLessThan(sessionsCreate.mock.invocationCallOrder[0]!)
  })

  it("waits for Stripe's earliest allowed charge when the test ends within two days, never charging days it covers", async () => {
    const { db } = world({ licence: [{ team_id: TEAM, source: 'manual', capability_key: 'ai', expires_at: '2026-12-04T12:00:00.000Z' }] })
    const { stripe, sessionsCreate } = stripeMock(null)
    await activateByraPays(db, stripe, ACTIVATE)
    const params = (sessionsCreate.mock.calls[0] as unknown[])[0] as { subscription_data: Record<string, unknown> }
    expect(params.subscription_data).toEqual({ metadata: { team_id: TEAM, activate_company_id: B }, trial_end: Math.floor((NOW + 49 * 3600 * 1000) / 1000) })
  })

  it('adds nothing to a subscription whose payment has failed', async () => {
    const { db } = world({ teamSubscription: { team_id: TEAM, stripe_customer_id: 'cus_team', stripe_subscription_id: 'sub_team', status: 'past_due' } })
    const { stripe, update } = stripeMock(subscription('past_due'))
    expect(await activateByraPays(db, stripe, ACTIVATE)).toEqual({ ok: false, reason: 'payment_due' })
    expect(update).not.toHaveBeenCalled()
  })

  it('pays for no company that pays its own subscription, nor asks it to', async () => {
    const { db, writes } = world({
      companySubscriptions: [{ company_id: B, status: 'trialing' }, { company_id: A, status: 'active' }],
      teamSubscription: { team_id: TEAM, stripe_customer_id: 'cus_team', stripe_subscription_id: 'sub_team', status: 'active' },
    })
    const { stripe, update, sessionsCreate } = stripeMock(subscription('active', 1))
    expect(await activateByraPays(db, stripe, ACTIVATE)).toEqual({ ok: false, reason: 'company_pays' })
    expect(await requestCompanyPays(db, { teamId: TEAM, teamName: 'Byrån AB', userId: BYRA_OWNER, log, companyId: A })).toEqual({ ok: false, reason: 'company_pays' })
    expect(update).not.toHaveBeenCalled()
    expect(sessionsCreate).not.toHaveBeenCalled()
    expect(mailMock).not.toHaveBeenCalled()
    expect(writes).toEqual([])
  })

  it('asks once more when a second first activation meets the first one in flight', async () => {
    const { db } = world()
    const { stripe, customersCreate } = stripeMock(null)
    customersCreate.mockRejectedValueOnce(Object.assign(new Error('idempotent request in progress'), { statusCode: 409 }))
    expect(await activateByraPays(db, stripe, ACTIVATE)).toMatchObject({ ok: true, kind: 'checkout' })
    expect(customersCreate).toHaveBeenCalledTimes(2)
  })

  it('makes the one Stripe customer of a first activation sent twice', async () => {
    const { db } = world()
    const { stripe, customersCreate } = stripeMock(null)
    await activateByraPays(db, stripe, ACTIVATE)
    expect(customersCreate).toHaveBeenCalledWith(expect.anything(), { idempotencyKey: `byra-customer-${TEAM}` })
  })

  it('pays for nothing an open-ended agreement already covers', async () => {
    const { db, writes } = world({ licence: [{ team_id: TEAM, source: 'manual', capability_key: 'ai', expires_at: null }] })
    const { stripe, sessionsCreate, update } = stripeMock(null)
    expect(await activateByraPays(db, stripe, ACTIVATE)).toEqual({ ok: false, reason: 'agreement' })
    expect(await requestCompanyPays(db, { teamId: TEAM, teamName: 'Byrån AB', userId: BYRA_OWNER, log, companyId: A })).toEqual({ ok: false, reason: 'agreement' })
    expect(sessionsCreate).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()
    expect(mailMock).not.toHaveBeenCalled()
    expect(writes).toEqual([])
  })

  it("refuses another byrå's company and an installation without the price", async () => {
    const { db } = world()
    const { stripe } = stripeMock(null)
    expect(await activateByraPays(db, stripe, { ...ACTIVATE, companyId: ELSEWHERE })).toEqual({ ok: false, reason: 'not_client' })
    vi.stubEnv('STRIPE_PRICE_BYRA_COMPANY', '')
    expect(await activateByraPays(db, stripe, ACTIVATE)).toEqual({ ok: false, reason: 'not_configured' })
  })
})

describe('stopByraPays', () => {
  it('takes the company off the subscription, prorated', async () => {
    const { db, writes } = world({
      payers: [{ company_id: B, team_id: TEAM, payer: 'byra', chosen_at: '2026-12-01T00:00:00Z' }, { company_id: A, team_id: TEAM, payer: 'byra', chosen_at: '2026-12-01T00:00:00Z' }],
      teamSubscription: { team_id: TEAM, stripe_customer_id: 'cus_team', stripe_subscription_id: 'sub_team', status: 'active' },
      deletes: B,
    })
    const { stripe, update } = stripeMock(subscription('active', 2))
    expect(await stopByraPays(db, stripe, { teamId: TEAM, companyId: B })).toEqual({ ok: true })
    expect(writes).toContainEqual(expect.objectContaining({ table: 'byra_company_payers', method: 'delete' }))
    expect(update).toHaveBeenCalledWith('sub_team', { items: [{ id: 'si_byra', quantity: 1 }], proration_behavior: 'create_prorations' })
  })

  it('ends the subscription when the last company is stopped', async () => {
    const { db } = world({
      payers: [{ company_id: B, team_id: TEAM, payer: 'byra', chosen_at: '2026-12-01T00:00:00Z' }],
      teamSubscription: { team_id: TEAM, stripe_customer_id: 'cus_team', stripe_subscription_id: 'sub_team', status: 'active' },
      deletes: B,
    })
    const { stripe, cancel, update } = stripeMock(subscription('active', 1))
    expect(await stopByraPays(db, stripe, { teamId: TEAM, companyId: B })).toEqual({ ok: true })
    expect(cancel).toHaveBeenCalledWith('sub_team', { prorate: true, invoice_now: true })
    expect(update).not.toHaveBeenCalled()
  })

  it('leaves alone a choice made since it was read, and touches no Stripe', async () => {
    const { db } = world({
      payers: [{ company_id: B, team_id: TEAM, payer: 'byra', chosen_at: '2026-12-01T00:00:00Z' }],
      teamSubscription: { team_id: TEAM, stripe_customer_id: 'cus_team', stripe_subscription_id: 'sub_team', status: 'active' },
      replaced: true,
    })
    const { stripe, retrieve, update, cancel } = stripeMock(subscription('active', 1))
    expect(await stopByraPays(db, stripe, { teamId: TEAM, companyId: B })).toEqual({ ok: false, reason: 'not_paid_by_byra' })
    expect(retrieve).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()
    expect(cancel).not.toHaveBeenCalled()
  })

  it("waits for another manager's change to the subscription rather than count past it", async () => {
    const { db } = world({
      payers: [{ company_id: B, team_id: TEAM, payer: 'byra', chosen_at: '2026-12-01T00:00:00Z' }],
      teamSubscription: { team_id: TEAM, stripe_customer_id: 'cus_team', stripe_subscription_id: 'sub_team', status: 'active' },
      locked: true,
    })
    const { stripe, cancel } = stripeMock(subscription('active', 1))
    expect(await stopByraPays(db, stripe, { teamId: TEAM, companyId: B })).toEqual({ ok: false, reason: 'busy' })
    expect(cancel).not.toHaveBeenCalled()
    // An activation waits the same way.
    expect(await activateByraPays(db, stripe, ACTIVATE)).toEqual({ ok: false, reason: 'busy' })
  })

  it('puts the choice back when Stripe cannot be asked, so the byrå can stop it again', async () => {
    const { db, writes } = world({
      payers: [{ company_id: B, team_id: TEAM, payer: 'byra', chosen_by: BYRA_OWNER, chosen_at: '2026-12-01T00:00:00Z', requested_at: null }],
      teamSubscription: { team_id: TEAM, stripe_customer_id: 'cus_team', stripe_subscription_id: 'sub_team', status: 'active' },
    })
    const { stripe, retrieve } = stripeMock(subscription('active', 1))
    retrieve.mockRejectedValue(new Error('stripe down'))
    await expect(stopByraPays(db, stripe, { teamId: TEAM, companyId: B })).rejects.toThrow('stripe down')
    const payerWrites = writes.filter((w) => w.table === 'byra_company_payers')
    expect(payerWrites.map((w) => w.method)).toEqual(['delete', 'upsert'])
    expect(payerWrites[1]!.row).toMatchObject({ company_id: B, payer: 'byra', chosen_by: BYRA_OWNER })
    // The hold on the subscription is let go again.
    expect(writes.filter((w) => w.table === 'team_subscriptions').map((w) => w.row)).toEqual([
      { locked_until: expect.any(String) },
      { locked_until: null },
    ])
  })

  it('stops through a failed payment too, ending an unpaid subscription with its last company', async () => {
    const { db } = world({
      payers: [{ company_id: B, team_id: TEAM, payer: 'byra', chosen_at: '2026-12-01T00:00:00Z' }],
      teamSubscription: { team_id: TEAM, stripe_customer_id: 'cus_team', stripe_subscription_id: 'sub_team', status: 'unpaid' },
      deletes: B,
    })
    const { stripe, cancel } = stripeMock(subscription('unpaid', 1))
    expect(await stopByraPays(db, stripe, { teamId: TEAM, companyId: B })).toEqual({ ok: true })
    expect(cancel).toHaveBeenCalledWith('sub_team', { prorate: true, invoice_now: true })
  })

  it('answers for a company the byrå does not pay for', async () => {
    const { db } = world({ payers: [{ company_id: B, team_id: TEAM, payer: 'company', chosen_at: '2026-12-01T00:00:00Z' }] })
    const { stripe } = stripeMock(null)
    expect(await stopByraPays(db, stripe, { teamId: TEAM, companyId: B })).toEqual({ ok: false, reason: 'not_paid_by_byra' })
    expect(await stopByraPays(db, stripe, { teamId: TEAM, companyId: A })).toEqual({ ok: false, reason: 'not_paid_by_byra' })
  })
})

describe('requestCompanyPays', () => {
  const REQUEST = { teamId: TEAM, teamName: 'Byrån AB', userId: BYRA_OWNER, log }

  it("mails the client's own owners, never the byrå's people, with the test end", async () => {
    const { db, writes } = world()
    expect(await requestCompanyPays(db, { ...REQUEST, companyId: A })).toEqual({ ok: true, recipients: 1 })
    expect(mailMock).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        companyId: A,
        byraName: 'Byrån AB',
        recipients: ['agare@bageriet.se'],
        testEndsAt: '2026-12-31T22:59:59.000Z',
        chargeFrom: '2026-12-31T22:59:59.000Z',
        reminder: false,
      }),
    )
    // A first ask is an insert: of two managers at the same moment, one wins the row.
    expect(writes).toContainEqual(
      expect.objectContaining({
        table: 'byra_company_payers',
        method: 'insert',
        row: expect.objectContaining({ company_id: A, payer: 'company', requested_at: new Date(NOW).toISOString() }),
      }),
    )
  })

  it('refuses a company with nobody of its own to mail', async () => {
    const { db, writes } = world()
    expect(await requestCompanyPays(db, { ...REQUEST, companyId: B })).toEqual({ ok: false, reason: 'no_recipient' })
    expect(mailMock).not.toHaveBeenCalled()
    expect(writes).toEqual([])
  })

  it('reminds at most once a week', async () => {
    const recent = world({ payers: [{ company_id: A, team_id: TEAM, payer: 'company', chosen_at: '2026-12-01T00:00:00Z', requested_at: '2026-12-01T00:00:00.000Z' }] })
    expect(await requestCompanyPays(recent.db, { ...REQUEST, companyId: A })).toEqual({
      ok: false,
      reason: 'recently_requested',
      nextAt: '2026-12-08T00:00:00.000Z',
    })

    const due = world({ payers: [{ company_id: A, team_id: TEAM, payer: 'company', chosen_at: '2026-11-20T00:00:00Z', requested_at: '2026-11-25T00:00:00.000Z' }] })
    expect(await requestCompanyPays(due.db, { ...REQUEST, companyId: A })).toEqual({ ok: true, recipients: 1 })
    expect(mailMock).toHaveBeenCalledWith(due.db, expect.objectContaining({ reminder: true }))
    // The reminder claims the row it read and keeps the original choice.
    expect(due.writes[0]).toMatchObject({ method: 'update', row: { requested_at: new Date(NOW).toISOString() } })
  })

  it('sends one reminder when two managers ask at the same moment', async () => {
    const { db } = world({
      payers: [{ company_id: A, team_id: TEAM, payer: 'company', chosen_at: '2026-11-20T00:00:00Z', requested_at: '2026-11-25T00:00:00.000Z' }],
      replaced: true,
    })
    expect(await requestCompanyPays(db, { ...REQUEST, companyId: A })).toMatchObject({ ok: false, reason: 'recently_requested' })
    expect(mailMock).not.toHaveBeenCalled()
  })

  it('asks nothing of a company the byrå pays for', async () => {
    const { db } = world({ payers: [{ company_id: A, team_id: TEAM, payer: 'byra', chosen_at: '2026-12-01T00:00:00Z' }] })
    expect(await requestCompanyPays(db, { ...REQUEST, companyId: A })).toEqual({ ok: false, reason: 'already_byra' })
  })

  it('takes the ask back when the mail could not even be tried', async () => {
    mailMock.mockRejectedValue(new Error('profiles read failed'))
    const { db, writes } = world()
    expect(await requestCompanyPays(db, { ...REQUEST, companyId: A })).toEqual({ ok: false, reason: 'mail_failed' })
    expect(writes.filter((w) => w.table === 'byra_company_payers').map((w) => w.method)).toEqual(['insert', 'delete'])
  })

  it('takes the ask back when the mail did not go', async () => {
    mailMock.mockResolvedValue({ emailSent: false })
    const { db, writes } = world()
    expect(await requestCompanyPays(db, { ...REQUEST, companyId: A })).toEqual({ ok: false, reason: 'mail_failed' })
    expect(writes.filter((w) => w.table === 'byra_company_payers').map((w) => w.method)).toEqual(['insert', 'delete'])
  })
})

describe('readByraPayRequest', () => {
  it("answers the asking byrå's name and its test end", async () => {
    const { db } = world({ payers: [{ company_id: A, team_id: TEAM, payer: 'company', chosen_at: '2026-12-01T00:00:00Z' }] })
    expect(await readByraPayRequest(db, A)).toEqual({ teamName: 'Byrån AB', testEndsAt: '2026-12-31T22:59:59.000Z', chargeFrom: '2026-12-31T22:59:59.000Z' })
  })

  it('answers null once an open-ended agreement covers the company', async () => {
    const { db } = world({
      payers: [{ company_id: A, team_id: TEAM, payer: 'company', chosen_at: '2026-12-01T00:00:00Z' }],
      licence: [{ team_id: TEAM, source: 'manual', capability_key: 'ai', expires_at: null }],
    })
    expect(await readByraPayRequest(db, A)).toBeNull()
  })

  it('answers null without an ask, for a byrå that pays, and after the company left the byrå', async () => {
    expect(await readByraPayRequest(world().db, A)).toBeNull()
    expect(await readByraPayRequest(world({ payers: [{ company_id: A, team_id: TEAM, payer: 'byra', chosen_at: '' }] }).db, A)).toBeNull()
    expect(await readByraPayRequest(world({ payers: [{ company_id: ELSEWHERE, team_id: TEAM, payer: 'company', chosen_at: '' }] }).db, ELSEWHERE)).toBeNull()
  })
})

describe('releaseByraPaidCompany', () => {
  it('drops an ask without asking for Stripe at all', async () => {
    const { db, writes } = world({ payers: [{ company_id: A, team_id: TEAM, payer: 'company', chosen_at: '' }] })
    const stripeFactory = vi.fn(() => stripeMock(null).stripe)
    await releaseByraPaidCompany(db, stripeFactory, A)
    expect(writes).toEqual([expect.objectContaining({ table: 'byra_company_payers', method: 'delete' })])
    // An installation without a Stripe key deletes such a company as before.
    expect(stripeFactory).not.toHaveBeenCalled()
  })

  it('does nothing, and asks for no Stripe, for a company nobody chose for', async () => {
    const { db, writes } = world()
    const stripeFactory = vi.fn(() => stripeMock(null).stripe)
    await releaseByraPaidCompany(db, stripeFactory, A)
    expect(writes).toEqual([])
    expect(stripeFactory).not.toHaveBeenCalled()
  })

  it('takes a company the byrå pays for off its subscription', async () => {
    const { db, writes } = world({
      payers: [{ company_id: B, team_id: TEAM, payer: 'byra', chosen_at: '' }, { company_id: A, team_id: TEAM, payer: 'byra', chosen_at: '' }],
      teamSubscription: { team_id: TEAM, stripe_customer_id: 'cus_team', stripe_subscription_id: 'sub_team', status: 'active' },
      deletes: B,
    })
    const mock = stripeMock(subscription('active', 2))
    await releaseByraPaidCompany(db, () => mock.stripe, B)
    expect(writes).toContainEqual(expect.objectContaining({ table: 'byra_company_payers', method: 'delete' }))
    expect(mock.update).toHaveBeenCalledWith('sub_team', { items: [{ id: 'si_byra', quantity: 1 }], proration_behavior: 'create_prorations' })
  })
})

describe('releaseByraPaidCompany before the migration', () => {
  it('deletes the company as before when the table is not there yet', async () => {
    const { createTableMockSupabase } = await import('@/tests/helpers')
    const db = createTableMockSupabase({ byra_company_payers: { data: null, error: { code: 'PGRST205', message: 'not in the schema cache' } } })
    const stripeFactory = vi.fn()
    await expect(releaseByraPaidCompany(db.supabase as unknown as SupabaseClient, stripeFactory, A)).resolves.toBeUndefined()
    expect(stripeFactory).not.toHaveBeenCalled()
  })

  it('stops the delete on any other read failure', async () => {
    const { createTableMockSupabase } = await import('@/tests/helpers')
    const db = createTableMockSupabase({ byra_company_payers: { data: null, error: { code: '57014', message: 'statement timeout' } } })
    await expect(releaseByraPaidCompany(db.supabase as unknown as SupabaseClient, vi.fn(), A)).rejects.toThrow(/byra_company_payers read failed/)
  })
})
