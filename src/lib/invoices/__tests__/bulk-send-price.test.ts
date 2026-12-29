/**
 * What a bulk send of drafts issues in SEK for a key's unattended ceiling
 * (lib/invoices/bulk-send-price.ts): fail closed when a draft's amount in
 * kronor is unknown, and at dispatch never below the staged price.
 */
import { describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

const fetchExchangeRate = vi.hoisted(() => vi.fn())
vi.mock('@/lib/currency/riksbanken', () => ({ fetchExchangeRate }))

import { bulkSendAmountSek, bulkSendPriceAtDispatch, draftAmountSek } from '../bulk-send-price'

const sek = (total: number) => ({ total, total_sek: total, currency: 'SEK', exchange_rate: null })

describe('draftAmountSek', () => {
  it('a SEK draft is its total, whatever total_sek says', () => {
    expect(draftAmountSek(sek(12500))).toBe(12500)
    expect(draftAmountSek({ total: 12500, total_sek: null, currency: 'SEK', exchange_rate: null })).toBe(12500)
    expect(draftAmountSek({ total: 12500, total_sek: null, currency: null, exchange_rate: null })).toBe(12500)
  })

  it('a foreign draft is its stored SEK total, else its total at its stored rate', () => {
    expect(draftAmountSek({ total: 1000, total_sek: 11450, currency: 'EUR', exchange_rate: 11.45 })).toBe(11450)
    expect(draftAmountSek({ total: '1000', total_sek: null, currency: 'EUR', exchange_rate: '11.45' })).toBe(11450)
  })

  it('a foreign draft with no rate is unknown, never its foreign total and never the column default 0', () => {
    expect(draftAmountSek({ total: 1000, total_sek: null, currency: 'EUR', exchange_rate: null })).toBeNull()
    expect(draftAmountSek({ total: 1000, total_sek: 0, currency: 'EUR', exchange_rate: null })).toBeNull()
  })
})

describe('bulkSendAmountSek', () => {
  it('sums the drafts in SEK, to the öre', () => {
    expect(bulkSendAmountSek([sek(0.1), sek(0.2), { total: 100, total_sek: 1145.5, currency: 'EUR' }])).toBe(1145.8)
  })

  it('is unknown when any draft is', () => {
    expect(bulkSendAmountSek([sek(100), { total: 100, total_sek: null, currency: 'EUR', exchange_rate: null }])).toBeNull()
  })
})

describe('bulkSendPriceAtDispatch', () => {
  const params = { invoice_ids: ['inv-a', 'inv-b'] }

  it('prices the drafts as they are now when they were raised since staging', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: [{ id: 'inv-a', ...sek(500) }, { id: 'inv-b', ...sek(9500) }] })

    const price = await bulkSendPriceAtDispatch(supabase as never, 'company-1', params, { total_sek: 1000 })

    expect(price.totalSek).toBe(10000)
    expect([...price.perDraft]).toEqual([
      ['inv-a', 500],
      ['inv-b', 9500],
    ])
    expect(findCall('invoices', 'eq')).toEqual(['company_id', 'company-1'])
    expect(findCall('invoices', 'in')).toEqual(['id', ['inv-a', 'inv-b']])
  })

  it('never prices below the staged total', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [{ id: 'inv-a', ...sek(100) }, { id: 'inv-b', ...sek(100) }] })

    const price = await bulkSendPriceAtDispatch(supabase as never, 'company-1', params, { total_sek: 5000 })

    expect(price.totalSek).toBe(5000)
  })

  it('prices a foreign draft at the rate its send takes, and writes nothing', async () => {
    fetchExchangeRate.mockResolvedValue({ currency: 'EUR', rate: 11.2465, date: '2026-12-21' })
    const euro = { status: 'draft', document_type: 'invoice', currency: 'EUR', invoice_date: '2026-12-21', delivery_date: null, subtotal: 1000, vat_amount: 0, total: 1000 }
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({
      data: [
        { id: 'inv-a', ...euro, exchange_rate: 11.1, exchange_rate_date: '2026-12-18', total_sek: 11100 },
        { id: 'inv-b', ...euro, exchange_rate: null, exchange_rate_date: null, total_sek: null },
      ],
    })

    const price = await bulkSendPriceAtDispatch(supabase as never, 'company-1', params, { total_sek: 11100 })

    expect(price.totalSek).toBe(22493)
    expect([...price.perDraft]).toEqual([
      ['inv-a', 11246.5],
      ['inv-b', 11246.5],
    ])
    expect(findCalls('invoices', 'update')).toEqual([])
  })

  it('is unknown when the staged total was, when a draft is now, or when the read fails', async () => {
    const stagedUnknown = createQueuedMockSupabase()
    stagedUnknown.enqueue({ data: [{ id: 'inv-a', ...sek(100) }] })
    expect((await bulkSendPriceAtDispatch(stagedUnknown.supabase as never, 'company-1', params, { total_sek: null })).totalSek).toBeNull()

    const draftUnknown = createQueuedMockSupabase()
    draftUnknown.enqueue({
      data: [{ id: 'inv-a', ...sek(100) }, { id: 'inv-b', total: 100, total_sek: 0, currency: 'USD', exchange_rate: null }],
    })
    const now = await bulkSendPriceAtDispatch(draftUnknown.supabase as never, 'company-1', params, { total_sek: 200 })
    expect(now.totalSek).toBeNull()
    expect([...now.perDraft]).toEqual([['inv-a', 100]])

    const readFails = createQueuedMockSupabase()
    readFails.enqueue({ error: { message: 'timeout' } })
    expect((await bulkSendPriceAtDispatch(readFails.supabase as never, 'company-1', params, { total_sek: 200 })).totalSek).toBeNull()
  })
})
