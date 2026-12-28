import { beforeEach, describe, expect, it, vi } from 'vitest'
import type Stripe from 'stripe'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'
import type { UsageKind } from '../kinds'

const countMock = vi.hoisted(() => vi.fn())
vi.mock('../counters', () => ({ countUsageByCompany: (...args: unknown[]) => countMock(...args) }))

import { closeUsagePeriod, invoiceLineDescription, previousUsagePeriod } from '../close-period'
import { usageLine } from '../kinds'

type Row = Record<string, unknown>

/** An in-memory service client: reads filter the table's rows, upserts are recorded. */
function fakeService(tables: Record<string, Row[]>) {
  const upserts: Row[] = []
  const from = (table: string) => {
    const filters: Array<(row: Row) => boolean> = []
    const builder = {
      select: () => builder,
      in: (column: string, values: unknown[]) => {
        filters.push((row) => values.includes(row[column]))
        return builder
      },
      eq: (column: string, value: unknown) => {
        filters.push((row) => row[column] === value)
        return builder
      },
      is: (column: string, value: unknown) => {
        filters.push((row) => (row[column] ?? null) === value)
        return builder
      },
      lt: (column: string, value: string) => {
        filters.push((row) => Date.parse(String(row[column])) < Date.parse(value))
        return builder
      },
      gt: (column: string, value: string) => {
        filters.push((row) => row[column] != null && Date.parse(String(row[column])) > Date.parse(value))
        return builder
      },
      neq: (column: string, value: unknown) => {
        filters.push((row) => row[column] !== value)
        return builder
      },
      order: () => builder,
      range: () => builder,
      upsert: (rows: Row[]) => {
        upserts.push(...rows)
        return Promise.resolve({ error: null })
      },
      then: (resolve: (value: { data: Row[]; error: null }) => unknown) =>
        resolve({ data: (tables[table] ?? []).filter((row) => filters.every((f) => f(row))), error: null }),
    }
    return builder
  }
  return { service: { from } as unknown as SupabaseClient, upserts }
}

function fakeStripe() {
  let item = 0
  const invoiceItemsCreate = vi.fn().mockImplementation(async () => ({ id: `ii_${++item}` }))
  // Stripe refuses these two together (parameters_exclusive), in these words.
  const invoicesCreate = vi.fn().mockImplementation(async (params: Record<string, unknown>) => {
    if ('subscription' in params && 'pending_invoice_items_behavior' in params) {
      throw new Error('You may only specify one of these parameters: pending_invoice_items_behavior, subscription.')
    }
    return { id: 'in_1' }
  })
  const finalizeInvoice = vi.fn().mockResolvedValue({ id: 'in_1', status: 'open' })
  // The byrå price as Stripe holds it: by the month unless a test says otherwise.
  const pricesRetrieve = vi.fn().mockImplementation(async (id: string) => ({ id, recurring: { interval: 'month', interval_count: 1 } }))
  // The company's subscription as Stripe holds it: charged to its card unless a test says otherwise.
  const subscriptionsRetrieve = vi.fn().mockImplementation(async (id: string) => ({ id, collection_method: 'charge_automatically', days_until_due: null }))
  const stripe = {
    invoices: { create: invoicesCreate, finalizeInvoice },
    invoiceItems: { create: invoiceItemsCreate },
    prices: { retrieve: pricesRetrieve },
    subscriptions: { retrieve: subscriptionsRetrieve },
  }
  return { stripe: stripe as unknown as Stripe, invoicesCreate, finalizeInvoice, invoiceItemsCreate, pricesRetrieve, subscriptionsRetrieve }
}

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() } as unknown as Logger

/** The month's counts by kind, and `before` what earlier months counted (for an amount included once). */
function counts(byKind: Partial<Record<UsageKind, Record<string, number>>>, before: Partial<Record<UsageKind, Record<string, number>>> = {}) {
  countMock.mockImplementation(async (_service: unknown, kind: UsageKind, _period: string, options?: { before?: boolean }) =>
    new Map(Object.entries((options?.before ? before : byKind)[kind] ?? {})),
  )
}

