import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type Stripe from 'stripe'
import { createRowsMockSupabase } from '@/tests/helpers'
import {
  applyTeamSubscription,
  byraPaidCompanyIds,
  handleTeamCheckoutCompleted,
  handleTeamSubscriptionEvent,
  moveCardToCustomer,
  syncTeamQuantity,
} from '../team-subscription'

const TEAM = '7e000000-0000-4000-8000-000000000001'
const OTHER_TEAM = '7e000000-0000-4000-8000-000000000002'
const A = 'c0000000-0000-4000-8000-00000000000a'
const B = 'c0000000-0000-4000-8000-00000000000b'
const C = 'c0000000-0000-4000-8000-00000000000c'
const LEFT = 'c0000000-0000-4000-8000-00000000000d'
const GONE = 'c0000000-0000-4000-8000-00000000000e'
const USER = 'a0000000-0000-4000-8000-0000000000f1'
const PERIOD_END = Date.parse('2027-01-01T00:00:00Z') / 1000

function subscription(fields: Partial<Record<string, unknown>> = {}, quantity = 2): Stripe.Subscription {
  return {
    id: 'sub_team',
    status: 'active',
    customer: 'cus_team',
    metadata: { team_id: TEAM },
    default_payment_method: null,
    items: { data: [{ id: 'si_byra', quantity, price: { id: 'price_byra' }, current_period_end: PERIOD_END }] },
    ...fields,
  } as unknown as Stripe.Subscription
}

type Write = { table: string; method: string; row: unknown }

function world(
  payers: Array<{ company_id: string; team_id: string; payer: string }>,
  grants: Array<Record<string, unknown>> = [],
  mirror: Array<Record<string, unknown>> = [],
  ownSubscriptions: Array<Record<string, unknown>> = [],
) {
  const writes: Write[] = []
  const db = createRowsMockSupabase(
    {
      companies: [
        { id: A, team_id: TEAM, archived_at: null },
        { id: B, team_id: TEAM, archived_at: null },
        { id: C, team_id: TEAM, archived_at: null },
        { id: LEFT, team_id: OTHER_TEAM, archived_at: null },
        { id: GONE, team_id: TEAM, archived_at: '2026-12-01T00:00:00Z' },
      ],
      byra_company_payers: payers.map((row) => ({ ...row })),
      capability_grants: grants,
      team_subscriptions: mirror,
      company_subscriptions: ownSubscriptions,
      teams: [{ id: TEAM, name: 'Byrån AB', kind: 'byra' }],
    },
    writes,
  )
  return { db: db.supabase as unknown as SupabaseClient, writes, calls: db }
}

function stripeMock(overrides: Record<string, unknown> = {}) {
  const update = vi.fn(async (id: string, params: { items?: Array<{ quantity: number }> }) =>
    subscription({ id }, params.items?.[0]?.quantity ?? 2),
  )
  const cancel = vi.fn(async (id: string) => subscription({ id, status: 'canceled' }))
  const retrieve = vi.fn(async (_id?: string) => subscription())
  // The byrå customer's subscriptions, for the duplicate sweep: none by default.
  // Read the way the code reads them, page after page (for await).
  let listed: Stripe.Subscription[] = []
  const list = Object.assign(
    vi.fn(() => ({
      async *[Symbol.asyncIterator]() {
        yield* listed
      },
    })),
    { set: (subs: Stripe.Subscription[]) => (listed = subs) },
  )
  const paymentMethodsRetrieve = vi.fn(async (id: string): Promise<{ id: string; created: number }> => ({ id, created: 0 }))
  const customersUpdate = vi.fn(async () => ({}))
  const customersRetrieve = vi.fn(async (): Promise<unknown> => ({ invoice_settings: { default_payment_method: null } }))
  return {
    stripe: {
      subscriptions: { update, cancel, retrieve, list },
      customers: { update: customersUpdate, retrieve: customersRetrieve },
      paymentMethods: { retrieve: paymentMethodsRetrieve },
      ...overrides,
    } as unknown as Stripe,
    update,
    cancel,
    retrieve,
    list,
    paymentMethodsRetrieve,
    customersUpdate,
    customersRetrieve,
  }
}

