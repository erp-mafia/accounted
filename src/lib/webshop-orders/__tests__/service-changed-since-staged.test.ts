/**
 * A proposal to book one webshop order (gnubok_book_webshop_order) waits for
 * a person, and a store sync can change the order meanwhile: the approval
 * books the order the approver saw, or refuses.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BY_THE_PERSON, lookupsOver, opened, OPENED, PERSON, TODAY, unopenedYear } from '@/lib/bookkeeping/__tests__/unopened-year'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { createFakeDb, type FakeDb } from '@/lib/pos-sales/__tests__/fake-db'

const h = vi.hoisted(() => ({ createDraftEntry: vi.fn(), commitEntry: vi.fn(), fetchExchangeRate: vi.fn(), findFiscalPeriod: vi.fn() }))

vi.mock('@/lib/bookkeeping/engine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/engine')>()),
  findFiscalPeriod: h.findFiscalPeriod,
  createDraftEntry: h.createDraftEntry,
  commitEntry: h.commitEntry,
}))
vi.mock('@/lib/currency/riksbanken', () => ({ fetchExchangeRate: h.fetchExchangeRate }))
vi.mock('@/lib/api/v1/check-period-lock', () => ({ checkPeriodLock: vi.fn(async () => ({ locked: false })) }))
vi.mock('@/lib/bookkeeping/account-validation', () => ({ findUnresolvableAccounts: vi.fn(async () => []) }))
vi.mock('@/lib/webshop-orders/ensure-accounts', () => ({ ensureWebshopPrefillAccounts: vi.fn(async () => undefined) }))
vi.mock('@/lib/webshop-orders/order-underlag', () => ({ archiveWebshopOrderUnderlag: vi.fn(async () => ({ ok: true })) }))

import { planStagedOperation } from '@/lib/operations/stage'
import { webshopOrdersBook } from '@/lib/operations/webshop-orders'

const COMPANY = 'company-1'
const ORDER = '3f2a4b5c-1d2e-4f3a-8b9c-0d1e2f3a4b5c'
const PERIOD = '550e8400-e29b-41d4-a716-446655440000'
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() } as never
const LINES = [
  { account_number: '1686', debit_amount: 125, credit_amount: 0 },
  { account_number: '3001', debit_amount: 0, credit_amount: 100 },
  { account_number: '2611', debit_amount: 0, credit_amount: 25 },
]

let db: FakeDb
const ctx = () => ({ supabase: db.client as never, companyId: COMPANY, userId: 'user-1', log })

function seed(overrides: Record<string, unknown> = {}) {
  db = createFakeDb({
    webshop_orders: [
      {
        id: ORDER,
        company_id: COMPANY,
        platform: 'shopify',
        store_scope: 'butik.myshopify.com',
        row_type: 'order',
        parent_order_id: null,
        order_number: '#1042',
        status: 'paid',
        is_paid: true,
        order_date: '2026-10-14',
        paid_date: '2026-10-14',
        currency: 'SEK',
        total: 125,
        total_tax: 25,
        total_sek: 125,
        exchange_rate: 1,
        vat_breakdown: [{ rate: 25, net: 100, tax: 25 }],
        line_items: [],
        customer_country: 'SE',
        payment_method: 'shopify_payments',
        refunded_total: 0,
        journal_entry_id: null,
        invoice_id: null,
        legacy_transaction_id: null,
        manually_booked_at: null,
        ...overrides,
      },
    ],
    journal_entries: [],
    webshop_store_settings: [],
    fiscal_periods: [{ id: PERIOD, company_id: COMPANY, name: '2026', period_start: '2026-01-01', period_end: '2026-12-31' }],
  })
}

/** What the pending operation holds: the params the staging door writes. */
async function stage() {
  const input = { webshop_order_id: ORDER, lines: LINES, fiscal_period_id: PERIOD }
  const preview = await webshopOrdersBook.run(ctx(), input as never, { dryRun: true })
  if (!preview.ok || !preview.dryRun) throw new Error(`expected a preview: ${JSON.stringify(preview)}`)
  return planStagedOperation(webshopOrdersBook.mcp!.stage!, input, preview.preview)
}

/** The approval: the staged params, validated and run as the commit does. */
const approve = (params: Record<string, unknown>) =>
  webshopOrdersBook.run(ctx(), webshopOrdersBook.input.parse(params), { dryRun: false })