const PERIOD = '2026-09'
const monthly = { company_id: 'c1', status: 'active', stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_1', plan: 'monthly' }
const yearly = { ...monthly, plan: 'yearly' }
const consent = (kind: UsageKind, unit_price_ore: number) => ({
  company_id: 'c1',
  kind,
  unit_price_ore,
  included: 10,
  accepted_by: 'u1',
  accepted_at: '2026-09-12T08:00:00Z',
  revoked_at: null,
})
const BILLED = new Set<UsageKind>(['bank_payment', 'peppol_send'])

beforeEach(() => {
  vi.clearAllMocks()
})

describe('closeUsagePeriod', () => {
  it('writes previews and touches no Stripe while billing is off', async () => {
    counts({ bank_payment: { c1: 14 }, kivra_send: { c1: 3 } })
    const { service, upserts } = fakeService({ company_subscriptions: [monthly], usage_consents: [consent('bank_payment', 200)] })
    const s = fakeStripe()

    const result = await closeUsagePeriod(service, PERIOD, { stripe: s.stripe, billed: new Set(), log })

    expect(s.invoiceItemsCreate).not.toHaveBeenCalled()
    expect(result).toMatchObject({ companies: 1, statements: 2, billed: [], failed: [] })
    expect(upserts).toEqual([
      expect.objectContaining({ kind: 'bank_payment', used: 14, billable: 4, amount_ore: 800, status: 'preview', reason: 'billing_off' }),
      expect.objectContaining({ kind: 'kivra_send', used: 3, included: 0, billable: 3, amount_ore: 900, status: 'preview', reason: 'billing_off' }),
    ])
  })

  it('never bills what nobody accepted', async () => {
    counts({ bank_payment: { c1: 14 } })
    const { service, upserts } = fakeService({ company_subscriptions: [monthly] })
    const s = fakeStripe()

    await closeUsagePeriod(service, PERIOD, { stripe: s.stripe, billed: BILLED, log })

    expect(s.invoiceItemsCreate).not.toHaveBeenCalled()
    expect(upserts).toEqual([expect.objectContaining({ status: 'preview', reason: 'no_consent', amount_ore: 800 })])
  })

  it('needs a new acceptance after a price rise', async () => {
    counts({ bank_payment: { c1: 14 } })
    const { service, upserts } = fakeService({ company_subscriptions: [monthly], usage_consents: [consent('bank_payment', 150)] })

    await closeUsagePeriod(service, PERIOD, { stripe: fakeStripe().stripe, billed: BILLED, log })

    expect(upserts).toEqual([expect.objectContaining({ status: 'preview', reason: 'no_consent' })])
  })

  it("puts a monthly plan's lines on its subscription, for the next subscription invoice", async () => {
    counts({ bank_payment: { c1: 14 }, peppol_send: { c1: 12 } })
    const { service, upserts } = fakeService({
      company_subscriptions: [monthly],
      usage_consents: [consent('bank_payment', 200), consent('peppol_send', 100)],
      // Peppol part of the plan: its sends keep 1 kr.
      peppol_access: [{ company_id: 'c1', status: 'enabled', included_in_plan: true }],
    })
    const s = fakeStripe()

    const result = await closeUsagePeriod(service, PERIOD, { stripe: s.stripe, billed: BILLED, log })

    expect(result.billed).toEqual([{ companyId: 'c1', amountOre: 1000, invoiceId: null }])
    expect(s.invoiceItemsCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        customer: 'cus_1',
        subscription: 'sub_1',
        currency: 'sek',
        amount: 800,
        tax_behavior: 'exclusive',
        description: 'Betalningar via banken, september 2026: 4 st à 2,00 kr',
      }),
      { idempotencyKey: 'usage-item:c1:2026-09:bank_payment' },
    )
    expect(s.invoiceItemsCreate).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 200, description: 'Skickade e-fakturor via Peppol, september 2026: 2 st à 1,00 kr' }),
      { idempotencyKey: 'usage-item:c1:2026-09:peppol_send' },
    )
    // No bill of its own: the items wait for the subscription's next invoice.
    expect(s.invoicesCreate).not.toHaveBeenCalled()
    expect(upserts.filter((r) => r.status === 'billed')).toEqual([
      expect.objectContaining({ kind: 'bank_payment', stripe_invoice_item_id: 'ii_1', stripe_invoice_id: null }),
      expect.objectContaining({ kind: 'peppol_send', stripe_invoice_item_id: 'ii_2', stripe_invoice_id: null }),
    ])
  })

  it('bills a send above what is included at 2 kr where Peppol is the add-on, and needs a new acceptance from one opened at 1 kr', async () => {
    counts({ peppol_send: { c1: 12 } })
    const addon = [{ company_id: 'c1', status: 'enabled', included_in_plan: false }]
    const opened = fakeService({ company_subscriptions: [monthly], usage_consents: [consent('peppol_send', 200)], peppol_access: addon })
    const s = fakeStripe()

    const result = await closeUsagePeriod(opened.service, PERIOD, { stripe: s.stripe, billed: BILLED, log })

    expect(result.billed).toEqual([{ companyId: 'c1', amountOre: 400, invoiceId: null }])
    expect(s.invoiceItemsCreate).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 400, description: 'Skickade e-fakturor via Peppol, september 2026: 2 st à 2,00 kr' }),
      { idempotencyKey: 'usage-item:c1:2026-09:peppol_send' },
    )

    counts({ peppol_send: { c1: 12 } })
    const old = fakeService({ company_subscriptions: [monthly], usage_consents: [consent('peppol_send', 100)], peppol_access: addon })
    await closeUsagePeriod(old.service, PERIOD, { stripe: fakeStripe().stripe, billed: BILLED, log })
    expect(old.upserts).toEqual([expect.objectContaining({ kind: 'peppol_send', status: 'preview', reason: 'no_consent', unit_price_ore: 200 })])
  })

  it("gives a yearly plan's lines an invoice for the subscription every month, charged at once", async () => {
    counts({ bank_payment: { c1: 14 } })
    const { service, upserts } = fakeService({ company_subscriptions: [yearly], usage_consents: [consent('bank_payment', 200)] })
    const s = fakeStripe()

    const result = await closeUsagePeriod(service, PERIOD, { stripe: s.stripe, billed: BILLED, log })

    expect(result.failed).toEqual([])
    expect(result.billed).toEqual([{ companyId: 'c1', amountOre: 800, invoiceId: 'in_1' }])
    // The item waits on the subscription first; an invoice for that subscription then takes
    // it. `subscription` alone says so: pending_invoice_items_behavior beside it is refused.
    expect(s.invoiceItemsCreate).toHaveBeenCalledWith(expect.objectContaining({ customer: 'cus_1', subscription: 'sub_1' }), expect.anything())
    expect(s.invoiceItemsCreate.mock.invocationCallOrder[0]).toBeLessThan(s.invoicesCreate.mock.invocationCallOrder[0])
    expect(s.invoicesCreate).toHaveBeenCalledTimes(1)
    expect(s.invoicesCreate).toHaveBeenCalledWith(
      {
        customer: 'cus_1',
        subscription: 'sub_1',
        collection_method: 'charge_automatically',
        auto_advance: true,
        automatic_tax: { enabled: true },
        description: 'Styckavgifter september 2026',
        metadata: { company_id: 'c1', period: PERIOD, purpose: 'usage_statement' },
      },
      { idempotencyKey: 'usage-invoice:c1:2026-09' },
    )
    expect(s.finalizeInvoice).toHaveBeenCalledWith('in_1', { auto_advance: true })
    expect(upserts.at(-1)).toMatchObject({ status: 'billed', stripe_invoice_item_id: 'ii_1', stripe_invoice_id: 'in_1' })
  })

  it('mails a yearly plan paid by invoice an invoice with its days to pay, and never charges it', async () => {
    counts({ bank_payment: { c1: 14 } })
    const { service, upserts } = fakeService({ company_subscriptions: [yearly], usage_consents: [consent('bank_payment', 200)] })
    const s = fakeStripe()
    s.subscriptionsRetrieve.mockResolvedValue({ id: 'sub_1', collection_method: 'send_invoice', days_until_due: 30 })

    const result = await closeUsagePeriod(service, PERIOD, { stripe: s.stripe, billed: BILLED, log })

    expect(result.failed).toEqual([])
    expect(result.billed).toEqual([{ companyId: 'c1', amountOre: 800, invoiceId: 'in_1' }])
    expect(s.subscriptionsRetrieve).toHaveBeenCalledWith('sub_1')
    expect(s.invoicesCreate).toHaveBeenCalledTimes(1)
    expect(s.invoicesCreate).toHaveBeenCalledWith(
      expect.objectContaining({ customer: 'cus_1', subscription: 'sub_1', collection_method: 'send_invoice', days_until_due: 30 }),
      { idempotencyKey: 'usage-invoice:c1:2026-09' },
    )
    // Finalized with auto_advance on, Stripe mails it where the account sends finalized
    // invoices to customers, the setting that mails the subscription's own invoices too.
    expect(s.finalizeInvoice).toHaveBeenCalledWith('in_1', { auto_advance: true })
    expect(upserts.at(-1)).toMatchObject({ status: 'billed', stripe_invoice_item_id: 'ii_1', stripe_invoice_id: 'in_1' })
  })

  it('makes and writes nothing for a yearly plan while Stripe cannot say how it is paid, and a rerun bills it', async () => {
    counts({ bank_payment: { c1: 14 } })
    const tables = { company_subscriptions: [yearly], usage_consents: [consent('bank_payment', 200)] }
    const { service, upserts } = fakeService(tables)
    const s = fakeStripe()
    s.subscriptionsRetrieve.mockRejectedValueOnce(new Error('api_connection_error'))

    const result = await closeUsagePeriod(service, PERIOD, { stripe: s.stripe, billed: BILLED, log })

    expect(result).toMatchObject({ billed: [], failed: [{ companyId: 'c1', error: 'api_connection_error' }], needsAttention: [] })
    expect(s.invoiceItemsCreate).not.toHaveBeenCalled()
    expect(s.invoicesCreate).not.toHaveBeenCalled()
    expect(upserts).toEqual([])

    const again = fakeService({ ...tables, usage_statements: upserts })
    const rerun = await closeUsagePeriod(again.service, PERIOD, { stripe: s.stripe, billed: BILLED, log })

    expect(rerun).toMatchObject({ billed: [{ companyId: 'c1', amountOre: 800, invoiceId: 'in_1' }], failed: [], needsAttention: [] })
  })

  it('uses the company allowance, packs included, as the included amount for bank payments', async () => {
    counts({ bank_payment: { c1: 110 } })
    const { service, upserts } = fakeService({
      company_subscriptions: [monthly],
      company_bank_payment_allowances: [{ company_id: 'c1', monthly_payments: 10, purchased_packs: 1 }],
      usage_consents: [consent('bank_payment', 200)],
    })

    await closeUsagePeriod(service, PERIOD, { stripe: fakeStripe().stripe, billed: BILLED, log })

    expect(upserts).toEqual([expect.objectContaining({ included: 110, billable: 0, status: 'preview', reason: 'nothing_billable' })])
  })

  it('counts signed documents against the company\'s first three in all: earlier months leave the rest', async () => {
    counts({ signing: { c1: 2, c2: 2 } }, { signing: { c1: 2 } })
    const { service, upserts } = fakeService({ company_subscriptions: [monthly, { ...monthly, company_id: 'c2' }] })

    await closeUsagePeriod(service, PERIOD, { stripe: fakeStripe().stripe, billed: new Set<UsageKind>(['signing']), log })

    expect(countMock).toHaveBeenCalledWith(service, 'signing', PERIOD, { before: true })
    expect(upserts).toEqual([
      expect.objectContaining({ company_id: 'c1', kind: 'signing', used: 2, included: 1, billable: 1, amount_ore: 1000, reason: 'no_consent' }),
      expect.objectContaining({ company_id: 'c2', kind: 'signing', used: 2, included: 3, billable: 0, reason: 'nothing_billable' }),
    ])
  })

  it.each([['monthly', monthly], ['yearly', yearly]])(
    'puts the lines of a %s subscription started during the trial on it, with no invoice: they are charged with its first payment',
    async (_plan, plan) => {
      counts({ bank_payment: { c1: 14 } })
      const { service, upserts } = fakeService({
        company_subscriptions: [{ ...plan, status: 'trialing' }],
        usage_consents: [consent('bank_payment', 200)],
      })
      const s = fakeStripe()

      const result = await closeUsagePeriod(service, PERIOD, { stripe: s.stripe, billed: BILLED, log })

      expect(s.invoiceItemsCreate).toHaveBeenCalledWith(
        expect.objectContaining({ customer: 'cus_1', subscription: 'sub_1', amount: 800 }),
        { idempotencyKey: `usage-item:c1:${PERIOD}:bank_payment` },
      )
      expect(s.invoicesCreate).not.toHaveBeenCalled()
      expect(s.finalizeInvoice).not.toHaveBeenCalled()
      expect(result.billed).toEqual([{ companyId: 'c1', amountOre: 800, invoiceId: null }])
      expect(upserts.at(-1)).toMatchObject({ status: 'billed', stripe_invoice_item_id: 'ii_1', stripe_invoice_id: null })
    },
  )

  it('never charges a trial whose subscription was started without the charge opened', async () => {
    counts({ bank_payment: { c1: 14 } })
    const { service, upserts } = fakeService({ company_subscriptions: [{ ...monthly, status: 'trialing' }] })
    const s = fakeStripe()

    await closeUsagePeriod(service, PERIOD, { stripe: s.stripe, billed: BILLED, log })

    expect(s.invoiceItemsCreate).not.toHaveBeenCalled()
    expect(upserts).toEqual([expect.objectContaining({ status: 'preview', reason: 'no_consent' })])
  })

  it.each([
    ['a past-due card', { ...monthly, status: 'past_due' }, []],
    ['a company without a subscription of its own', null, []],
    ['a demo company', monthly, [{ company_id: 'c1', is_sandbox: true }]],
  ])('never charges %s', async (_label, subscription, settings) => {
    counts({ bank_payment: { c1: 14 } })
    const { service, upserts } = fakeService({
      company_subscriptions: subscription ? [subscription] : [],
      company_settings: settings,
      usage_consents: [consent('bank_payment', 200)],
    })
    const s = fakeStripe()

    await closeUsagePeriod(service, PERIOD, { stripe: s.stripe, billed: BILLED, log })

    expect(s.invoiceItemsCreate).not.toHaveBeenCalled()
    expect(upserts).toEqual([expect.objectContaining({ status: 'preview', reason: 'not_paying', amount_ore: 800 })])
  })

  // The close runs at 06:00 UTC on the 1st and reads the charges open then. September in Stockholm ends
  // 2026-09-30T22:00:00Z: a charge opened after that was not open in September, however early in October.
  describe('a charge opened after the month ended', () => {
    const openedAt = (kind: UsageKind, unit_price_ore: number, accepted_at: string) => ({ ...consent(kind, unit_price_ore), accepted_at })

    it('never bills the month before for a kind counted as it stands at the run: a bank account opened half an hour into the new month', async () => {
      // Four live accounts when the close runs, two above what is included.
      counts({ bank_account: { c1: 4 } })
      const { service, upserts } = fakeService({
        company_subscriptions: [monthly],
        usage_consents: [openedAt('bank_account', 2000, '2026-09-30T22:30:00Z')],
      })
      const s = fakeStripe()

      const result = await closeUsagePeriod(service, PERIOD, { stripe: s.stripe, billed: new Set<UsageKind>(['bank_account']), log })

      expect(s.invoiceItemsCreate).not.toHaveBeenCalled()
      expect(result.billed).toEqual([])
      expect(upserts).toEqual([expect.objectContaining({ kind: 'bank_account', billable: 2, amount_ore: 4000, status: 'preview', reason: 'no_consent' })])
    })

    it('never bills the month before for a kind counted by its events: payments sent while the stop held', async () => {
      counts({ bank_payment: { c1: 14 } })
      const { service, upserts } = fakeService({
        company_subscriptions: [monthly],
        // At the first instant of October, and the morning of the close.
        usage_consents: [openedAt('bank_payment', 200, '2026-09-30T22:00:00.000Z')],
      })
      const s = fakeStripe()

      await closeUsagePeriod(service, PERIOD, { stripe: s.stripe, billed: BILLED, log })

      expect(s.invoiceItemsCreate).not.toHaveBeenCalled()
      expect(upserts).toEqual([expect.objectContaining({ kind: 'bank_payment', status: 'preview', reason: 'no_consent', amount_ore: 800 })])
    })

    it('bills a charge opened inside the month, its last minute too, for both kinds of count', async () => {
      counts({ bank_account: { c1: 4 }, bank_payment: { c1: 14 } })
      const { service, upserts } = fakeService({
        company_subscriptions: [monthly],
        usage_consents: [openedAt('bank_account', 2000, '2026-09-30T21:59:59Z'), openedAt('bank_payment', 200, '2026-09-01T07:00:00+02:00')],
      })
      const s = fakeStripe()

      const result = await closeUsagePeriod(service, PERIOD, { stripe: s.stripe, billed: new Set<UsageKind>(['bank_account', 'bank_payment']), log })

      expect(result.billed).toEqual([{ companyId: 'c1', amountOre: 4800, invoiceId: null }])
      expect(upserts.filter((r) => r.status === 'billed').map((r) => r.kind)).toEqual(['bank_payment', 'bank_account'])
    })
  })

  describe('a charge turned off', () => {
    const turnedOff = (revoked_at: string, accepted_at = '2026-09-12T08:00:00Z') => ({ ...consent('bank_payment', 200), accepted_at, revoked_at })
    const run = async (rows: Row[]) => {
      counts({ bank_payment: { c1: 14 } })
      const { service, upserts } = fakeService({ company_subscriptions: [monthly], usage_consents: rows })
      await closeUsagePeriod(service, PERIOD, { stripe: fakeStripe().stripe, billed: BILLED, log })
      return upserts.at(-1)
    }

    it('still bills what was used while it was on, also when it was turned off on the last day or before the run', async () => {
      for (const at of ['2026-09-20T10:00:00Z', '2026-09-30T21:59:59Z', '2026-10-01T04:00:00Z']) {
        expect(await run([turnedOff(at)])).toMatchObject({ status: 'billed', billable: 4, amount_ore: 800 })
      }
    })

    it('bills nothing for a month after the one it was turned off in', async () => {
      expect(await run([turnedOff('2026-08-31T20:00:00Z', '2026-08-01T08:00:00Z')])).toMatchObject({ status: 'preview', reason: 'no_consent' })
    })

    it('reads the latest of several in the month, whatever order they come in', async () => {
      const older = { ...turnedOff('2026-09-10T08:00:00Z', '2026-09-02T08:00:00Z'), unit_price_ore: 100 }
      for (const rows of [[older, consent('bank_payment', 200)], [consent('bank_payment', 200), older]]) {
        expect(await run(rows)).toMatchObject({ status: 'billed', amount_ore: 800 })
      }
    })
  })

  it('previews everything without Stripe', async () => {
    counts({ bank_payment: { c1: 14 } })
    const { service, upserts } = fakeService({ company_subscriptions: [monthly], usage_consents: [consent('bank_payment', 200)] })

    await closeUsagePeriod(service, PERIOD, { stripe: null, billed: BILLED, log })

    expect(upserts).toEqual([expect.objectContaining({ status: 'preview', reason: 'not_paying' })])
  })

  it('never touches a statement already billed', async () => {
    counts({ bank_payment: { c1: 14 } })
    const { service, upserts } = fakeService({
      company_subscriptions: [monthly],
      usage_consents: [consent('bank_payment', 200)],
      usage_statements: [{ id: 's1', company_id: 'c1', period: PERIOD, kind: 'bank_payment', status: 'billed' }],
    })
    const s = fakeStripe()

    const result = await closeUsagePeriod(service, PERIOD, { stripe: s.stripe, billed: BILLED, log })

    expect(s.invoiceItemsCreate).not.toHaveBeenCalled()
    expect(upserts).toEqual([])
    expect(result.billed).toEqual([])
  })

  it('leaves a company with half-made or failed lines for a person', async () => {
    counts({ bank_payment: { c1: 14 } })
    const { service, upserts } = fakeService({
      company_subscriptions: [monthly],
      usage_consents: [consent('bank_payment', 200)],
      usage_statements: [{ id: 's1', company_id: 'c1', period: PERIOD, kind: 'bank_payment', status: 'failed' }],
    })
    const s = fakeStripe()

    const result = await closeUsagePeriod(service, PERIOD, { stripe: s.stripe, billed: BILLED, log })

    expect(result.needsAttention).toEqual(['c1'])
    expect(s.invoiceItemsCreate).not.toHaveBeenCalled()
    expect(upserts).toEqual([])
  })

  it('records a Stripe refusal on the statements, with the lines it got as far as', async () => {
    counts({ bank_payment: { c1: 14 }, peppol_send: { c1: 12 } })
    const { service, upserts } = fakeService({
      company_subscriptions: [monthly],
      usage_consents: [consent('bank_payment', 200), consent('peppol_send', 200)],
    })
    const s = fakeStripe()
    s.invoiceItemsCreate.mockImplementationOnce(async () => ({ id: 'ii_1' })).mockRejectedValueOnce(new Error('rate_limited'))

    const result = await closeUsagePeriod(service, PERIOD, { stripe: s.stripe, billed: BILLED, log })

    expect(result.failed).toEqual([{ companyId: 'c1', error: 'rate_limited' }])
    expect(upserts.slice(-2)).toEqual([
      expect.objectContaining({ kind: 'bank_payment', status: 'failed', error: 'rate_limited', stripe_invoice_item_id: 'ii_1' }),
      expect.objectContaining({ kind: 'peppol_send', status: 'failed', error: 'rate_limited', stripe_invoice_item_id: null }),
    ])
  })

  describe('a byrå client covered by its byrå\'s agreement', () => {
    const byraTables = (extra: Record<string, Row[]> = {}): Record<string, Row[]> => ({
      companies: [{ id: 'c2', team_id: 't1' }],
      teams: [{ id: 't1', name: 'Byrån AB', kind: 'byra' }],
      capability_grants: [{ team_id: 't1', source: 'manual', capability_key: 'bookkeeping', expires_at: null }],
      ...extra,
    })
    const accountsOpen = { company_id: 'c2', kind: 'bank_account', unit_price_ore: 2000, included: 2, accepted_by: 'u1', accepted_at: '2026-09-12T08:00:00Z', revoked_at: null }
    const billed = new Set<UsageKind>(['bank_account'])

    it('writes its open lines as manual, for the byrå\'s invoice, and makes no Stripe line', async () => {
      counts({ bank_account: { c2: 4 } })
      const { service, upserts } = fakeService(byraTables({ usage_consents: [accountsOpen] }))
      const s = fakeStripe()

      const result = await closeUsagePeriod(service, PERIOD, { stripe: s.stripe, billed, log })

      expect(s.invoiceItemsCreate).not.toHaveBeenCalled()
      expect(upserts).toEqual([
        expect.objectContaining({ company_id: 'c2', kind: 'bank_account', used: 4, included: 2, billable: 2, amount_ore: 4000, status: 'manual', reason: 'byra_agreement' }),
      ])
      expect(result.manual).toEqual([{ companyId: 'c2', teamId: 't1', teamName: 'Byrån AB', lines: [expect.objectContaining({ kind: 'bank_account', billable: 2 })] }])
      expect(result.billed).toEqual([])
    })

    it('previews what the byrå has not asked to open', async () => {
      counts({ bank_account: { c2: 4 } })
      const { service, upserts } = fakeService(byraTables())
      const result = await closeUsagePeriod(service, PERIOD, { stripe: fakeStripe().stripe, billed, log })
      expect(upserts).toEqual([expect.objectContaining({ company_id: 'c2', status: 'preview', reason: 'no_consent' })])
      expect(result.manual).toEqual([])
    })

    it('never writes or lists a manual line twice on a rerun', async () => {
      counts({ bank_account: { c2: 4 } })
      const { service, upserts } = fakeService(
        byraTables({ usage_consents: [accountsOpen], usage_statements: [{ id: 's1', company_id: 'c2', kind: 'bank_account', status: 'manual', period: PERIOD }] }),
      )
      const result = await closeUsagePeriod(service, PERIOD, { stripe: fakeStripe().stripe, billed, log })
      expect(upserts).toEqual([])
      expect(result.manual).toEqual([])
    })

    it('treats a byrå team whose agreement ended as nobody paying', async () => {
      counts({ bank_account: { c2: 4 } })
      const ended = byraTables({ usage_consents: [accountsOpen] })
      ended.capability_grants = [{ team_id: 't1', source: 'manual', capability_key: 'bookkeeping', expires_at: '2026-01-01T00:00:00Z' }]
      const { service, upserts } = fakeService(ended)
      await closeUsagePeriod(service, PERIOD, { stripe: fakeStripe().stripe, billed, log })
      expect(upserts).toEqual([expect.objectContaining({ status: 'preview', reason: 'not_paying' })])
    })
  })

  describe("a byrå client its byrå pays for on the byrå's own subscription", () => {
    const open = (company_id: string) => ({ company_id, kind: 'bank_account', unit_price_ore: 2000, included: 2, accepted_by: 'u1', accepted_at: '2026-09-12T08:00:00Z', revoked_at: null })
    const byraGrant = (company_id: string, expires_at: string | null = '2099-01-01T00:00:00Z') => ({ company_id, team_id: null, source: 'byra', capability_key: 'ai', expires_at })
    const teamSubscription = { team_id: 't1', status: 'active', stripe_customer_id: 'cus_t1', stripe_subscription_id: 'sub_t1', stripe_price_id: 'price_byra' }
    /** Two clients of one byrå, both chosen by it (byra_company_payers) and holding its grants, on its subscription. */
    const paidTables = (extra: Record<string, Row[]> = {}): Record<string, Row[]> => ({
      companies: [{ id: 'c2', team_id: 't1', name: 'Klienten AB' }, { id: 'c4', team_id: 't1', name: 'Snickeriet AB' }],
      teams: [{ id: 't1', name: 'Byrån AB', kind: 'byra' }],
      capability_grants: [byraGrant('c2'), byraGrant('c4')],
      byra_company_payers: [{ company_id: 'c2', team_id: 't1', payer: 'byra' }, { company_id: 'c4', team_id: 't1', payer: 'byra' }],
      team_subscriptions: [teamSubscription],
      usage_consents: [open('c2'), open('c4')],
      ...extra,
    })
    const billed = new Set<UsageKind>(['bank_account'])
    const twoClients = () => counts({ bank_account: { c2: 4, c4: 3 } })

    it("puts each client's lines on the byrå's customer and subscription, named after the client, and lists nothing by hand", async () => {
      twoClients()
      const { service, upserts } = fakeService(paidTables())
      const s = fakeStripe()

      const result = await closeUsagePeriod(service, PERIOD, { stripe: s.stripe, billed, log })

      expect(s.invoiceItemsCreate).toHaveBeenCalledTimes(2)
      expect(s.invoiceItemsCreate).toHaveBeenNthCalledWith(
        1,
        {
          customer: 'cus_t1',
          subscription: 'sub_t1',
          currency: 'sek',
          amount: 4000,
          description: 'Klienten AB: Kopplade bankkonton, september 2026: 2 st à 20,00 kr',
          tax_behavior: 'exclusive',
          period: expect.any(Object),
          metadata: { company_id: 'c2', period: PERIOD, kind: 'bank_account', billable: '2', unit_price_ore: '2000' },
        },
        { idempotencyKey: 'usage-item:c2:2026-09:bank_account' },
      )
      expect(s.invoiceItemsCreate).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          customer: 'cus_t1',
          subscription: 'sub_t1',
          amount: 2000,
          description: 'Snickeriet AB: Kopplade bankkonton, september 2026: 1 st à 20,00 kr',
          metadata: expect.objectContaining({ company_id: 'c4' }),
        }),
        { idempotencyKey: 'usage-item:c4:2026-09:bank_account' },
      )
      // By the month: the items wait for the byrå subscription's next invoice.
      expect(s.pricesRetrieve).toHaveBeenCalledTimes(1)
      expect(s.pricesRetrieve).toHaveBeenCalledWith('price_byra')
      expect(s.invoicesCreate).not.toHaveBeenCalled()
      expect(result).toMatchObject({
        companies: 2,
        statements: 2,
        billed: [{ companyId: 'c2', amountOre: 4000, invoiceId: null }, { companyId: 'c4', amountOre: 2000, invoiceId: null }],
        failed: [],
        manual: [],
      })
      expect(upserts.filter((r) => r.status === 'billed')).toEqual([
        expect.objectContaining({ company_id: 'c2', kind: 'bank_account', billable: 2, amount_ore: 4000, reason: 'byra_subscription', stripe_invoice_item_id: 'ii_1', stripe_invoice_id: null }),
        expect.objectContaining({ company_id: 'c4', kind: 'bank_account', billable: 1, amount_ore: 2000, reason: 'byra_subscription', stripe_invoice_item_id: 'ii_2', stripe_invoice_id: null }),
      ])
      expect(upserts.filter((r) => r.status === 'manual')).toEqual([])
    })

    it('writes and bills nothing new on a rerun', async () => {
      twoClients()
      const first = fakeService(paidTables())
      await closeUsagePeriod(first.service, PERIOD, { stripe: fakeStripe().stripe, billed, log })
      const written = first.upserts.filter((r) => r.status === 'billed').map((r, i) => ({ id: `s${i}`, ...r }))
      expect(written).toHaveLength(2)

      const again = fakeService(paidTables({ usage_statements: written }))
      const s = fakeStripe()
      const result = await closeUsagePeriod(again.service, PERIOD, { stripe: s.stripe, billed, log })

      expect(s.invoiceItemsCreate).not.toHaveBeenCalled()
      expect(s.invoicesCreate).not.toHaveBeenCalled()
      expect(again.upserts).toEqual([])
      expect(result).toMatchObject({ billed: [], manual: [], failed: [], needsAttention: [] })
    })

    it('leaves the other clients billed when Stripe refuses one, and records on that client the refusal and the items that were made', async () => {
      // c2 has two lines: Stripe takes the first (Kivra) and refuses the second (bank accounts).
      counts({ bank_account: { c2: 4, c4: 3 }, kivra_send: { c2: 2 } })
      const kivraOpen = { company_id: 'c2', kind: 'kivra_send', unit_price_ore: 300, included: 0, accepted_by: 'u1', accepted_at: '2026-09-12T08:00:00Z', revoked_at: null }
      const { service, upserts } = fakeService(paidTables({ usage_consents: [open('c2'), open('c4'), kivraOpen] }))
      const s = fakeStripe()
      s.invoiceItemsCreate.mockImplementationOnce(async () => ({ id: 'ii_kivra' })).mockRejectedValueOnce(new Error('rate_limited'))

      const result = await closeUsagePeriod(service, PERIOD, { stripe: s.stripe, billed: new Set<UsageKind>(['bank_account', 'kivra_send']), log })

      expect(result.failed).toEqual([{ companyId: 'c2', error: 'rate_limited' }])
      expect(result.billed).toEqual([{ companyId: 'c4', amountOre: 2000, invoiceId: null }])
      expect(result.manual).toEqual([])
      // The record of what Stripe holds for the failed client: the item that was made, on the byrå's subscription.
      expect(upserts.filter((r) => r.status === 'failed')).toEqual([
        expect.objectContaining({ company_id: 'c2', kind: 'kivra_send', reason: 'byra_subscription', error: 'rate_limited', stripe_invoice_item_id: 'ii_kivra', stripe_invoice_id: null }),
        expect.objectContaining({ company_id: 'c2', kind: 'bank_account', reason: 'byra_subscription', error: 'rate_limited', stripe_invoice_item_id: null, stripe_invoice_id: null }),
      ])
      expect(upserts.filter((r) => r.status === 'billed')).toEqual([
        expect.objectContaining({ company_id: 'c4', reason: 'byra_subscription', stripe_invoice_item_id: 'ii_1', stripe_invoice_id: null }),
      ])
      expect(s.invoicesCreate).not.toHaveBeenCalled()
    })

    it('leaves a client with half-made or failed lines for a person, and bills the byrå\'s other clients', async () => {
      twoClients()
      const { service, upserts } = fakeService(
        paidTables({ usage_statements: [{ id: 's1', company_id: 'c2', period: PERIOD, kind: 'bank_account', status: 'failed' }] }),
      )
      const s = fakeStripe()

      const result = await closeUsagePeriod(service, PERIOD, { stripe: s.stripe, billed, log })

      expect(result.needsAttention).toEqual(['c2'])
      expect(result.billed).toEqual([{ companyId: 'c4', amountOre: 2000, invoiceId: null }])
      expect(s.invoiceItemsCreate).toHaveBeenCalledTimes(1)
      expect(upserts.every((r) => r.company_id === 'c4')).toBe(true)
    })

    it.each([
      ['once a year', { interval: 'year', interval_count: 1 }],
      ['every third month', { interval: 'month', interval_count: 3 }],
    ])('bills by hand the clients of a byrå whose subscription renews %s, and makes nothing at Stripe', async (_label, recurring) => {
      twoClients()
      const { service, upserts } = fakeService(paidTables())
      const s = fakeStripe()
      s.pricesRetrieve.mockResolvedValue({ id: 'price_byra', recurring })

      const result = await closeUsagePeriod(service, PERIOD, { stripe: s.stripe, billed, log })

      expect(s.invoiceItemsCreate).not.toHaveBeenCalled()
      expect(s.invoicesCreate).not.toHaveBeenCalled()
      expect(s.finalizeInvoice).not.toHaveBeenCalled()
      expect(upserts).toEqual([
        expect.objectContaining({ company_id: 'c2', status: 'manual', reason: 'byra_agreement', amount_ore: 4000, stripe_invoice_item_id: null }),
        expect.objectContaining({ company_id: 'c4', status: 'manual', reason: 'byra_agreement', amount_ore: 2000, stripe_invoice_item_id: null }),
      ])
      expect(result.billed).toEqual([])
      expect(result.failed).toEqual([])
      expect(result.manual.map((m) => [m.companyId, m.teamId, m.teamName])).toEqual([['c2', 't1', 'Byrån AB'], ['c4', 't1', 'Byrån AB']])
      // Asked once for the price, and said once for the byrå why its clients are by hand.
      expect(s.pricesRetrieve).toHaveBeenCalledTimes(1)
      expect(vi.mocked(log.info).mock.calls.filter(([message]) => String(message).includes('billed by hand'))).toEqual([
        [expect.any(String), { teamId: 't1', period: PERIOD, priceId: 'price_byra' }],
      ])
    })

    it('bills by hand the client of a byrå whose subscription the mirror names no price for, without asking Stripe', async () => {
      counts({ bank_account: { c2: 4 } })
      const { service, upserts } = fakeService(paidTables({ team_subscriptions: [{ ...teamSubscription, stripe_price_id: null }] }))
      const s = fakeStripe()

      await closeUsagePeriod(service, PERIOD, { stripe: s.stripe, billed, log })

      expect(s.pricesRetrieve).not.toHaveBeenCalled()
      expect(s.invoiceItemsCreate).not.toHaveBeenCalled()
      expect(upserts).toEqual([expect.objectContaining({ company_id: 'c2', status: 'manual', reason: 'byra_agreement' })])
    })

    it('writes no statement for a byrå client when the byrå price cannot be read, and a second run bills it', async () => {
      twoClients()
      const tables = paidTables()
      const first = fakeService(tables)
      const s = fakeStripe()
      s.pricesRetrieve.mockRejectedValueOnce(new Error('api_connection_error'))

      const result = await closeUsagePeriod(first.service, PERIOD, { stripe: s.stripe, billed, log })

      // The read failed for c2 alone: nothing was made at Stripe for it and nothing is written, so it is not stuck.
      expect(result.failed).toEqual([{ companyId: 'c2', error: 'api_connection_error' }])
      expect(result.needsAttention).toEqual([])
      expect(first.upserts.filter((r) => r.company_id === 'c2')).toEqual([])
      expect(s.invoiceItemsCreate).not.toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ company_id: 'c2' }) }), expect.anything())
      // The next client asked again and was billed.
      expect(result.billed).toEqual([{ companyId: 'c4', amountOre: 2000, invoiceId: null }])

      const written = first.upserts.filter((r) => r.status === 'billed').map((r, i) => ({ id: `s${i}`, ...r }))
      const again = fakeService({ ...tables, usage_statements: written })
      const rerun = await closeUsagePeriod(again.service, PERIOD, { stripe: s.stripe, billed, log })

      expect(rerun).toMatchObject({ billed: [{ companyId: 'c2', amountOre: 4000, invoiceId: null }], failed: [], needsAttention: [] })
      expect(again.upserts.filter((r) => r.status === 'billed')).toEqual([
        expect.objectContaining({ company_id: 'c2', reason: 'byra_subscription', stripe_invoice_item_id: expect.any(String) }),
      ])
    })

    it.each([
      ['month', 1],
      ['year', 1],
    ])(
      "puts the lines on a byrå subscription whose first charge waits for the end of the byrå's test, with no invoice (a price by the %s)",
      async (interval, interval_count) => {
        twoClients()
        const { service, upserts } = fakeService(paidTables({ team_subscriptions: [{ ...teamSubscription, status: 'trialing' }] }))
        const s = fakeStripe()
        s.pricesRetrieve.mockResolvedValue({ id: 'price_byra', recurring: { interval, interval_count } })

        const result = await closeUsagePeriod(service, PERIOD, { stripe: s.stripe, billed, log })

        expect(s.invoiceItemsCreate).toHaveBeenCalledTimes(2)
        expect(s.invoiceItemsCreate).toHaveBeenCalledWith(expect.objectContaining({ customer: 'cus_t1', subscription: 'sub_t1' }), expect.anything())
        // The lines wait for the first payment whatever the price: Stripe is not asked how it renews.
        expect(s.pricesRetrieve).not.toHaveBeenCalled()
        expect(s.invoicesCreate).not.toHaveBeenCalled()
        expect(result.billed.map((b) => [b.companyId, b.invoiceId])).toEqual([['c2', null], ['c4', null]])
        expect(upserts.filter((r) => r.status === 'billed')).toHaveLength(2)
      },
    )

    it.each(['past_due', 'unpaid', 'incomplete', 'canceled', 'paused'])(
      'bills by hand, as before, a client still covered by a byrå whose subscription is %s',
      async (status) => {
        counts({ bank_account: { c2: 4 } })
        const { service, upserts } = fakeService(paidTables({ team_subscriptions: [{ ...teamSubscription, status }] }))
        const s = fakeStripe()

        const result = await closeUsagePeriod(service, PERIOD, { stripe: s.stripe, billed, log })

        expect(s.invoiceItemsCreate).not.toHaveBeenCalled()
        expect(upserts).toEqual([expect.objectContaining({ company_id: 'c2', status: 'manual', reason: 'byra_agreement', amount_ore: 4000 })])
        expect(result.manual).toEqual([{ companyId: 'c2', teamId: 't1', teamName: 'Byrån AB', lines: [expect.objectContaining({ kind: 'bank_account' })] }])
        expect(result.billed).toEqual([])
      },
    )

    it('has nobody paying once the byrå subscription has ended and taken its grants with it', async () => {
      counts({ bank_account: { c2: 4 } })
      const { service, upserts } = fakeService(
        paidTables({ team_subscriptions: [{ ...teamSubscription, status: 'canceled' }], capability_grants: [byraGrant('c2', '2026-01-01T00:00:00Z')], byra_company_payers: [] }),
      )
      const s = fakeStripe()

      await closeUsagePeriod(service, PERIOD, { stripe: s.stripe, billed, log })

      expect(s.invoiceItemsCreate).not.toHaveBeenCalled()
      expect(upserts).toEqual([expect.objectContaining({ company_id: 'c2', status: 'preview', reason: 'not_paying' })])
    })

    it("never puts on the byrå's subscription a client the byrå did not choose to pay for there: its agreement's client stays by hand", async () => {
      twoClients()
      // The byrå has an agreement that covers every client, and pays on its subscription for c2 alone.
      const { service, upserts } = fakeService(
        paidTables({
          capability_grants: [byraGrant('c2'), { team_id: 't1', source: 'manual', capability_key: 'ai', expires_at: null }],
          byra_company_payers: [{ company_id: 'c2', team_id: 't1', payer: 'byra' }, { company_id: 'c4', team_id: 't1', payer: 'company' }],
        }),
      )
      const s = fakeStripe()

      const result = await closeUsagePeriod(service, PERIOD, { stripe: s.stripe, billed, log })

      expect(s.invoiceItemsCreate).toHaveBeenCalledTimes(1)
      expect(s.invoiceItemsCreate).toHaveBeenCalledWith(expect.objectContaining({ customer: 'cus_t1', metadata: expect.objectContaining({ company_id: 'c2' }) }), expect.anything())
      expect(result.billed).toEqual([{ companyId: 'c2', amountOre: 4000, invoiceId: null }])
      expect(result.manual).toEqual([{ companyId: 'c4', teamId: 't1', teamName: 'Byrån AB', lines: [expect.objectContaining({ kind: 'bank_account', billable: 1 })] }])
      expect(upserts.filter((r) => r.company_id === 'c4')).toEqual([expect.objectContaining({ status: 'manual', reason: 'byra_agreement' })])
    })

    it('never bills a byrå for a client another byrå chose to pay for, before the client moved', async () => {
      counts({ bank_account: { c2: 4 } })
      const { service, upserts } = fakeService(paidTables({ byra_company_payers: [{ company_id: 'c2', team_id: 't9', payer: 'byra' }] }))
      const s = fakeStripe()

      const result = await closeUsagePeriod(service, PERIOD, { stripe: s.stripe, billed, log })

      expect(s.invoiceItemsCreate).not.toHaveBeenCalled()
      expect(result.billed).toEqual([])
      expect(upserts).toEqual([expect.objectContaining({ company_id: 'c2', status: 'manual', reason: 'byra_agreement' })])
    })

    it("bills a client that pays for itself on its own subscription, never on its byrå's", async () => {
      counts({ bank_account: { c2: 4 } })
      const { service } = fakeService(
        paidTables({ company_subscriptions: [{ company_id: 'c2', status: 'active', stripe_customer_id: 'cus_2', stripe_subscription_id: 'sub_2', plan: 'monthly' }] }),
      )
      const s = fakeStripe()

      const result = await closeUsagePeriod(service, PERIOD, { stripe: s.stripe, billed, log })

      expect(s.invoiceItemsCreate).toHaveBeenCalledTimes(1)
      expect(s.invoiceItemsCreate).toHaveBeenCalledWith(
        expect.objectContaining({ customer: 'cus_2', subscription: 'sub_2', description: 'Kopplade bankkonton, september 2026: 2 st à 20,00 kr' }),
        { idempotencyKey: 'usage-item:c2:2026-09:bank_account' },
      )
      expect(s.pricesRetrieve).not.toHaveBeenCalled()
      expect(result.billed).toEqual([{ companyId: 'c2', amountOre: 4000, invoiceId: null }])
    })

    it("never puts a client's lines on a Stripe customer of its own that no longer pays, nor makes an invoice for its old yearly plan", async () => {
      counts({ bank_account: { c2: 4 } })
      const { service } = fakeService(
        paidTables({ company_subscriptions: [{ company_id: 'c2', status: 'canceled', stripe_customer_id: 'cus_2', stripe_subscription_id: 'sub_2', plan: 'yearly' }] }),
      )
      const s = fakeStripe()

      const result = await closeUsagePeriod(service, PERIOD, { stripe: s.stripe, billed, log })

      expect(s.invoiceItemsCreate).toHaveBeenCalledTimes(1)
      expect(s.invoiceItemsCreate).toHaveBeenCalledWith(expect.objectContaining({ customer: 'cus_t1', subscription: 'sub_t1' }), expect.anything())
      expect(s.invoicesCreate).not.toHaveBeenCalled()
      expect(result.billed).toEqual([{ companyId: 'c2', amountOre: 4000, invoiceId: null }])
    })

    it('names a client without a name by its id, and bills by hand where Stripe is not configured', async () => {
      counts({ bank_account: { c2: 4 } })
      const unnamed = fakeService(paidTables({ companies: [{ id: 'c2', team_id: 't1', name: ' ' }] }))
      const s = fakeStripe()
      await closeUsagePeriod(unnamed.service, PERIOD, { stripe: s.stripe, billed, log })
      expect(s.invoiceItemsCreate).toHaveBeenCalledWith(
        expect.objectContaining({ description: 'c2: Kopplade bankkonton, september 2026: 2 st à 20,00 kr' }),
        expect.anything(),
      )

      const noStripe = fakeService(paidTables())
      const result = await closeUsagePeriod(noStripe.service, PERIOD, { stripe: null, billed, log })
      expect(result.billed).toEqual([])
      expect(noStripe.upserts).toEqual([expect.objectContaining({ company_id: 'c2', status: 'manual', reason: 'byra_agreement' })])
    })
  })

  describe('a company covered by an agreement of its own', () => {
    const cancelled = { company_id: 'c3', status: 'canceled', stripe_customer_id: 'cus_3', stripe_subscription_id: 'sub_3', plan: 'monthly' }
    const ownTables = (extra: Record<string, Row[]> = {}): Record<string, Row[]> => ({
      company_subscriptions: [cancelled],
      capability_grants: [{ company_id: 'c3', team_id: null, source: 'comp', capability_key: 'ai', expires_at: null }],
      ...extra,
    })
    const kivraOpen = { company_id: 'c3', kind: 'kivra_send', unit_price_ore: 300, included: 0, accepted_by: 'u1', accepted_at: '2026-09-12T08:00:00Z', revoked_at: null }
    const billed = new Set<UsageKind>(['kivra_send'])

    it('writes its open lines as manual, for its own invoice, and makes no Stripe line', async () => {
      counts({ kivra_send: { c3: 2 } })
      const { service, upserts } = fakeService(ownTables({ usage_consents: [kivraOpen] }))
      const s = fakeStripe()

      const result = await closeUsagePeriod(service, PERIOD, { stripe: s.stripe, billed, log })

      expect(s.invoiceItemsCreate).not.toHaveBeenCalled()
      expect(upserts).toEqual([
        expect.objectContaining({ company_id: 'c3', kind: 'kivra_send', billable: 2, amount_ore: 600, status: 'manual', reason: 'own_agreement' }),
      ])
      expect(result.manual).toEqual([{ companyId: 'c3', teamId: null, teamName: null, lines: [expect.objectContaining({ kind: 'kivra_send', billable: 2 })] }])
    })

    it('previews what nobody has opened, and what a trial grant alone covers as nobody paying', async () => {
      counts({ kivra_send: { c3: 2 } })
      const unopened = fakeService(ownTables())
      expect((await closeUsagePeriod(unopened.service, PERIOD, { stripe: fakeStripe().stripe, billed, log })).manual).toEqual([])
      expect(unopened.upserts).toEqual([expect.objectContaining({ status: 'preview', reason: 'no_consent' })])

      const trial = ownTables({ usage_consents: [kivraOpen] })
      trial.capability_grants = [{ company_id: 'c3', team_id: null, source: 'trial', capability_key: 'ai', expires_at: '2099-01-01T00:00:00Z' }]
      const trialOnly = fakeService(trial)
      await closeUsagePeriod(trialOnly.service, PERIOD, { stripe: fakeStripe().stripe, billed, log })
      expect(trialOnly.upserts).toEqual([expect.objectContaining({ status: 'preview', reason: 'not_paying' })])
    })

    it('bills a company that also has a subscription that pays on the subscription', async () => {
      counts({ kivra_send: { c3: 2 } })
      const { service, upserts } = fakeService(ownTables({ company_subscriptions: [{ ...cancelled, status: 'active' }], usage_consents: [kivraOpen] }))
      const s = fakeStripe()
      const result = await closeUsagePeriod(service, PERIOD, { stripe: s.stripe, billed, log })
      expect(s.invoiceItemsCreate).toHaveBeenCalledTimes(1)
      expect(result.manual).toEqual([])
      expect(upserts.at(-1)).toEqual(expect.objectContaining({ status: 'billed' }))
    })
  })

  it('refuses the current month', async () => {
    const { service } = fakeService({})
    const now = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Stockholm' }).slice(0, 7)
    await expect(closeUsagePeriod(service, now, { stripe: null, billed: new Set(), log })).rejects.toThrow(/not a closed month/)
    await expect(closeUsagePeriod(service, '2026-13', { stripe: null, billed: new Set(), log })).rejects.toThrow(/not a closed month/)
  })
})