const grantWrites = (writes: Write[]) =>
  writes.filter((w) => w.table === 'capability_grants' && w.method === 'upsert').flatMap((w) => w.row as Array<Record<string, unknown>>)

beforeEach(() => {
  vi.stubEnv('STRIPE_PRICE_BYRA_COMPANY', 'price_byra')
})
afterEach(() => vi.unstubAllEnvs())

describe('byraPaidCompanyIds', () => {
  it('counts only the byrå-paid companies still its clients: not a company that left, not a deleted one, not an ask', async () => {
    const { db } = world([
      { company_id: A, team_id: TEAM, payer: 'byra' },
      { company_id: B, team_id: TEAM, payer: 'company' },
      { company_id: LEFT, team_id: TEAM, payer: 'byra' },
      { company_id: GONE, team_id: TEAM, payer: 'byra' },
    ])
    expect(await byraPaidCompanyIds(db, TEAM)).toEqual([A])
  })
})

describe('syncTeamQuantity', () => {
  it('leaves a subscription whose quantity already matches', async () => {
    const { db } = world([
      { company_id: A, team_id: TEAM, payer: 'byra' },
      { company_id: B, team_id: TEAM, payer: 'byra' },
    ])
    const { stripe, update } = stripeMock()
    const sub = subscription()
    expect(await syncTeamQuantity(db, stripe, TEAM, sub)).toBe(sub)
    expect(update).not.toHaveBeenCalled()
  })

  it('sets the byrå item to the number of companies, prorated', async () => {
    const { db } = world([
      { company_id: A, team_id: TEAM, payer: 'byra' },
      { company_id: B, team_id: TEAM, payer: 'byra' },
      { company_id: C, team_id: TEAM, payer: 'byra' },
    ])
    const { stripe, update } = stripeMock()
    const synced = await syncTeamQuantity(db, stripe, TEAM, subscription())
    expect(update).toHaveBeenCalledWith('sub_team', { items: [{ id: 'si_byra', quantity: 3 }], proration_behavior: 'create_prorations' })
    expect(synced.items.data[0]!.quantity).toBe(3)
  })

  it('ends the subscription, credited, when the byrå stopped its last company: no quantity of 0 is ever set', async () => {
    const { db } = world([])
    const { stripe, update, cancel } = stripeMock()
    const synced = await syncTeamQuantity(db, stripe, TEAM, subscription(), { endWhenEmpty: true })
    expect(update).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledWith('sub_team', { prorate: true, invoice_now: true })
    expect(synced.status).toBe('canceled')
  })

  it('ends a subscription left without companies once its first company is no longer on its way', async () => {
    const { db } = world([])
    const { stripe, cancel } = stripeMock()
    // The company it was bought for has left the byrå.
    await syncTeamQuantity(db, stripe, TEAM, subscription({ metadata: { team_id: TEAM, activate_company_id: LEFT } }, 1))
    expect(cancel).toHaveBeenCalledWith('sub_team', { prorate: true, invoice_now: true })
  })

  it('waits for the first company even when the byrå had asked it to pay itself before', async () => {
    // The row says 'company' until the completion makes it 'byra'.
    const { db } = world([{ company_id: A, team_id: TEAM, payer: 'company' }])
    const { stripe, cancel } = stripeMock()
    const sub = subscription({ metadata: { team_id: TEAM, activate_company_id: A } }, 1)
    expect(await syncTeamQuantity(db, stripe, TEAM, sub)).toBe(sub)
    expect(cancel).not.toHaveBeenCalled()
  })

  it('ends a subscription whose completion was handled and whose companies are all gone', async () => {
    const { db } = world([])
    const { stripe, cancel } = stripeMock()
    // No company named: the completion took the name off.
    await syncTeamQuantity(db, stripe, TEAM, subscription({ metadata: { team_id: TEAM } }, 1))
    expect(cancel).toHaveBeenCalledWith('sub_team', { prorate: true, invoice_now: true })
  })

  it('leaves a subscription with no company yet alone otherwise: its first company may still be on its way', async () => {
    const { db } = world([])
    const { stripe, update, cancel } = stripeMock()
    // Bought for A, still a client and not yet added: its completion is on its way, however late.
    const sub = subscription({ metadata: { team_id: TEAM, activate_company_id: A } }, 1)
    expect(await syncTeamQuantity(db, stripe, TEAM, sub)).toBe(sub)
    expect(update).not.toHaveBeenCalled()
    expect(cancel).not.toHaveBeenCalled()
  })

  it("keeps counting on a byrå's own item after the byrå price changes: it stays on the price it subscribed on", async () => {
    const { db } = world([
      { company_id: A, team_id: TEAM, payer: 'byra' },
      { company_id: B, team_id: TEAM, payer: 'byra' },
    ])
    const { stripe, update } = stripeMock()
    const onOldPrice = subscription({ items: { data: [{ id: 'si_old', quantity: 1, price: { id: 'price_before' }, current_period_end: PERIOD_END }] } })
    await syncTeamQuantity(db, stripe, TEAM, onOldPrice)
    expect(update).toHaveBeenCalledWith('sub_team', { items: [{ id: 'si_old', quantity: 2 }], proration_behavior: 'create_prorations' })
  })

  it('refuses a change the subscription would not charge for when it has no byrå item', async () => {
    const { db } = world([{ company_id: A, team_id: TEAM, payer: 'byra' }])
    const { stripe } = stripeMock()
    const twoItems = subscription({
      items: {
        data: [
          { id: 'si_x', quantity: 1, price: { id: 'price_x' }, current_period_end: PERIOD_END },
          { id: 'si_y', quantity: 1, price: { id: 'price_y' }, current_period_end: PERIOD_END },
        ],
      },
    })
    await expect(syncTeamQuantity(db, stripe, TEAM, twoItems, { strict: true })).rejects.toThrow(/no byrå item/)
    // A webhook event only logs it.
    await expect(syncTeamQuantity(db, stripe, TEAM, twoItems)).resolves.toBe(twoItems)
  })

  it('never touches an ended subscription', async () => {
    const { db } = world([{ company_id: A, team_id: TEAM, payer: 'byra' }])
    const { stripe, update, cancel } = stripeMock()
    await syncTeamQuantity(db, stripe, TEAM, subscription({ status: 'canceled' }))
    expect(update).not.toHaveBeenCalled()
    expect(cancel).not.toHaveBeenCalled()
  })
})

