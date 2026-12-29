import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { makeItem, reading } from '@/lib/inkorg/__tests__/fixtures'
import { readInboxCardPayments } from '../inbox-card-payments'

// Invented: sellers, a card and amounts no real company has.
const receipt = (id: string, total: number, extra: { currency?: string; supplier?: string } = {}) => ({
  ...makeItem({
    id,
    extracted_data: reading({
      documentKind: 'receipt',
      supplier: { name: extra.supplier ?? 'Lindblom Verktyg AB' },
      totals: { total },
      invoice: { invoiceDate: '2026-11-10', currency: extra.currency ?? 'SEK' },
      payment: { method: 'card', cardLast4: '4821' },
    }),
  }),
  card: '4821',
})

/** An open bank row as the read selects it: nothing books, links or suggests it. */
const openRow = (id: string, amount: number, description: string) => ({
  id,
  date: '2026-11-12',
  amount,
  currency: 'SEK',
  amount_sek: null,
  exchange_rate: null,
  description,
  original_description: null,
  merchant_name: null,
  reference: null,
  counterparty_account: null,
  journal_entry_id: null,
  is_ignored: false,
  invoice_id: null,
  supplier_invoice_id: null,
  receipt_id: null,
  document_id: null,
  potential_invoice_id: null,
  potential_supplier_invoice_id: null,
  potential_journal_entry_id: null,
  potential_rot_rut_payout_request_id: null,
  potential_match_method: null,
  transaction_voucher_links: [],
})

const rate = async () => 11

describe('readInboxCardPayments', () => {
  it('reads nothing without a purchase to look for', async () => {
    const { supabase, calls } = createQueuedMockSupabase()
    const out = await readInboxCardPayments(supabase as unknown as SupabaseClient, 'company-1', [], { rateFor: rate })
    expect(out.size).toBe(0)
    expect(calls).toHaveLength(0)
  })

  it('looks for no bank row for a card registered on an account no bank row comes in for', async () => {
    const { supabase, calls } = createQueuedMockSupabase()
    const card = { id: 'acc-1', name: 'Företagskort', ledger_account: '1940', kind: 'card' as const, card_last4: ['4821'], own_cards_only: true }
    const out = await readInboxCardPayments(supabase as unknown as SupabaseClient, 'company-1', [receipt('r', 459)], { rateFor: rate, paymentAccounts: [card] })
    expect(out.get('r')).toEqual({ kind: 'none', card: '4821' })
    expect(calls).toHaveLength(0)
  })

  it('proposes the one open row with the amount, read for the company only', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([
      // Open rows with the total.
      { data: [openRow('tx-open', -459, 'LINDBLOM VERKTYG')] },
      // What claims them: payments and paired inbox items.
      { data: [] },
      { data: [] },
      { data: [] },
      // Booked rows with the total: none.
      { data: [] },
    ])
    const out = await readInboxCardPayments(supabase as unknown as SupabaseClient, 'company-1', [receipt('r', 459)], { rateFor: rate })
    expect(out.get('r')).toMatchObject({ kind: 'one', card: '4821', row: { transaction_id: 'tx-open', journal_entry_id: null, seller_agrees: true } })
    expect(findCall('transactions', 'eq')).toEqual(['company_id', 'company-1'])
    expect(findCall('transactions', 'is')).toEqual(['journal_entry_id', null])
    expect(findCall('transactions', 'in')).toEqual(['amount', [-459]])
  })

  it('drops an open row another inbox item is paired with', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: [openRow('tx-open', -459, 'KORTKOP')] },
      { data: [] },
      { data: [] },
      { data: [{ id: 'other-item', matched_transaction_id: 'tx-open' }] },
      { data: [] },
    ])
    const out = await readInboxCardPayments(supabase as unknown as SupabaseClient, 'company-1', [receipt('r', 459)], { rateFor: rate })
    expect(out.get('r')).toEqual({ kind: 'none', card: '4821' })
  })

  it('offers no row the list already gives another document', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([{ data: [openRow('tx-open', -459, 'KORTKOP')] }, { data: [] }, { data: [] }, { data: [] }, { data: [] }])
    const out = await readInboxCardPayments(supabase as unknown as SupabaseClient, 'company-1', [receipt('r', 459)], {
      rateFor: rate,
      taken: new Set(['tx-open']),
    })
    expect(out.get('r')).toEqual({ kind: 'none', card: '4821' })
  })

  it('lists open and booked rows within the converted tolerance for a purchase in another currency', async () => {
    const { supabase, enqueueMany, findCalls } = createQueuedMockSupabase()
    enqueueMany([
      // Open rows: the exact total in any currency, then the kronor range.
      { data: [] },
      { data: [openRow('tx-open', -1349.5, 'MOLNBOLAGET LTD')] },
      { data: [] },
      { data: [] },
      { data: [] },
      // Booked rows: the exact total, then the kronor range; their verifikat, documents and periods.
      { data: [] },
      { data: [{ id: 'tx-booked', date: '2026-11-11', amount: -1330, currency: 'SEK', description: 'MOLNBOLAGET LTD', journal_entry_id: 'je-b' }] },
      { data: [{ id: 'je-b', status: 'posted', voucher_series: 'A', voucher_number: 12 }] },
      { data: [] },
      { data: [{ id: 'je-b', fiscal_period: { is_closed: false, locked_at: null } }] },
    ])
    const out = await readInboxCardPayments(
      supabase as unknown as SupabaseClient,
      'company-1',
      [receipt('euro', 120, { currency: 'EUR', supplier: 'Molnbolaget Ltd' })],
      { rateFor: rate },
    )
    const answer = out.get('euro')
    expect(answer?.kind).toBe('several')
    expect(answer?.kind === 'several' && answer.rows.map((r) => [r.transaction_id, r.voucher])).toEqual([
      ['tx-booked', 'A12'],
      ['tx-open', null],
    ])
    // 120 EUR at 11.00: 1 320 kr, 9 % either side, money out, for open and booked rows alike.
    expect(findCalls('transactions', 'or')).toEqual([['and(amount.gte.-1438.8,amount.lte.-1201.2)'], ['and(amount.gte.-1438.8,amount.lte.-1201.2)']])
  })
})
