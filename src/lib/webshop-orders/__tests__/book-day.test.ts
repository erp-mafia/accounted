import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BY_THE_PERSON, lookupsOver, opened, OPENED, PERSON, TODAY, unopenedYear } from '@/lib/bookkeeping/__tests__/unopened-year'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { createFakeDb, type FakeDb } from '@/lib/pos-sales/__tests__/fake-db'

const h = vi.hoisted(() => ({
  db: null as unknown as FakeDb,
  createDraftEntry: vi.fn(),
  commitEntry: vi.fn(),
  findFiscalPeriod: vi.fn(),
  checkPeriodLock: vi.fn(),
  findUnresolvableAccounts: vi.fn(),
  uploadDocument: vi.fn(),
  renderDay: vi.fn(),
}))

vi.mock('@/lib/bookkeeping/engine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/engine')>()),
  createDraftEntry: h.createDraftEntry,
  commitEntry: h.commitEntry,
  findFiscalPeriod: h.findFiscalPeriod,
}))
vi.mock('@/lib/api/v1/check-period-lock', () => ({ checkPeriodLock: h.checkPeriodLock }))
vi.mock('@/lib/bookkeeping/account-validation', () => ({ findUnresolvableAccounts: h.findUnresolvableAccounts }))
vi.mock('@/lib/core/documents/document-service', () => ({ uploadDocument: h.uploadDocument }))
vi.mock('@/lib/webshop-orders/ensure-accounts', () => ({ ensureWebshopPrefillAccounts: vi.fn(async () => undefined) }))
vi.mock('../day-underlag', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../day-underlag')>()),
  renderWebshopDayUnderlagPdf: h.renderDay,
}))

import { bookWebshopDay, sumDayLines } from '../book-day'

const COMPANY = 'company-1'
const DAY = '2026-10-14'
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() } as never

let seq = 0
function order(overrides: Record<string, unknown> = {}) {
  seq += 1
  return {
    id: `order-${seq}`,
    company_id: COMPANY,
    platform: 'shopify',
    store_scope: 'butik.myshopify.com',
    store_label: 'Butiken',
    row_type: 'order',
    parent_order_id: null,
    order_number: `#10${seq}`,
    status: 'paid',
    is_paid: true,
    order_date: DAY,
    paid_date: DAY,
    currency: 'SEK',
    total: 125,
    total_tax: 25,
    total_sek: 125,
    exchange_rate: 1,
    vat_breakdown: [{ rate: 25, net: 100, tax: 25 }],
    line_items: [],
    customer_country: 'SE',
    payment_method: 'shopify_payments',
    payment_method_title: 'shopify_payments',
    journal_entry_id: null,
    invoice_id: null,
    manually_booked_at: null,
    legacy_transaction_id: null,
    created_at: `${DAY}T10:0${seq % 10}:00Z`,
    ...overrides,
  }
}

function refund(parentId: string, overrides: Record<string, unknown> = {}) {
  return order({
    row_type: 'refund',
    parent_order_id: parentId,
    status: 'refund',
    total: -50,
    total_tax: -10,
    total_sek: -50,
    vat_breakdown: [{ rate: 25, net: 40, tax: 10 }],
    ...overrides,
  })
}

function seed(rows: Record<string, unknown>[]) {
  h.db = createFakeDb({
    webshop_orders: rows,
    webshop_store_settings: [],
    company_settings: [{ company_id: COMPANY, company_name: 'Exempel AB', org_number: '556677-8899' }],
    journal_entries: [],
  })
}

function ctx() {
  return { supabase: h.db.client as never, companyId: COMPANY, userId: 'user-1', log }
}

const INPUT = { platform: 'shopify' as const, store_scope: 'butik.myshopify.com', date: DAY, payment_method: 'shopify_payments' }

function row(id: string) {
  return h.db.tables.webshop_orders.find((r) => r.id === id)!
}

beforeEach(() => {
  vi.clearAllMocks()
  seq = 0
  h.checkPeriodLock.mockResolvedValue({ locked: false })
  h.findFiscalPeriod.mockResolvedValue('fp-2026')
  h.findUnresolvableAccounts.mockResolvedValue([])
  h.createDraftEntry.mockImplementation(async () => {
    h.db.tables.journal_entries.push({ id: 'je-1', status: 'draft' })
    return { id: 'je-1' }
  })
  h.commitEntry.mockResolvedValue({ id: 'je-1', voucher_series: 'L', voucher_number: 41, entry_date: DAY })
  h.renderDay.mockResolvedValue({ bytes: new Uint8Array([37, 80, 68, 70]), filename: 'Dagssammanstallning_Shopify_2026-10-14_shopify_payments.pdf' })
  h.uploadDocument.mockResolvedValue({ id: 'doc-1' })
})