describe('applyTeamSubscription', () => {
  it('mirrors the subscription and grants every paid capability to the companies the byrå pays for', async () => {
    const { db, writes } = world([
      { company_id: A, team_id: TEAM, payer: 'byra' },
      { company_id: B, team_id: TEAM, payer: 'company' },
    ])
    await applyTeamSubscription(db, TEAM, subscription({}, 1))

    const mirror = writes.find((w) => w.table === 'team_subscriptions')!.row as Record<string, unknown>
    expect(mirror).toMatchObject({ team_id: TEAM, stripe_customer_id: 'cus_team', stripe_subscription_id: 'sub_team', status: 'active', quantity: 1 })
    expect(mirror.current_period_end).toBe('2027-01-01T00:00:00.000Z')

    const granted = grantWrites(writes)
    expect(new Set(granted.map((g) => g.company_id))).toEqual(new Set([A]))
    expect(granted.every((g) => g.source === 'byra')).toBe(true)
    expect(granted.map((g) => g.capability_key)).toContain('bank_sync')
    // Three days past the period end, as for a company's own subscription.
    expect(granted[0]!.expires_at).toBe('2027-01-04T00:00:00.000Z')
  })

  it('ends the byrå grants of a company it no longer pays for', async () => {
    const { db, writes, calls } = world(
      [{ company_id: A, team_id: TEAM, payer: 'byra' }],
      [
        { id: 'g1', company_id: A, capability_key: 'ai', source: 'byra', expires_at: null },
        { id: 'g2', company_id: C, capability_key: 'ai', source: 'byra', expires_at: null },
      ],
    )
    await applyTeamSubscription(db, TEAM, subscription({}, 1))
    const ended = calls.findCalls('capability_grants', 'delete')
    expect(ended).toHaveLength(1)
    const filters = calls.findCalls('capability_grants', 'eq')
    expect(filters).toContainEqual(['company_id', C])
    expect(filters).not.toContainEqual(['company_id', A])
    expect(writes.some((w) => w.table === 'byra_company_payers')).toBe(false)
  })

  it('ends the grants of a former client too when the subscription ends', async () => {
    // The company left the byrå; only its row still says the byrå paid for it.
    const { db, calls } = world(
      [{ company_id: LEFT, team_id: TEAM, payer: 'byra' }],
      [{ id: 'g1', company_id: LEFT, capability_key: 'ai', source: 'byra', expires_at: null }],
    )
    await applyTeamSubscription(db, TEAM, subscription({ status: 'canceled' }))
    expect(calls.findCalls('capability_grants', 'eq')).toContainEqual(['company_id', LEFT])
  })

  it('finds a company whose end failed halfway, with only the seat still live', async () => {
    const { db, calls } = world([], [{ id: 'g1', company_id: C, capability_key: 'multi_user', source: 'byra', expires_at: null }])
    await applyTeamSubscription(db, TEAM, subscription({}, 1))
    expect(calls.findCalls('capability_grants', 'eq')).toContainEqual(['company_id', C])
  })

  it('ends the grants before it takes the choice away, so a failed end is found again', async () => {
    const { db, writes } = world(
      [{ company_id: A, team_id: TEAM, payer: 'byra' }],
      [{ id: 'g1', company_id: A, capability_key: 'ai', source: 'byra', expires_at: null }],
    )
    await applyTeamSubscription(db, TEAM, subscription({ status: 'canceled' }))
    const order = writes.map((w) => `${w.table}:${w.method}`)
    expect(order.indexOf('capability_grants:delete')).toBeGreaterThanOrEqual(0)
    expect(order.indexOf('capability_grants:delete')).toBeLessThan(order.indexOf('byra_company_payers:delete'))
  })

  it('takes the choice of companies with an ended subscription, and grants nothing', async () => {
    const { db, writes, calls } = world(
      [{ company_id: A, team_id: TEAM, payer: 'byra' }],
      [{ id: 'g1', company_id: A, capability_key: 'ai', source: 'byra', expires_at: null }],
    )
    await applyTeamSubscription(db, TEAM, subscription({ status: 'canceled' }))
    expect(writes).toContainEqual(expect.objectContaining({ table: 'byra_company_payers', method: 'delete' }))
    expect(grantWrites(writes)).toEqual([])
    expect(calls.findCalls('capability_grants', 'delete')).toHaveLength(1)
  })

  it('keeps access through a failed renewal (past_due) and the choice through an unpaid one', async () => {
    const pastDue = world([{ company_id: A, team_id: TEAM, payer: 'byra' }])
    await applyTeamSubscription(pastDue.db, TEAM, subscription({ status: 'past_due' }, 1))
    expect(grantWrites(pastDue.writes).map((g) => g.company_id)).toContain(A)

    const unpaid = world([{ company_id: A, team_id: TEAM, payer: 'byra' }])
    await applyTeamSubscription(unpaid.db, TEAM, subscription({ status: 'unpaid' }, 1))
    expect(grantWrites(unpaid.writes)).toEqual([])
    expect(unpaid.writes.some((w) => w.table === 'byra_company_payers')).toBe(false)
  })
})

