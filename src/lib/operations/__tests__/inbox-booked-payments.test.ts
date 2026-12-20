import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { makeItem, reading } from '@/lib/inkorg/__tests__/fixtures'
import { readInboxBookedPayments } from '../inbox-booked-payments'

const receipt = (id: string, total: number) =>
  makeItem({ id, extracted_data: reading({ documentKind: 'receipt', totals: { total }, invoice: { invoiceDate: '2026-11-10' } }) })

describe('readInboxBookedPayments', () => {
  it('reads nothing when no item can have a booked payment', async () => {
    const { supabase, calls } = createQueuedMockSupabase()
    const out = await readInboxBookedPayments(supabase as unknown as SupabaseClient, 'company-1', [{ ...receipt('m', 120), matched_transaction_id: 'tx' }])
    expect(out.size).toBe(0)
    expect(calls).toHaveLength(0)
  })

  it("pairs a receipt with its booked row: posted, no document on the verifikat, an open period, the company's own", async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([
      // The booked bank rows with the totals.
      {
        data: [
          { id: 'tx-ok', date: '2026-11-12', amount: -459, currency: 'SEK', journal_entry_id: 'je-ok' },
          { id: 'tx-draft', date: '2026-11-12', amount: -120, currency: 'SEK', journal_entry_id: 'je-draft' },
          { id: 'tx-doc', date: '2026-11-12', amount: -77, currency: 'SEK', journal_entry_id: 'je-doc' },
          { id: 'tx-locked', date: '2026-11-12', amount: -88, currency: 'SEK', journal_entry_id: 'je-locked' },
        ],
      },
      // Their verifikat.
      {
        data: [
          { id: 'je-ok', status: 'posted', voucher_series: 'A', voucher_number: 88 },
          { id: 'je-draft', status: 'draft', voucher_series: null, voucher_number: null },
          { id: 'je-doc', status: 'posted', voucher_series: 'A', voucher_number: 89 },
          { id: 'je-locked', status: 'posted', voucher_series: 'A', voucher_number: 90 },
        ],
      },
      // The documents already on them.
      { data: [{ journal_entry_id: 'je-doc' }] },
      // Their periods.
      {
        data: [
          { id: 'je-ok', fiscal_period: { is_closed: false, locked_at: null } },
          { id: 'je-locked', fiscal_period: { is_closed: false, locked_at: '2026-12-01T00:00:00Z' } },
        ],
      },
    ])
    const out = await readInboxBookedPayments(supabase as unknown as SupabaseClient, 'company-1', [
      receipt('ok', 459),
      receipt('draft', 120),
      receipt('doc', 77),
      receipt('locked', 88),
    ])
    expect([...out.keys()]).toEqual(['ok'])
    expect(out.get('ok')).toEqual({ transaction_id: 'tx-ok', journal_entry_id: 'je-ok', voucher: 'A88', date: '2026-11-12', amount: -459, currency: 'SEK' })
    // Only the company's own booked rows, with a verifikat of their own and nothing pinned.
    expect(findCall('transactions', 'eq')).toEqual(['company_id', 'company-1'])
    expect(findCall('transactions', 'not')).toEqual(['journal_entry_id', 'is', null])
    expect(findCall('transactions', 'is')).toEqual(['document_id', null])
  })

  it('reads a receipt in another currency through kronor: the rows within the converted tolerance, paired when the row names the seller', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([
      // The rows with the exact total in any currency: none.
      { data: [] },
      // The rows within the tolerance of its kronor value.
      { data: [{ id: 'tx-fx', date: '2026-11-12', amount: -1349.5, currency: 'SEK', description: 'MOLNBOLAGET LTD DUBLIN', journal_entry_id: 'je-fx' }] },
      { data: [{ id: 'je-fx', status: 'posted', voucher_series: 'A', voucher_number: 5 }] },
      { data: [] },
      { data: [{ id: 'je-fx', fiscal_period: { is_closed: false, locked_at: null } }] },
    ])
    // Invented: 120 EUR from a seller no real company has, at a rate of 11.00.
    const euro = makeItem({
      id: 'euro',
      extracted_data: reading({ documentKind: 'receipt', supplier: { name: 'Molnbolaget Ltd' }, totals: { total: 120 }, invoice: { invoiceDate: '2026-11-10', currency: 'EUR' } }),
    })
    const rates: Array<[string, string]> = []
    const out = await readInboxBookedPayments(supabase as unknown as SupabaseClient, 'company-1', [euro], {
      rateFor: async (currency, date) => {
        rates.push([currency, date])
        return 11
      },
    })
    expect(rates).toEqual([['EUR', '2026-11-10']])
    expect(out.get('euro')).toEqual({ transaction_id: 'tx-fx', journal_entry_id: 'je-fx', voucher: 'A5', date: '2026-11-12', amount: -1349.5, currency: 'SEK' })
    // 1 320 kr, 9 % either side, money out.
    expect(findCall('transactions', 'or')).toEqual(['and(amount.gte.-1438.8,amount.lte.-1201.2)'])
  })

  it('compares a foreign receipt in its own currency only when no rate can be had', async () => {
    const { supabase, enqueueMany, calls } = createQueuedMockSupabase()
    enqueueMany([{ data: [] }])
    const euro = makeItem({ id: 'euro', extracted_data: reading({ documentKind: 'receipt', totals: { total: 120 }, invoice: { invoiceDate: '2026-11-10', currency: 'EUR' } }) })
    const out = await readInboxBookedPayments(supabase as unknown as SupabaseClient, 'company-1', [euro], { rateFor: async () => null })
    expect(out.size).toBe(0)
    expect(calls.filter((c) => c.table === 'transactions' && c.method === 'or')).toHaveLength(0)
  })
})