beforeEach(() => {
  vi.clearAllMocks()
  h.findFiscalPeriod.mockResolvedValue('fp-2026')
  h.createDraftEntry.mockResolvedValue({ id: 'draft-1' })
  h.commitEntry.mockResolvedValue({ id: 'je-1', voucher_series: 'A', voucher_number: 7 })
  seed()
})

describe('approving a staged webshop order booking', () => {
  it('books the order as it was staged', async () => {
    const { params } = await stage()
    expect(await approve(params)).toMatchObject({ ok: true, data: { journal_entry_id: 'je-1' } })
  })

  it('refuses, and posts nothing, when a store sync changed the order meanwhile', async () => {
    const { params } = await stage()
    Object.assign(db.tables.webshop_orders[0], { total: 250, total_tax: 50, total_sek: 250, vat_breakdown: [{ rate: 25, net: 200, tax: 50 }] })
    expect(await approve(params)).toMatchObject({ ok: false, code: 'WEBSHOP_ORDER_CHANGED', details: { order_number: '#1042' } })
    expect(h.createDraftEntry).not.toHaveBeenCalled()
    expect(h.commitEntry).not.toHaveBeenCalled()
  })

  it('does not take the rate its own first approval stored for a change of the order', async () => {
    seed({ currency: 'JPY', total: 1755, total_tax: 351, total_sek: null, exchange_rate: null, vat_breakdown: [{ rate: 25, net: 1404, tax: 351 }] })
    h.fetchExchangeRate.mockResolvedValue({ rate: 0.07123000000000001 })
    const { params } = await stage()
    h.commitEntry.mockRejectedValueOnce(new Error('period locked'))
    expect(await approve(params)).toMatchObject({ ok: false, code: 'WEBSHOP_ORDER_BOOKING_FAILED' })
    // As the column keeps it, six decimals.
    Object.assign(db.tables.webshop_orders[0], { exchange_rate: 0.07123 })
    expect(db.tables.webshop_orders[0]).toMatchObject({ total_sek: 125.01, journal_entry_id: null })
    expect(await approve(params)).toMatchObject({ ok: true })
  })

  it('still books a proposal staged before the figures were pinned', async () => {
    const { params } = await stage()
    delete params.order_fingerprint
    expect(await approve(params)).toMatchObject({ ok: true })
  })

  it('does not show the pinned figures to the approver', async () => {
    const { params, preview } = await stage()
    expect(params.order_fingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(preview).not.toHaveProperty('order_fingerprint')
  })
})

describe('an order dated in a räkenskapsår nobody has opened', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: TODAY })
    h.findFiscalPeriod.mockImplementation(lookupsOver(() => db.tables.fiscal_periods).findFiscalPeriod)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  /** The order, paid on the date, as an agent books it: without naming a fiscal period. */
  const run = (date: string, options: { dryRun: boolean }, lines = LINES) => {
    seed({ order_date: date, paid_date: date })
    Object.assign(db.tables, unopenedYear(COMPANY))
    return runWithActor(PERSON, () => webshopOrdersBook.run(ctx(), { webshop_order_id: ORDER, lines } as never, options))
  }

  it('is staged with the year it opens, which the approval opens and books in', async () => {
    const staged = await run('2027-01-04', { dryRun: true })
    if (!staged.ok || !staged.dryRun) throw new Error(`expected a preview: ${JSON.stringify(staged)}`)
    expect(staged.preview).toMatchObject({ journal_entry: { entry_date: '2027-01-04', opens_fiscal_year: OPENED } })
    expect(db.inserts).toEqual([])
    const { params } = planStagedOperation(webshopOrdersBook.mcp!.stage!, { webshop_order_id: ORDER, lines: LINES }, staged.preview)
    expect(await runWithActor(PERSON, () => approve(params))).toMatchObject({ ok: true, data: { journal_entry_id: 'je-1' } })
    expect(opened(db.tables.fiscal_periods)).toEqual(BY_THE_PERSON)
    expect(h.createDraftEntry.mock.calls[0][3].fiscal_period_id).toBe(db.tables.fiscal_periods[1].id)
  })

  it('opens nothing for lines it refuses, or for a date past the next year', async () => {
    expect(await run('2027-01-04', { dryRun: false }, LINES.slice(0, 2))).toMatchObject({ ok: false, code: 'JOURNAL_ENTRY_NOT_BALANCED' })
    expect(db.inserts).toEqual([])
    expect(await run('2028-01-04', { dryRun: false })).toMatchObject({ ok: false, code: 'FISCAL_PERIOD_NOT_FOUND' })
    expect(db.inserts).toEqual([])
    expect(h.createDraftEntry).not.toHaveBeenCalled()
  })
})