describe('sumDayLines', () => {
  it('sums every order per account and side, debits first, and stays balanced', () => {
    const lines = sumDayLines(
      [
        [
          { account_number: '1686', debit_amount: 125, credit_amount: 0 },
          { account_number: '3001', debit_amount: 0, credit_amount: 100 },
          { account_number: '2611', debit_amount: 0, credit_amount: 25 },
        ],
        [
          { account_number: '1686', debit_amount: 0.3, credit_amount: 0 },
          { account_number: '3001', debit_amount: 0, credit_amount: 0.1 },
          { account_number: '2611', debit_amount: 0, credit_amount: 0.2 },
        ],
        // A refund: the reverse sides, kept apart from the sales.
        [
          { account_number: '3001', debit_amount: 40, credit_amount: 0 },
          { account_number: '2611', debit_amount: 10, credit_amount: 0 },
          { account_number: '1686', debit_amount: 0, credit_amount: 50 },
        ],
      ],
      'Dag',
    )
    expect(lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['1686', 125.3, 0],
      ['2611', 10, 0],
      ['3001', 40, 0],
      ['1686', 0, 50],
      ['2611', 0, 25.2],
      ['3001', 0, 100.1],
    ])
    const debit = lines.reduce((s, l) => s + l.debit_amount, 0)
    const credit = lines.reduce((s, l) => s + l.credit_amount, 0)
    expect(Math.round(debit * 100)).toBe(Math.round(credit * 100))
    expect(lines.every((l) => l.line_description === 'Dag')).toBe(true)
    // A store in kronor: no line states a foreign amount, as before.
    expect(lines.some((l) => 'currency' in l || 'amount_in_currency' in l || 'exchange_rate' in l)).toBe(false)
  })

  it('keeps the order currency on a summed line when every order line behind it states one, and no rate', () => {
    // Two USD orders and a refund, as buildOrderBooking writes them, on the
    // day's rate; the bank rows in USD are measured against the 1932 line.
    const usd = (amount: number) => ({ currency: 'USD', amount_in_currency: amount, exchange_rate: 10.5 })
    const lines = sumDayLines(
      [
        [
          { account_number: '1932', debit_amount: 1050, credit_amount: 0, ...usd(100) },
          { account_number: '3105', debit_amount: 0, credit_amount: 1050, ...usd(100) },
        ],
        [
          { account_number: '1932', debit_amount: 262.5, credit_amount: 0, ...usd(25) },
          { account_number: '3105', debit_amount: 0, credit_amount: 262.5, ...usd(25) },
        ],
        [
          { account_number: '3105', debit_amount: 105, credit_amount: 0, ...usd(10) },
          { account_number: '1932', debit_amount: 0, credit_amount: 105, ...usd(10) },
        ],
      ],
      'Dag',
    )
    expect(lines).toEqual([
      { account_number: '1932', debit_amount: 1312.5, credit_amount: 0, line_description: 'Dag', currency: 'USD', amount_in_currency: 125 },
      { account_number: '3105', debit_amount: 105, credit_amount: 0, line_description: 'Dag', currency: 'USD', amount_in_currency: 10 },
      { account_number: '1932', debit_amount: 0, credit_amount: 105, line_description: 'Dag', currency: 'USD', amount_in_currency: 10 },
      { account_number: '3105', debit_amount: 0, credit_amount: 1312.5, line_description: 'Dag', currency: 'USD', amount_in_currency: 125 },
    ])
  })

  it('states no foreign amount on a line with a contributor in kronor, in another currency or without one', () => {
    const lines = sumDayLines(
      [
        [
          { account_number: '1932', debit_amount: 1050, credit_amount: 0, currency: 'USD', amount_in_currency: 100, exchange_rate: 10.5 },
          { account_number: '3105', debit_amount: 0, credit_amount: 1049.99, currency: 'USD', amount_in_currency: 100, exchange_rate: 10.5 },
          // The öresavrundning carries no foreign amount.
          { account_number: '3740', debit_amount: 0, credit_amount: 0.01 },
        ],
        [
          { account_number: '1932', debit_amount: 110, credit_amount: 0, currency: 'EUR', amount_in_currency: 10, exchange_rate: 11 },
          { account_number: '3105', debit_amount: 0, credit_amount: 110, currency: 'EUR', amount_in_currency: 10, exchange_rate: 11 },
        ],
        [
          { account_number: '3740', debit_amount: 0, credit_amount: 0.02, currency: 'USD', amount_in_currency: 0 },
        ],
      ],
      'Dag',
    )
    expect(lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount, l.currency, l.amount_in_currency])).toEqual([
      ['1932', 1160, 0, undefined, undefined],
      ['3105', 0, 1159.99, undefined, undefined],
      ['3740', 0, 0.03, undefined, undefined],
    ])
  })

  it('sums the foreign amount of orders on different rates', () => {
    const lines = sumDayLines(
      [
        [
          { account_number: '1932', debit_amount: 1050, credit_amount: 0, currency: 'USD', amount_in_currency: 100, exchange_rate: 10.5 },
          { account_number: '3105', debit_amount: 0, credit_amount: 1050, currency: 'USD', amount_in_currency: 100, exchange_rate: 10.5 },
        ],
        [
          { account_number: '1932', debit_amount: 530, credit_amount: 0, currency: 'USD', amount_in_currency: 50.01, exchange_rate: 10.6 },
          { account_number: '3105', debit_amount: 0, credit_amount: 530, currency: 'USD', amount_in_currency: 50.01, exchange_rate: 10.6 },
        ],
      ],
      'Dag',
    )
    expect(lines[0]).toEqual({ account_number: '1932', debit_amount: 1580, credit_amount: 0, line_description: 'Dag', currency: 'USD', amount_in_currency: 150.01 })
  })
})