describe('handleTeamCheckoutCompleted', () => {
  const session = (metadata: Record<string, string>) =>
    ({ mode: 'subscription', subscription: 'sub_team', metadata }) as unknown as Stripe.Checkout.Session

  it('adds the company the checkout was opened for, moves the card to the customer and grants access', async () => {
    const { db, writes } = world([])
    const { stripe, retrieve, customersUpdate, update } = stripeMock()
    retrieve.mockResolvedValue(subscription({ default_payment_method: 'pm_card' }, 1))
    // After the payer row is written the count is 1, as the checkout's quantity.
    await handleTeamCheckoutCompleted(db, stripe, session({ team_id: TEAM, activate_company_id: A, chosen_by: USER }))

    expect(writes).toContainEqual(
      expect.objectContaining({ table: 'byra_company_payers', method: 'upsert', row: expect.objectContaining({ company_id: A, team_id: TEAM, payer: 'byra', chosen_by: USER }) }),
    )
    expect(customersUpdate).toHaveBeenCalledWith('cus_team', { invoice_settings: { default_payment_method: 'pm_card' } })
    expect(update).toHaveBeenCalledWith('sub_team', { default_payment_method: '' })
    expect(grantWrites(writes).map((g) => g.company_id)).toContain(A)
  })

  it('adds the company to the oldest subscription when a second checkout completes, and ends the other, credited', async () => {
    const { db, writes } = world(
      [{ company_id: A, team_id: TEAM, payer: 'byra' }],
      [],
      [{ team_id: TEAM, stripe_customer_id: 'cus_team', stripe_subscription_id: 'sub_first', status: 'active' }],
    )
    const { stripe, retrieve, list, cancel, update } = stripeMock()
    const first = subscription({ id: 'sub_first', created: 1000 }, 1)
    const second = subscription({ id: 'sub_second', created: 2000 }, 1)
    retrieve.mockResolvedValue(second)
    // Listed newest first, as Stripe lists them: the oldest is kept all the same.
    list.set([second, first])
    await handleTeamCheckoutCompleted(db, stripe, { mode: 'subscription', subscription: 'sub_second', metadata: { team_id: TEAM, activate_company_id: B } } as unknown as Stripe.Checkout.Session)

    expect(list).toHaveBeenCalledWith({ customer: 'cus_team', limit: 100 })
    expect(cancel).toHaveBeenCalledWith('sub_second', { prorate: true, invoice_now: true })
    expect(cancel).not.toHaveBeenCalledWith('sub_first', expect.anything())
    expect(update).toHaveBeenCalledWith('sub_first', { items: [{ id: 'si_byra', quantity: 2 }], proration_behavior: 'create_prorations' })
    expect(writes.find((w) => w.table === 'team_subscriptions')?.row).toMatchObject({ stripe_subscription_id: 'sub_first' })
  })

  it('lets two completions at once end the same duplicate without failing', async () => {
    const { db } = world([{ company_id: A, team_id: TEAM, payer: 'byra' }])
    const { stripe, retrieve, list, cancel } = stripeMock()
    const first = subscription({ id: 'sub_first', created: 1000 }, 1)
    const second = subscription({ id: 'sub_second', created: 2000 }, 1)
    retrieve.mockResolvedValue(first)
    list.set([second, first])
    cancel.mockRejectedValueOnce(Object.assign(new Error('No such subscription'), { code: 'resource_missing' }))
    await expect(
      handleTeamCheckoutCompleted(db, stripe, { mode: 'subscription', subscription: 'sub_first', metadata: { team_id: TEAM, activate_company_id: A } } as unknown as Stripe.Checkout.Session),
    ).resolves.toBeUndefined()
  })

  it("takes the first company's name off the subscription once the completion has handled it", async () => {
    const { db } = world([])
    const { stripe, retrieve, update } = stripeMock()
    retrieve.mockResolvedValue(subscription({ metadata: { team_id: TEAM, activate_company_id: A } }, 1))
    await handleTeamCheckoutCompleted(db, stripe, session({ team_id: TEAM, activate_company_id: A }))
    expect(update).toHaveBeenCalledWith('sub_team', { metadata: { activate_company_id: '' } })
  })

  it('goes on when the name cannot be taken off a subscription that has ended meanwhile', async () => {
    const { db } = world([])
    const { stripe, retrieve, update } = stripeMock()
    retrieve
      .mockResolvedValueOnce(subscription({ metadata: { team_id: TEAM, activate_company_id: A } }, 1))
      .mockResolvedValue(subscription({ status: 'canceled' }, 1))
    update.mockRejectedValueOnce(new Error('canceled subscriptions cannot be updated'))
    await expect(handleTeamCheckoutCompleted(db, stripe, session({ team_id: TEAM, activate_company_id: A }))).resolves.toBeUndefined()
  })

  it('fails, to be delivered again, when the name cannot be taken off a live subscription', async () => {
    const { db } = world([])
    const { stripe, retrieve, update } = stripeMock()
    retrieve.mockResolvedValue(subscription({ metadata: { team_id: TEAM, activate_company_id: A } }, 1))
    update.mockRejectedValueOnce(new Error('stripe down'))
    await expect(handleTeamCheckoutCompleted(db, stripe, session({ team_id: TEAM, activate_company_id: A }))).rejects.toThrow('stripe down')
  })

  it('reads the subscription again rather than apply a copy that predates its end', async () => {
    const { db, writes } = world([])
    const { stripe, retrieve } = stripeMock()
    retrieve
      .mockResolvedValueOnce(subscription({ metadata: { team_id: TEAM, activate_company_id: A } }, 1))
      .mockResolvedValueOnce(subscription({ status: 'canceled' }, 1))
    await handleTeamCheckoutCompleted(db, stripe, session({ team_id: TEAM, activate_company_id: A }))
    expect(retrieve).toHaveBeenCalledTimes(2)
    expect(writes.find((w) => w.table === 'team_subscriptions')?.row).toMatchObject({ status: 'canceled' })
  })

  it('makes the card entered at a new checkout the default, over the card an ended subscription left', async () => {
    const { db } = world([])
    const { stripe, retrieve, customersRetrieve, customersUpdate } = stripeMock()
    customersRetrieve.mockResolvedValue({ invoice_settings: { default_payment_method: 'pm_expired' } })
    retrieve.mockResolvedValue(subscription({ default_payment_method: 'pm_new' }, 1))
    await handleTeamCheckoutCompleted(db, stripe, session({ team_id: TEAM, activate_company_id: A }))
    expect(customersUpdate).toHaveBeenCalledWith('cus_team', { invoice_settings: { default_payment_method: 'pm_new' } })
  })

  it('adds no company that started to pay itself while the card was entered, and ends the subscription', async () => {
    const { db, writes } = world([], [], [], [{ company_id: A, status: 'active' }])
    const { stripe, retrieve, cancel } = stripeMock()
    retrieve.mockResolvedValue(subscription({ metadata: { team_id: TEAM, activate_company_id: A } }, 1))
    await handleTeamCheckoutCompleted(db, stripe, session({ team_id: TEAM, activate_company_id: A }))
    expect(writes.some((w) => w.table === 'byra_company_payers' && w.method === 'upsert')).toBe(false)
    expect(cancel).toHaveBeenCalledWith('sub_team', { prorate: true, invoice_now: true })
  })

  it('adds no company that is not the byrå client, and ends the subscription that has nothing to pay for', async () => {
    const { db, writes } = world([])
    const { stripe, retrieve, cancel } = stripeMock()
    retrieve.mockResolvedValue(subscription({ created: Math.floor(Date.now() / 1000) - 5 }, 1))
    await handleTeamCheckoutCompleted(db, stripe, session({ team_id: TEAM, activate_company_id: LEFT }))
    expect(writes.some((w) => w.table === 'byra_company_payers' && w.method === 'upsert')).toBe(false)
    expect(cancel).toHaveBeenCalledWith('sub_team', { prorate: true, invoice_now: true })
  })

  it('ignores a session without a team', async () => {
    const { db, writes } = world([])
    const { stripe, retrieve } = stripeMock()
    await handleTeamCheckoutCompleted(db, stripe, session({}))
    expect(retrieve).not.toHaveBeenCalled()
    expect(writes).toEqual([])
  })
})

