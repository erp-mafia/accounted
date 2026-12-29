import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase, makeInvoice } from '@/tests/helpers'

const { fetchExchangeRate, unlinkedVerifikatRefusal } = vi.hoisted(() => ({ fetchExchangeRate: vi.fn(), unlinkedVerifikatRefusal: vi.fn() }))
vi.mock('@/lib/currency/riksbanken', () => ({ fetchExchangeRate }))
vi.mock('@/lib/invoices/unlinked-verifikat', () => ({ unlinkedVerifikatRefusal }))

import { refreshDraftRate } from '../refresh-draft-rate'

/** A draft dated Thursday 31 December, saved on the 28th in the morning with Wednesday the 23rd's rate. */
const draft = (overrides: Parameters<typeof makeInvoice>[0] = {}) =>
  makeInvoice({
    id: 'inv-1',
    status: 'draft',
    document_type: 'invoice',
    credited_invoice_id: null,
    currency: 'EUR',
    invoice_date: '2026-12-31',
    delivery_date: null,
    subtotal: 1000,
    vat_amount: 250,
    total: 1250,
    exchange_rate: 11.2235,
    exchange_rate_date: '2026-12-23',
    subtotal_sek: 11223.5,
    vat_amount_sek: 2805.88,
    total_sek: 14029.38,
    ...overrides,
  })

const WITHOUT_RATE = { exchange_rate: null, exchange_rate_date: null, subtotal_sek: null, vat_amount_sek: null, total_sek: null }
const AT_MONDAYS_RATE = {
  exchange_rate: 11.2335,
  exchange_rate_date: '2026-12-28',
  subtotal_sek: 11233.5,
  vat_amount_sek: 2808.38,
  total_sek: 14041.88,
}

const askedFor = () => fetchExchangeRate.mock.calls.map(([currency, day]) => [currency, (day as Date).toISOString().slice(0, 10)])

beforeEach(() => {
  vi.clearAllMocks()
  // Monday 28 December, 17:00: the day's rate is out.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-28T16:00:00Z') })
  fetchExchangeRate.mockResolvedValue({ currency: 'EUR', rate: 11.2335, date: '2026-12-28' })
  unlinkedVerifikatRefusal.mockResolvedValue(null)
})
afterEach(() => {
  vi.useRealTimers()
})