describe('bookWebshopDay', () => {
  it('books the day and payment method as one verifikat, links every row and archives the summary', async () => {
    const a = order()
    const b = order({ total: 250, total_tax: 50, total_sek: 250, vat_breakdown: [{ rate: 25, net: 200, tax: 50 }] })
    const r = refund(a.id)
    const otherMethod = order({ payment_method: 'paypal' })
    const otherDay = order({ paid_date: '2026-10-15', order_date: '2026-10-15' })
    const booked = order({ journal_entry_id: 'je-old' })
    seed([a, b, r, otherMethod, otherDay, booked])

    const outcome = await bookWebshopDay(ctx(), INPUT)

    expect(outcome).toMatchObject({
      ok: true,
      data: { journal_entry_id: 'je-1', voucher_series: 'L', voucher_number: 41, entry_date: DAY, skipped: [], underlag_document_id: 'doc-1' },
    })
    if (!outcome.ok || outcome.dryRun) throw new Error('expected a booking')
    expect(outcome.data.booked.map((o) => o.webshop_order_id)).toEqual([a.id, b.id, r.id])

    expect(h.createDraftEntry).toHaveBeenCalledTimes(1)
    const input = h.createDraftEntry.mock.calls[0][3]
    expect(input).toMatchObject({
      fiscal_period_id: 'fp-2026',
      entry_date: DAY,
      source_type: 'webshop_order',
      description: 'Dagsförsäljning 2026-10-14 Butiken (shopify_payments)',
    })
    expect(input.source_id).toBeUndefined()
    expect(input.lines.map((l: { account_number: string; debit_amount: number; credit_amount: number }) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['1686', 375, 0],
      ['2611', 10, 0],
      ['3001', 40, 0],
      ['1686', 0, 50],
      ['2611', 0, 75],
      ['3001', 0, 300],
    ])

    for (const id of [a.id, b.id, r.id]) expect(row(id).journal_entry_id).toBe('je-1')
    expect(row(otherMethod.id).journal_entry_id).toBeNull()
    expect(row(otherDay.id).journal_entry_id).toBeNull()
    expect(row(booked.id).journal_entry_id).toBe('je-old')

    const upload = h.uploadDocument.mock.calls[0]
    expect(upload[3].name).toBe('Dagssammanstallning_Shopify_2026-10-14_shopify_payments.pdf')
    expect(upload[4]).toMatchObject({ upload_source: 'system', journal_entry_id: 'je-1', extractionOwner: 'none' })
  })

  it('previews on a dry run with the rows to pin and writes nothing', async () => {
    const a = order()
    seed([a])
    const outcome = await bookWebshopDay(ctx(), INPUT, { dryRun: true })
    expect(outcome).toMatchObject({ ok: true, dryRun: true, preview: { order_ids: [a.id], date: DAY, store_label: 'Butiken' } })
    expect(h.createDraftEntry).not.toHaveBeenCalled()
    expect(row(a.id).journal_entry_id).toBeNull()
  })

  it('takes a row without a paid date on its order date', async () => {
    const a = order({ paid_date: null })
    seed([a])
    const outcome = await bookWebshopDay(ctx(), INPUT)
    expect(outcome).toMatchObject({ ok: true })
    expect(row(a.id).journal_entry_id).toBe('je-1')
  })

  it('leaves out an order that needs review, reports it, and books the rest', async () => {
    const a = order()
    const noSplit = order({ vat_breakdown: [] })
    seed([a, noSplit])
    const outcome = await bookWebshopDay(ctx(), INPUT)
    expect(outcome).toMatchObject({
      ok: true,
      data: { skipped: [{ webshop_order_id: noSplit.id, code: 'WEBSHOP_ORDER_VAT_BREAKDOWN_MISSING' }] },
      warnings: [{ code: 'WEBSHOP_DAY_ORDERS_SKIPPED' }],
    })
    expect(row(a.id).journal_entry_id).toBe('je-1')
    expect(row(noSplit.id).journal_entry_id).toBeNull()
  })

  it("leaves out an order the Kustom report already booked (#3810), books the rest, and the Kustom day leaves out its open copy", async () => {
    const a = order()
    const twin = order()
    const kustomBooked = order({
      platform: 'kustom',
      store_scope: 'M100',
      order_number: twin.order_number,
      payment_method: 'kustom',
      journal_entry_id: 'je-k',
      manually_voided: false,
      hidden_at: null,
    })
    const kustomOpen = order({
      platform: 'kustom',
      store_scope: 'M100',
      order_number: a.order_number,
      payment_method: 'kustom',
      manually_voided: false,
      hidden_at: null,
    })
    seed([a, twin, kustomBooked, kustomOpen])
    h.db.tables.journal_entries.push({ id: 'je-k', company_id: COMPANY, status: 'posted', voucher_series: 'L', fiscal_period_id: 'fp-2026' })

    const outcome = await bookWebshopDay(ctx(), INPUT)
    expect(outcome).toMatchObject({
      ok: true,
      data: { skipped: [{ webshop_order_id: twin.id, order_number: twin.order_number, code: 'WEBSHOP_ORDER_BOOKED_FROM_OTHER_SOURCE' }] },
    })
    expect(row(a.id).journal_entry_id).toBe('je-1')
    expect(row(twin.id).journal_entry_id).toBeNull()

    // The Kustom day: its row of the order the shop just booked is left out.
    const kustomDay = await bookWebshopDay(ctx(), { platform: 'kustom', store_scope: 'M100', date: DAY, payment_method: 'kustom' })
    expect(kustomDay).toMatchObject({ ok: false, code: 'WEBSHOP_DAY_NOTHING_BOOKABLE' })
    expect(row(kustomOpen.id).journal_entry_id).toBeNull()
  })

  it('loses the whole day when the Kustom row of one of its orders is posted while the day is booked, and posts nothing', async () => {
    const a = order()
    const twin = order()
    const kustomOpen = order({
      platform: 'kustom',
      store_scope: 'M100',
      order_number: twin.order_number,
      payment_method: 'kustom',
      manually_voided: false,
      hidden_at: null,
    })
    seed([a, twin, kustomOpen])
    // Between the guard and the claim, another request posts the Kustom row.
    h.createDraftEntry.mockImplementationOnce(async () => {
      h.db.tables.journal_entries.push({ id: 'je-1', status: 'draft' })
      h.db.tables.journal_entries.push({ id: 'je-k', company_id: COMPANY, status: 'posted', voucher_series: 'L', fiscal_period_id: 'fp-2026' })
      row(kustomOpen.id).journal_entry_id = 'je-k'
      return { id: 'je-1' }
    })
    const outcome = await bookWebshopDay(ctx(), INPUT)
    expect(outcome).toMatchObject({ ok: false, code: 'WEBSHOP_DAY_CHANGED', details: { webshop_order_ids: [twin.id] } })
    expect(h.commitEntry).not.toHaveBeenCalled()
    expect(row(a.id).journal_entry_id).toBeNull()
    expect(row(twin.id).journal_entry_id).toBeNull()
  })

  it('refuses when no order of the day can be booked unattended', async () => {
    seed([order({ vat_breakdown: [] })])
    const outcome = await bookWebshopDay(ctx(), INPUT)
    expect(outcome).toMatchObject({ ok: false, code: 'WEBSHOP_DAY_NOTHING_BOOKABLE' })
    expect(h.createDraftEntry).not.toHaveBeenCalled()
  })

  it('refuses an empty day', async () => {
    seed([order({ payment_method: 'paypal' })])
    expect(await bookWebshopDay(ctx(), INPUT)).toMatchObject({ ok: false, code: 'WEBSHOP_DAY_EMPTY' })
  })

  it('refuses when a reviewed row was booked since, and books nothing', async () => {
    const a = order()
    const b = order()
    seed([a, b])
    row(b.id).journal_entry_id = 'je-other'
    const outcome = await bookWebshopDay(ctx(), { ...INPUT, expected_order_ids: [a.id, b.id] })
    expect(outcome).toMatchObject({ ok: false, code: 'WEBSHOP_DAY_CHANGED', details: { webshop_order_ids: [b.id] } })
    expect(h.createDraftEntry).not.toHaveBeenCalled()
    expect(row(a.id).journal_entry_id).toBeNull()
  })

  it('books only the reviewed rows when an order arrives after the review', async () => {
    const a = order()
    const late = order()
    seed([a, late])
    const outcome = await bookWebshopDay(ctx(), { ...INPUT, expected_order_ids: [a.id] })
    expect(outcome).toMatchObject({ ok: true })
    expect(row(a.id).journal_entry_id).toBe('je-1')
    expect(row(late.id).journal_entry_id).toBeNull()
  })

  it('refuses an approval whose lines differ from the reviewed ones, and books nothing', async () => {
    const a = order()
    seed([a])
    const preview = await bookWebshopDay(ctx(), INPUT, { dryRun: true })
    if (!preview.ok || !preview.dryRun) throw new Error('expected a preview')
    const sha = preview.preview.lines_sha256 as string
    expect(sha).toMatch(/^[0-9a-f]{64}$/)
    // The store raises the order after the review.
    Object.assign(row(a.id), { total: 250, total_tax: 50, total_sek: 250, vat_breakdown: [{ rate: 25, net: 200, tax: 50 }] })
    const outcome = await bookWebshopDay(ctx(), { ...INPUT, expected_order_ids: [a.id], expected_lines_sha256: sha })
    expect(outcome).toMatchObject({ ok: false, code: 'WEBSHOP_DAY_CHANGED' })
    expect(h.createDraftEntry).not.toHaveBeenCalled()
  })

  it('books an approval whose lines are the reviewed ones', async () => {
    const a = order()
    seed([a])
    const preview = await bookWebshopDay(ctx(), INPUT, { dryRun: true })
    if (!preview.ok || !preview.dryRun) throw new Error('expected a preview')
    const outcome = await bookWebshopDay(ctx(), {
      ...INPUT,
      expected_order_ids: [a.id],
      expected_lines_sha256: preview.preview.lines_sha256 as string,
    })
    expect(outcome).toMatchObject({ ok: true })
  })

  it('loses the day to a row the sync changed between its derivation and the claim', async () => {
    const a = order()
    const b = order()
    seed([a, b])
    h.createDraftEntry.mockImplementation(async () => {
      h.db.tables.journal_entries.push({ id: 'je-1', status: 'draft' })
      Object.assign(row(b.id), { total: 999, total_sek: 999 })
      return { id: 'je-1' }
    })
    const outcome = await bookWebshopDay(ctx(), INPUT)
    expect(outcome).toMatchObject({ ok: false, code: 'WEBSHOP_DAY_CHANGED', details: { webshop_order_ids: [b.id] } })
    expect(row(a.id).journal_entry_id).toBeNull()
    expect(row(b.id).journal_entry_id).toBeNull()
    expect(h.db.tables.journal_entries.find((e) => e.id === 'je-1')?.status).toBe('cancelled')
    expect(h.commitEntry).not.toHaveBeenCalled()
  })

  it('loses the day to an order the store cancelled between its derivation and the claim', async () => {
    const a = order()
    const b = order()
    seed([a, b])
    h.createDraftEntry.mockImplementation(async () => {
      h.db.tables.journal_entries.push({ id: 'je-1', status: 'draft' })
      Object.assign(row(b.id), { status: 'cancelled', refunded_total: 0 })
      return { id: 'je-1' }
    })
    const outcome = await bookWebshopDay(ctx(), INPUT)
    expect(outcome).toMatchObject({ ok: false, code: 'WEBSHOP_DAY_CHANGED', details: { webshop_order_ids: [b.id] } })
    expect(row(b.id).journal_entry_id).toBeNull()
    expect(h.commitEntry).not.toHaveBeenCalled()
  })

  it('loses the day to an order the sync found in the transactions feed before the claim', async () => {
    const a = order()
    seed([a])
    h.createDraftEntry.mockImplementation(async () => {
      h.db.tables.journal_entries.push({ id: 'je-1', status: 'draft' })
      Object.assign(row(a.id), { legacy_transaction_id: 'tx-1' })
      return { id: 'je-1' }
    })
    const outcome = await bookWebshopDay(ctx(), INPUT)
    expect(outcome).toMatchObject({ ok: false, code: 'WEBSHOP_DAY_CHANGED', details: { webshop_order_ids: [a.id] } })
    expect(h.commitEntry).not.toHaveBeenCalled()
  })

  it('loses the day to an order the store gave another number before the claim', async () => {
    const a = order()
    seed([a])
    h.createDraftEntry.mockImplementation(async () => {
      h.db.tables.journal_entries.push({ id: 'je-1', status: 'draft' })
      Object.assign(row(a.id), { order_number: '#9999' })
      return { id: 'je-1' }
    })
    const outcome = await bookWebshopDay(ctx(), INPUT)
    expect(outcome).toMatchObject({ ok: false, code: 'WEBSHOP_DAY_CHANGED', details: { webshop_order_ids: [a.id] } })
    expect(row(a.id).journal_entry_id).toBeNull()
    expect(h.commitEntry).not.toHaveBeenCalled()
  })

  it.each([
    ['tries the release of a lost day again when it fails', 1, 'WEBSHOP_DAY_CHANGED', null],
    ['does not ask for a new proposal when a lost day could not be released', 2, 'WEBSHOP_DAY_BOOKING_FAILED', 'je-1'],
  ])('%s', async (_what, failures, code, leftOn) => {
    const a = order()
    seed([a])
    h.createDraftEntry.mockImplementation(async () => {
      h.db.tables.journal_entries.push({ id: 'je-1', status: 'draft' })
      Object.assign(row(a.id), { total: 999, total_sek: 999 })
      return { id: 'je-1' }
    })
    // The first `failures` releases answer an error and write nothing.
    const db = h.db.client
    let left = failures
    const client = {
      from: (table: string) => {
        const query = db.from(table) as { update: (patch: Record<string, unknown>) => unknown }
        const update = query.update
        query.update = (patch) => {
          if (table !== 'webshop_orders' || patch.journal_entry_id !== null || left === 0) return update(patch)
          left -= 1
          const refused = { in: () => refused, eq: () => refused, then: (done: (r: unknown) => unknown) => done({ data: null, error: { message: 'statement timeout' } }) }
          return refused
        }
        return query
      },
    }
    const outcome = await bookWebshopDay({ ...ctx(), supabase: client as never }, INPUT)
    expect(outcome).toMatchObject({ ok: false, code })
    expect(row(a.id).journal_entry_id).toBe(leftOn)
    expect(h.db.tables.journal_entries.find((e) => e.id === 'je-1')?.status).toBe('cancelled')
    expect(h.commitEntry).not.toHaveBeenCalled()
  })

  it('keeps the day when an order\'s status moves on without a cancel', async () => {
    const a = order()
    seed([a])
    h.createDraftEntry.mockImplementation(async () => {
      h.db.tables.journal_entries.push({ id: 'je-1', status: 'draft' })
      Object.assign(row(a.id), { status: 'completed' })
      return { id: 'je-1' }
    })
    expect(await bookWebshopDay(ctx(), INPUT)).toMatchObject({ ok: true })
  })

  it('loses the whole day to a row booked between the read and the claim, and releases every claim', async () => {
    const a = order()
    const b = order()
    seed([a, b])
    h.createDraftEntry.mockImplementation(async () => {
      h.db.tables.journal_entries.push({ id: 'je-1', status: 'draft' })
      row(b.id).journal_entry_id = 'je-race'
      return { id: 'je-1' }
    })
    const outcome = await bookWebshopDay(ctx(), INPUT)
    expect(outcome).toMatchObject({ ok: false, code: 'WEBSHOP_DAY_CHANGED' })
    expect(row(a.id).journal_entry_id).toBeNull()
    expect(row(b.id).journal_entry_id).toBe('je-race')
    expect(h.db.tables.journal_entries.find((e) => e.id === 'je-1')?.status).toBe('cancelled')
    expect(h.commitEntry).not.toHaveBeenCalled()
  })

  it('releases the claims and cancels the draft when the commit fails', async () => {
    const a = order()
    seed([a])
    h.commitEntry.mockRejectedValue(new Error('commit failed'))
    const outcome = await bookWebshopDay(ctx(), INPUT)
    expect(outcome).toMatchObject({ ok: false, code: 'WEBSHOP_DAY_BOOKING_FAILED' })
    expect(row(a.id).journal_entry_id).toBeNull()
    expect(h.db.tables.journal_entries.find((e) => e.id === 'je-1')?.status).toBe('cancelled')
  })

  it('refuses a locked day before drafting', async () => {
    seed([order()])
    h.checkPeriodLock.mockResolvedValue({ locked: true, reason: 'period_locked', fiscal_period_id: 'fp-2026' })
    expect(await bookWebshopDay(ctx(), INPUT)).toMatchObject({ ok: false, code: 'PERIOD_LOCKED' })
    expect(h.createDraftEntry).not.toHaveBeenCalled()
  })

  describe('a day in a räkenskapsår nobody has opened', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'], now: TODAY })
      const lookups = lookupsOver(() => h.db.tables.fiscal_periods)
      h.findFiscalPeriod.mockImplementation(lookups.findFiscalPeriod)
      h.checkPeriodLock.mockImplementation(lookups.checkPeriodLock)
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    const book = (date: string, options: { dryRun?: boolean } = {}) => {
      seed([order({ order_date: date, paid_date: date })])
      Object.assign(h.db.tables, unopenedYear(COMPANY))
      return runWithActor(PERSON, () => bookWebshopDay(ctx(), { ...INPUT, date }, options))
    }

    it('opens the year a person books it in', async () => {
      expect(await book('2027-01-04')).toMatchObject({ ok: true, data: { journal_entry_id: 'je-1' } })
      expect(opened(h.db.tables.fiscal_periods)).toEqual(BY_THE_PERSON)
      expect(h.createDraftEntry.mock.calls[0][3].fiscal_period_id).toBe(h.db.tables.fiscal_periods[1].id)
    })

    it('previews it with the year it opens, and opens nothing', async () => {
      expect(await book('2027-01-04', { dryRun: true })).toMatchObject({
        ok: true,
        dryRun: true,
        preview: { journal_entry: { entry_date: '2027-01-04', opens_fiscal_year: OPENED } },
      })
      expect(h.db.inserts).toEqual([])
    })

    it('opens nothing for a day it refuses, or for one past the next year', async () => {
      h.findUnresolvableAccounts.mockResolvedValueOnce(['3999'])
      expect(await book('2027-01-04')).toMatchObject({ ok: false, code: 'ACCOUNTS_NOT_IN_CHART' })
      expect(h.db.inserts).toEqual([])
      expect(await book('2028-01-04')).toMatchObject({ ok: false, code: 'FISCAL_PERIOD_NOT_FOUND' })
      expect(h.db.inserts).toEqual([])
      expect(h.createDraftEntry).not.toHaveBeenCalled()
    })
  })

  it('still books when the summary cannot be archived, with a warning', async () => {
    seed([order()])
    h.renderDay.mockRejectedValue(new Error('render failed'))
    const outcome = await bookWebshopDay(ctx(), INPUT)
    expect(outcome).toMatchObject({
      ok: true,
      data: { journal_entry_id: 'je-1', underlag_document_id: null },
      warnings: [{ code: 'WEBSHOP_DAY_UNDERLAG_NOT_ARCHIVED' }],
    })
  })

  describe('the series the store books the payment method in', () => {
    function seedStoreSeries(rows: Record<string, unknown>[], voucher_series: string | null) {
      seed(rows)
      h.db.tables.webshop_store_settings.push({
        company_id: COMPANY,
        platform: 'shopify',
        store_scope: 'butik.myshopify.com',
        payment_method_account_map: { shopify_payments: { mode: 'book', account: '1686', voucher_series } },
        country_account_rules: [],
      })
    }

    it('numbers the day\'s verifikat in it', async () => {
      seedStoreSeries([order(), order()], 'T')

      const outcome = await bookWebshopDay(ctx(), INPUT)

      expect(outcome).toMatchObject({ ok: true })
      expect(h.createDraftEntry.mock.calls[0][3]).toMatchObject({ source_type: 'webshop_order', voucher_series: 'T' })
    })

    it('leaves the series to the company when the store names none', async () => {
      seedStoreSeries([order()], null)

      await bookWebshopDay(ctx(), INPUT)

      expect(h.createDraftEntry.mock.calls[0][3].voucher_series).toBeUndefined()
    })

    it('keeps a released row\'s series over the store\'s', async () => {
      seedStoreSeries([order(), order({ journal_entry_id: 'je-rev' })], 'T')
      h.db.tables.journal_entries.push({
        id: 'je-rev',
        company_id: COMPANY,
        source_type: 'webshop_order',
        status: 'reversed',
        voucher_series: 'L',
        fiscal_period_id: 'fp-2026',
        correction_of_id: null,
      })

      await bookWebshopDay(ctx(), INPUT)

      expect(h.createDraftEntry.mock.calls[0][3]).toMatchObject({ voucher_series: 'L' })
    })

    // The approver reads the series off the dry run, before the verifikat is
    // numbered in it.
    describe('stated by the dry run', () => {
      async function previewedSeries(): Promise<unknown> {
        h.db.tables.company_settings[0].default_voucher_series_per_source_type = { webshop_order: 'W' }
        const outcome = await bookWebshopDay(ctx(), INPUT, { dryRun: true })
        if (!outcome.ok || !outcome.dryRun) throw new Error('expected a preview')
        return (outcome.preview.journal_entry as { voucher_series?: string }).voucher_series
      }

      it('is the store\'s for the payment method, over the company\'s', async () => {
        seedStoreSeries([order()], 'T')
        expect(await previewedSeries()).toBe('T')
      })

      it('is the company\'s for webshop orders when the store names none', async () => {
        seedStoreSeries([order()], null)
        expect(await previewedSeries()).toBe('W')
      })

      it('is the reversed verifikat\'s for a released row, over the store\'s', async () => {
        seedStoreSeries([order({ journal_entry_id: 'je-rev' })], 'T')
        h.db.tables.journal_entries.push({
          id: 'je-rev',
          company_id: COMPANY,
          source_type: 'webshop_order',
          status: 'reversed',
          voucher_series: 'L',
          fiscal_period_id: 'fp-2026',
          correction_of_id: null,
        })
        expect(await previewedSeries()).toBe('L')
      })
    })
  })

  describe('orders a storno released from their verifikat', () => {
    // je-rev: an earlier day verifikat of these orders, reversed by a plain
    // storno in series L of the day's fiscal year.
    const reversed = (overrides: Record<string, unknown> = {}) => ({
      id: 'je-rev',
      company_id: COMPANY,
      source_type: 'webshop_order',
      status: 'reversed',
      voucher_series: 'L',
      fiscal_period_id: 'fp-2026',
      correction_of_id: null,
      ...overrides,
    })
    function seedReleased(rows: Record<string, unknown>[], entries: Record<string, unknown>[]) {
      seed(rows)
      h.db.tables.journal_entries.push(...entries)
    }

    it('books them with the day in the reversed verifikat\'s series, moving each pointer to the new verifikat', async () => {
      const fresh = order()
      const releasedA = order({ journal_entry_id: 'je-rev' })
      const releasedB = order({ journal_entry_id: 'je-rev' })
      seedReleased([fresh, releasedA, releasedB], [reversed()])

      const outcome = await bookWebshopDay(ctx(), INPUT)

      expect(outcome).toMatchObject({ ok: true, data: { journal_entry_id: 'je-1', skipped: [] } })
      if (!outcome.ok || outcome.dryRun) throw new Error('expected a booking')
      expect(outcome.data.booked.map((o) => o.webshop_order_id)).toEqual([fresh.id, releasedA.id, releasedB.id])
      expect(h.createDraftEntry.mock.calls[0][3]).toMatchObject({ voucher_series: 'L', fiscal_period_id: 'fp-2026' })
      for (const id of [fresh.id, releasedA.id, releasedB.id]) expect(row(id).journal_entry_id).toBe('je-1')
    })

    it('leaves out a row released in another fiscal year, for the single-order dialog', async () => {
      const fresh = order()
      const lastYear = order({ journal_entry_id: 'je-rev' })
      seedReleased([fresh, lastYear], [reversed({ fiscal_period_id: 'fp-2025' })])

      const outcome = await bookWebshopDay(ctx(), INPUT)

      expect(outcome).toMatchObject({
        ok: true,
        data: { skipped: [{ webshop_order_id: lastYear.id, code: 'WEBSHOP_ORDER_REBOOK_OTHER_SERIES_OR_YEAR' }] },
      })
      expect(h.createDraftEntry.mock.calls[0][3].voucher_series).toBeUndefined()
      expect(row(fresh.id).journal_entry_id).toBe('je-1')
      expect(row(lastYear.id).journal_entry_id).toBe('je-rev')
    })

    it('leaves out a released row of another series than the day\'s first released row', async () => {
      const first = order({ journal_entry_id: 'je-rev' })
      const otherSeries = order({ journal_entry_id: 'je-rev-a' })
      seedReleased([first, otherSeries], [reversed(), reversed({ id: 'je-rev-a', voucher_series: 'A' })])

      const outcome = await bookWebshopDay(ctx(), INPUT)

      expect(outcome).toMatchObject({
        ok: true,
        data: { skipped: [{ webshop_order_id: otherSeries.id, code: 'WEBSHOP_ORDER_REBOOK_OTHER_SERIES_OR_YEAR' }] },
      })
      expect(h.createDraftEntry.mock.calls[0][3]).toMatchObject({ voucher_series: 'L' })
      expect(row(first.id).journal_entry_id).toBe('je-1')
      expect(row(otherSeries.id).journal_entry_id).toBe('je-rev-a')
    })

    it('gives a released row its reversed verifikat back, never nothing, when the commit fails', async () => {
      const fresh = order()
      const released = order({ journal_entry_id: 'je-rev' })
      seedReleased([fresh, released], [reversed()])
      h.commitEntry.mockRejectedValue(new Error('commit failed'))

      const outcome = await bookWebshopDay(ctx(), INPUT)

      expect(outcome).toMatchObject({ ok: false, code: 'WEBSHOP_DAY_BOOKING_FAILED' })
      expect(row(fresh.id).journal_entry_id).toBeNull()
      expect(row(released.id).journal_entry_id).toBe('je-rev')
      expect(h.db.tables.journal_entries.find((e) => e.id === 'je-1')?.status).toBe('cancelled')
    })

    it('leaves a row out while a rättelse stands in place of its reversed verifikat', async () => {
      const fresh = order()
      const corrected = order({ journal_entry_id: 'je-rev' })
      seedReleased([fresh, corrected], [reversed(), { id: 'je-fix', company_id: COMPANY, status: 'posted', correction_of_id: 'je-rev' }])

      const outcome = await bookWebshopDay(ctx(), INPUT)

      if (!outcome.ok || outcome.dryRun) throw new Error('expected a booking')
      expect(outcome.data.booked.map((o) => o.webshop_order_id)).toEqual([fresh.id])
      expect(row(corrected.id).journal_entry_id).toBe('je-rev')
    })

    it('leaves a row out once the storno is deleted and its verifikat is posted again', async () => {
      const fresh = order()
      const postedAgain = order({ journal_entry_id: 'je-rev' })
      seedReleased([fresh, postedAgain], [reversed({ status: 'posted' })])

      const outcome = await bookWebshopDay(ctx(), INPUT)

      if (!outcome.ok || outcome.dryRun) throw new Error('expected a booking')
      expect(outcome.data.booked.map((o) => o.webshop_order_id)).toEqual([fresh.id])
      expect(row(postedAgain.id).journal_entry_id).toBe('je-rev')
    })
  })
})