describe('handleTeamSubscriptionEvent', () => {
  it('settles the quantity and applies the state for the team the metadata names', async () => {
    const { db, writes } = world([{ company_id: A, team_id: TEAM, payer: 'byra' }])
    const { stripe, update } = stripeMock()
    await handleTeamSubscriptionEvent(db, stripe, subscription({}, 2))
    expect(update).toHaveBeenCalledWith('sub_team', { items: [{ id: 'si_byra', quantity: 1 }], proration_behavior: 'create_prorations' })
    expect(writes.find((w) => w.table === 'team_subscriptions')).toBeDefined()
  })

  it('keeps a new subscription whose created event comes before its checkout completion', async () => {
    const { db, writes } = world([], [], [{ team_id: TEAM, stripe_customer_id: 'cus_team', stripe_subscription_id: null, status: null }])
    const { stripe, update, cancel } = stripeMock()
    await handleTeamSubscriptionEvent(db, stripe, subscription({ metadata: { team_id: TEAM, activate_company_id: A } }, 1))
    expect(cancel).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()
    expect(writes.find((w) => w.table === 'team_subscriptions')?.row).toMatchObject({ stripe_subscription_id: 'sub_team', status: 'active' })
  })

  it('ends a second subscription beside the one the byrå has, credited, and leaves the byrå as it was', async () => {
    const { db, writes } = world(
      [{ company_id: A, team_id: TEAM, payer: 'byra' }],
      [],
      [{ team_id: TEAM, stripe_customer_id: 'cus_team', stripe_subscription_id: 'sub_first', status: 'active' }],
    )
    const { stripe, retrieve, cancel } = stripeMock()
    retrieve.mockResolvedValue(subscription({ id: 'sub_first' }, 1))
    await handleTeamSubscriptionEvent(db, stripe, subscription({ id: 'sub_second' }, 1))
    expect(retrieve).toHaveBeenCalledWith('sub_first')
    expect(cancel).toHaveBeenCalledWith('sub_second', { prorate: true, invoice_now: true })
    expect(writes).toEqual([])
  })

  it('changes nothing for the late end of an old subscription, even while the current one is unpaid', async () => {
    const { db, writes } = world(
      [{ company_id: A, team_id: TEAM, payer: 'byra' }],
      [],
      [{ team_id: TEAM, stripe_customer_id: 'cus_team', stripe_subscription_id: 'sub_current', status: 'unpaid' }],
    )
    const { stripe, cancel } = stripeMock()
    await handleTeamSubscriptionEvent(db, stripe, subscription({ id: 'sub_old', status: 'canceled' }))
    expect(cancel).not.toHaveBeenCalled()
    expect(writes).toEqual([])
  })

  it('changes nothing for the late event of an old subscription that ended', async () => {
    const { db, writes } = world(
      [{ company_id: A, team_id: TEAM, payer: 'byra' }],
      [],
      [{ team_id: TEAM, stripe_customer_id: 'cus_team', stripe_subscription_id: 'sub_first', status: 'active' }],
    )
    const { stripe, retrieve, cancel } = stripeMock()
    retrieve.mockResolvedValue(subscription({ id: 'sub_first' }, 1))
    await handleTeamSubscriptionEvent(db, stripe, subscription({ id: 'sub_old', status: 'canceled' }))
    expect(cancel).not.toHaveBeenCalled()
    expect(writes).toEqual([])
  })

  it('takes over from a subscription that ended', async () => {
    const { db, writes } = world(
      [{ company_id: A, team_id: TEAM, payer: 'byra' }],
      [],
      [{ team_id: TEAM, stripe_customer_id: 'cus_team', stripe_subscription_id: 'sub_old', status: 'canceled' }],
    )
    const { stripe, retrieve, cancel } = stripeMock()
    retrieve.mockResolvedValue(subscription({ id: 'sub_old', status: 'canceled' }))
    await handleTeamSubscriptionEvent(db, stripe, subscription({ id: 'sub_new' }, 1))
    expect(cancel).not.toHaveBeenCalled()
    expect(writes.find((w) => w.table === 'team_subscriptions')?.row).toMatchObject({ stripe_subscription_id: 'sub_new' })
  })

  it('does nothing for a team that does not exist', async () => {
    const { db, writes } = world([])
    const { stripe, update } = stripeMock()
    await handleTeamSubscriptionEvent(db, stripe, subscription({ metadata: { team_id: '7e000000-0000-4000-8000-0000000000ff' } }))
    expect(update).not.toHaveBeenCalled()
    expect(writes).toEqual([])
  })
})