describe('refreshDraftRate', () => {
  it.each([
    ['has none', WITHOUT_RATE],
    ['holds an older one', {}],
  ])('gives a draft that %s the latest rate, on the row and on the invoice the caller holds', async (_what, held) => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: [{ id: 'inv-1' }] })
    const invoice = draft(held)

    await refreshDraftRate(supabase as never, 'company-1', invoice)

    expect(askedFor()).toEqual([['EUR', '2026-12-28']])
    expect(findCall('invoices', 'update')).toEqual([AT_MONDAYS_RATE])
    expect(invoice).toMatchObject(AT_MONDAYS_RATE)
  })

  it('writes only to the unbooked draft the kronor were worked out from', async () => {
    const { supabase, enqueue, calls } = createQueuedMockSupabase()
    enqueue({ data: [{ id: 'inv-1' }] })

    await refreshDraftRate(supabase as never, 'company-1', draft())

    const conditions = calls.filter((call) => ['eq', 'is', 'match'].includes(call.method)).map((call) => call.args)
    expect(conditions).toEqual([
      ['id', 'inv-1'],
      ['company_id', 'company-1'],
      ['status', 'draft'],
      ['journal_entry_id', null],
      [{ currency: 'EUR', invoice_date: '2026-12-31', subtotal: 1000, vat_amount: 250, total: 1250 }],
      ['delivery_date', null],
    ])
  })

  it('asks for the delivery date when the invoice states one', async () => {
    fetchExchangeRate.mockResolvedValue({ currency: 'EUR', rate: 11.2465, date: '2026-12-21' })
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [{ id: 'inv-1' }] })
    const invoice = draft({ delivery_date: '2026-12-21' })

    await refreshDraftRate(supabase as never, 'company-1', invoice)

    expect(askedFor()).toEqual([['EUR', '2026-12-21']])
    // The 23rd's rate it held is from after the supply.
    expect(invoice).toMatchObject({ exchange_rate: 11.2465, exchange_rate_date: '2026-12-21' })
  })

  it("asks for nothing when the draft holds its day's own rate", async () => {
    const { supabase, calls } = createQueuedMockSupabase()

    await refreshDraftRate(supabase as never, 'company-1', draft({ invoice_date: '2026-12-23' }))

    expect(fetchExchangeRate).not.toHaveBeenCalled()
    expect(calls).toEqual([])
  })

  it.each([
    ['no rate can be read', null, {}],
    ['no rate can be read and the one it holds is from more than a week before its day', null, { exchange_rate_date: '2026-12-18' }],
    ['no rate can be read and the one it holds is from after its day', null, { invoice_date: '2026-12-22' }],
    ['its day is more than a week ahead and has no rate yet', null, { invoice_date: '2027-01-20' }],
    ['no rate can be read and it is not known which day its own is of', null, { exchange_rate_date: null }],
    ['no rate can be read and it holds none', null, WITHOUT_RATE],
    ['the lookup answers with an older rate', { currency: 'EUR', rate: 11.2555, date: '2026-12-22' }, {}],
    ['the rate is the one it holds', { currency: 'EUR', rate: 11.2235, date: '2026-12-23' }, {}],
  ])('leaves the draft as it is when %s', async (_what, found, held) => {
    fetchExchangeRate.mockResolvedValue(found)
    const { supabase, calls } = createQueuedMockSupabase()
    const invoice = draft(held)

    await refreshDraftRate(supabase as never, 'company-1', invoice)

    expect(calls).toEqual([])
    expect(invoice).toEqual(draft(held))
  })

  it.each([
    ['a day more than a week ahead', '2027-01-20'],
    ['an earlier day with Riksbanken out of reach', '2026-12-21'],
  ])('has no rate, as after a save in the editor, when it was moved to %s', async (_what, invoice_date) => {
    fetchExchangeRate.mockResolvedValue(null)
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: [{ id: 'inv-1' }] })
    const invoice = draft({ invoice_date })

    await refreshDraftRate(supabase as never, 'company-1', invoice, { dayMoved: true })

    expect(findCall('invoices', 'update')).toEqual([WITHOUT_RATE])
    expect(invoice).toMatchObject(WITHOUT_RATE)
  })

  it('keeps the rate a verifikat was posted at whose answer was lost', async () => {
    unlinkedVerifikatRefusal.mockResolvedValue({ code: 'VOUCHER_POSTED_NOT_LINKED', details: { journal_entry_id: 'je-1' } })
    const { supabase, calls } = createQueuedMockSupabase()
    const invoice = draft()

    await refreshDraftRate(supabase as never, 'company-1', invoice)

    expect(unlinkedVerifikatRefusal).toHaveBeenCalledWith(supabase, 'company-1', ['inv-1'], 'payment_with_sale')
    expect(calls).toEqual([])
    expect(invoice).toEqual(draft())
  })

  it('keeps its rate when the books cannot be read', async () => {
    unlinkedVerifikatRefusal.mockRejectedValue(new Error('timeout'))
    const { supabase, calls } = createQueuedMockSupabase()
    const invoice = draft()

    await refreshDraftRate(supabase as never, 'company-1', invoice)

    expect(calls).toEqual([])
    expect(invoice).toEqual(draft())
  })

  describe('of an invoice the customer may already have', () => {
    it('keeps the rate it holds', async () => {
      const { supabase, calls } = createQueuedMockSupabase()
      const invoice = draft()

      await refreshDraftRate(supabase as never, 'company-1', invoice, { alreadyDelivered: true })

      expect(fetchExchangeRate).not.toHaveBeenCalled()
      expect(calls).toEqual([])
      expect(invoice).toEqual(draft())
    })

    it('reads one when it holds none', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: [{ id: 'inv-1' }] })
      const invoice = draft(WITHOUT_RATE)

      await refreshDraftRate(supabase as never, 'company-1', invoice, { alreadyDelivered: true })

      expect(invoice).toMatchObject(AT_MONDAYS_RATE)
    })
  })

  it.each([
    ['an issued invoice', { status: 'sent' as const }],
    ['an issued invoice without a rate', { status: 'sent' as const, ...WITHOUT_RATE }],
    ['a credit note', { credited_invoice_id: 'inv-0', total: -1250 }],
    ['an invoice in kronor', { currency: 'SEK' as const }],
    ['a quote', { document_type: 'quote' as const }],
    ['a proforma', { document_type: 'proforma' as const }],
  ])('never touches %s', async (_what, overrides) => {
    const { supabase, calls } = createQueuedMockSupabase()
    const invoice = draft(overrides)

    await refreshDraftRate(supabase as never, 'company-1', invoice)

    expect(fetchExchangeRate).not.toHaveBeenCalled()
    expect(calls).toEqual([])
    expect(invoice).toEqual(draft(overrides))
  })

  it.each([
    ['the draft was saved again or issued since it was read', { data: [] }],
    ['the write fails', { error: { message: 'timeout' } }],
  ])('changes nothing the caller holds when %s', async (_what, answer) => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue(answer)
    const invoice = draft()

    await refreshDraftRate(supabase as never, 'company-1', invoice)

    expect(invoice).toEqual(draft())
  })

  it('writes nothing for a preview, and shows it the rate the issue takes', async () => {
    const { supabase, calls } = createQueuedMockSupabase()
    const invoice = draft(WITHOUT_RATE)

    await refreshDraftRate(supabase as never, 'company-1', invoice, { persist: false })

    expect(calls).toEqual([])
    expect(invoice).toMatchObject(AT_MONDAYS_RATE)
  })
})