describe('previousUsagePeriod', () => {
  it('steps back one month, across a year', () => {
    expect(previousUsagePeriod('2026-11')).toBe('2026-10')
    expect(previousUsagePeriod('2027-01')).toBe('2026-12')
  })
})

describe('invoiceLineDescription', () => {
  it('names the kind, the month, the count and the unit price', () => {
    expect(invoiceLineDescription(usageLine('peppol_send', 25), '2026-12')).toBe('Skickade e-fakturor via Peppol, december 2026: 15 st à 2,00 kr')
    expect(invoiceLineDescription(usageLine('peppol_send', 25, null, 100), '2026-12')).toBe('Skickade e-fakturor via Peppol, december 2026: 15 st à 1,00 kr')
  })

  it("puts the client's name first on a byrå's invoice, cut where it is longer than a line takes", () => {
    const line = usageLine('bank_payment', 14, 10)
    expect(invoiceLineDescription(line, '2026-11', 'Klienten AB')).toBe('Klienten AB: Betalningar via banken, november 2026: 4 st à 2,00 kr')
    expect(invoiceLineDescription(line, '2026-11', null)).toBe('Betalningar via banken, november 2026: 4 st à 2,00 kr')
    expect(invoiceLineDescription(line, '2026-11', 'K'.repeat(140))).toBe(`${'K'.repeat(100)}: Betalningar via banken, november 2026: 4 st à 2,00 kr`)
  })
})