describe('moveCardToCustomer', () => {
  it("never puts an older card over the customer's default, and clears the subscription's own", async () => {
    const { stripe, customersUpdate, customersRetrieve, update } = stripeMock()
    customersRetrieve.mockResolvedValue({ invoice_settings: { default_payment_method: 'pm_new_from_portal' } })
    await moveCardToCustomer(stripe, subscription({ default_payment_method: 'pm_old' }))
    expect(customersUpdate).not.toHaveBeenCalled()
    expect(update).toHaveBeenCalledWith('sub_team', { default_payment_method: '' })
  })

  it('puts the newer card first on a later event: a new checkout card over one an ended subscription left', async () => {
    const { stripe, customersRetrieve, paymentMethodsRetrieve, customersUpdate } = stripeMock()
    customersRetrieve.mockResolvedValue({ invoice_settings: { default_payment_method: { id: 'pm_left', created: 1000 } } })
    paymentMethodsRetrieve.mockResolvedValue({ id: 'pm_entered', created: 2000 })
    await moveCardToCustomer(stripe, subscription({ default_payment_method: 'pm_entered' }))
    expect(customersUpdate).toHaveBeenCalledWith('cus_team', { invoice_settings: { default_payment_method: 'pm_entered' } })
  })

  it('keeps a card changed in the portal after the checkout card', async () => {
    const { stripe, customersRetrieve, paymentMethodsRetrieve, customersUpdate, update } = stripeMock()
    customersRetrieve.mockResolvedValue({ invoice_settings: { default_payment_method: { id: 'pm_portal', created: 3000 } } })
    paymentMethodsRetrieve.mockResolvedValue({ id: 'pm_checkout', created: 2000 })
    await moveCardToCustomer(stripe, subscription({ default_payment_method: 'pm_checkout' }))
    expect(customersUpdate).not.toHaveBeenCalled()
    expect(update).toHaveBeenCalledWith('sub_team', { default_payment_method: '' })
  })

  it('is made again on a later event when it failed before', async () => {
    const { db } = world([{ company_id: A, team_id: TEAM, payer: 'byra' }])
    const { stripe, update } = stripeMock()
    await handleTeamSubscriptionEvent(db, stripe, subscription({ default_payment_method: 'pm_card' }, 1))
    expect(update).toHaveBeenCalledWith('sub_team', { default_payment_method: '' })
  })

  it('never fails the event over the card', async () => {
    const { stripe, customersUpdate } = stripeMock()
    customersUpdate.mockRejectedValue(new Error('stripe down'))
    await expect(moveCardToCustomer(stripe, subscription({ default_payment_method: 'pm_card' }))).resolves.toBeUndefined()
  })

  it('does nothing when the subscription has no card of its own', async () => {
    const { stripe, customersUpdate } = stripeMock()
    await moveCardToCustomer(stripe, subscription())
    expect(customersUpdate).not.toHaveBeenCalled()
  })
})
