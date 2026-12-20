import { describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { PaymentProviderError } from '@/lib/payments/initiation/provider'
import { abroadQuoteLapsed, isAbroadOrder, loadAbroadPayees, quoteAbroadOrder, ABROAD_QUOTE_SIGN_WITHIN_MINUTES } from '../cross-border'
import { findOrderForDebit, orderDebitAmount } from '../debit-match'
import { claimedOrder, COMPANY, EXECUTION_DAY, fakeProvider, order } from './fixtures'

const DE_IBAN = 'DE89370400440532013000'
const abroad = (id: string, overrides = {}) =>
  order(id, {
    currency: 'EUR',
    amount: 130,
    payee_type: 'iban',
    payee_bankgiro: null,
    payee_iban: DE_IBAN,
    payee_bic: 'COBADEFFXXX',
    payee_name: 'Beispiel GmbH',
    reference_type: 'message',
    reference: 'RF18539007547034',
    ...overrides,
  })
const CARD = {
  id: 'sup-1',
  iban: DE_IBAN,
  bic: 'COBADEFFXXX',
  bank_name: 'Commerzbank',
  address_line1: 'Hauptstrasse 1',
  address_line2: null,
  postal_code: '10115',
  city: 'Berlin',
  country: 'DE',
}

describe('payments abroad: the order', () => {
  it('is abroad when its currency is not the paying account\'s', () => {
    expect(isAbroadOrder(abroad('o1'))).toBe(true)
    expect(isAbroadOrder(order('o1'))).toBe(false)
  })

  it('lapses its quote when none was asked or the hour is nearly gone', () => {
    const now = Date.parse('2026-12-01T10:00:00Z')
    expect(abroadQuoteLapsed(abroad('o1'), now)).toBe(true)
    expect(abroadQuoteLapsed(abroad('o1', { fx_quoted_at: '2026-12-01T09:30:00Z' }), now)).toBe(false)
    const tooOld = new Date(now - ABROAD_QUOTE_SIGN_WITHIN_MINUTES * 60_000).toISOString()
    expect(abroadQuoteLapsed(abroad('o1', { fx_quoted_at: tooOld }), now)).toBe(true)
    expect(abroadQuoteLapsed(order('o1'), now)).toBe(false)
  })

  it('debits the quote\'s total in kronor, and an order at home its own amount', () => {
    expect(orderDebitAmount(abroad('o1', { fx_total_amount: '1441.23' }))).toEqual({ amount: 1441.23, currency: 'SEK' })
    expect(orderDebitAmount(abroad('o1'))).toEqual({ amount: 130, currency: 'EUR' })
    expect(orderDebitAmount(order('o1'))).toEqual({ amount: 737.5, currency: 'SEK' })
  })

  it('matches the SEK debit of a payment abroad by its quote\'s total', () => {
    const sent = abroad('o1', { status: 'executed', provider_payment_id: 'pay-1', fx_total_amount: 1441.23 })
    const debit = { amount: -1441.23, currency: 'SEK', date: EXECUTION_DAY, end_to_end_id: null, cash_account_id: 'acct-1', counterparty_name: null }
    expect(findOrderForDebit(debit as never, [sent])).toMatchObject({ order: { id: 'o1' }, basis: 'amount_account_date' })
    expect(findOrderForDebit({ ...debit, amount: -130, currency: 'EUR' } as never, [sent])).toBeNull()
  })
})

describe('loadAbroadPayees', () => {
  it('reads the bank name and address from the card for the account a person approved', async () => {
    const db = createTableMockSupabase({ supplier_invoices: { data: [{ id: 'inv-o1', supplier_id: 'sup-1' }] }, suppliers: { data: [CARD] } })
    const loaded = await loadAbroadPayees(db.supabase as never, COMPANY, [abroad('o1')])
    expect(loaded.ok && loaded.payees.get('o1')).toEqual({
      iban: DE_IBAN,
      bic: 'COBADEFFXXX',
      bankName: 'Commerzbank',
      address: { street: 'Hauptstrasse 1', postalCode: '10115', city: 'Berlin', country: 'DE' },
    })
  })

  it('refuses a card that lacks a part, or holds another account than the approved one', async () => {
    const incomplete = createTableMockSupabase({ supplier_invoices: { data: [{ id: 'inv-o1', supplier_id: 'sup-1' }] }, suppliers: { data: [{ ...CARD, bank_name: null }] } })
    expect(await loadAbroadPayees(incomplete.supabase as never, COMPANY, [abroad('o1')])).toMatchObject({
      ok: false,
      outcome: { code: 'PAYMENT_ABROAD_PAYEE_INCOMPLETE', details: { missing: ['bank_name'] } },
    })
    const changed = createTableMockSupabase({ supplier_invoices: { data: [{ id: 'inv-o1', supplier_id: 'sup-1' }] }, suppliers: { data: [{ ...CARD, bic: 'DEUTDEFFXXX' }] } })
    expect(await loadAbroadPayees(changed.supabase as never, COMPANY, [abroad('o1')])).toMatchObject({ ok: false, outcome: { code: 'PAYMENT_ABROAD_PAYEE_CHANGED' } })
  })

  it('reads nothing for orders at home', async () => {
    const db = createTableMockSupabase({})
    expect(await loadAbroadPayees(db.supabase as never, COMPANY, [order('o1')])).toMatchObject({ ok: true })
    expect(db.supabase.from).not.toHaveBeenCalled()
  })
})

describe('quoteAbroadOrder', () => {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  const payee = { iban: DE_IBAN, bic: 'COBADEFFXXX', bankName: 'Commerzbank', address: { street: 'Hauptstrasse 1', postalCode: '10115', city: 'Berlin', country: 'DE' } }

  it('asks the quote for what the payee receives, from the account currency to the payee country, and keeps it on the order', async () => {
    const db = createTableMockSupabase({ payment_orders: { data: [{ id: 'o1' }] } })
    const provider = fakeProvider()
    const target = claimedOrder('o1', { currency: 'EUR', amount: 130, payee_type: 'iban', payee_iban: DE_IBAN, payee_bic: 'COBADEFFXXX' })
    const quoted = await quoteAbroadOrder(db.supabase as never, { companyId: COMPANY, batchId: 'batch-1', log: log as never }, provider, {} as never, target, payee)
    expect(quoted).toMatchObject({ ok: true, quote: { fxQuoteId: 'Q-1', totalAmount: 1441.23 } })
    expect(provider.createFxQuote).toHaveBeenCalledWith({}, { sourceCurrency: 'SEK', targetCurrency: 'EUR', countryCode: 'DE', amount: 130, requestedExecutionDate: EXECUTION_DAY })
    const [patch] = db.findCalls('payment_orders', 'update')[0] as [Record<string, unknown>]
    expect(patch).toMatchObject({ fx_quote_id: 'Q-1', fx_rate: 11.0748, fx_fee: 1.5, fx_total_amount: 1441.23 })
    expect(typeof patch.fx_quoted_at).toBe('string')
    expect(target.fx_total_amount).toBe(1441.23)
  })

  it('answers a currency or country the provider never pays as PAYMENT_ABROAD_CURRENCY_UNSUPPORTED, not as try again', async () => {
    for (const code of ['FX_PAIR_UNSUPPORTED', 'DESTINATION_COUNTRY_NOT_SUPPORTED']) {
      const refused = fakeProvider({ createFxQuote: vi.fn().mockRejectedValue(new PaymentProviderError('refused', code, false, 422)) })
      const db = createTableMockSupabase({ payment_orders: { data: [{ id: 'o1' }] } })
      expect(await quoteAbroadOrder(db.supabase as never, { companyId: COMPANY, batchId: 'batch-1', log: log as never }, refused, {} as never, claimedOrder('o1', { currency: 'GBP' }), payee)).toMatchObject({
        ok: false,
        code: 'PAYMENT_ABROAD_CURRENCY_UNSUPPORTED',
      })
      expect(db.findCalls('payment_orders', 'update')).toHaveLength(0)
    }
    // A provider that is down or busy stays "try again".
    const busy = fakeProvider({ createFxQuote: vi.fn().mockRejectedValue(new PaymentProviderError('busy', 'CONNECTOR_RATE_LIMITED', true, 429)) })
    const db = createTableMockSupabase({ payment_orders: { data: [{ id: 'o1' }] } })
    expect(await quoteAbroadOrder(db.supabase as never, { companyId: COMPANY, batchId: 'batch-1', log: log as never }, busy, {} as never, claimedOrder('o1', { currency: 'EUR' }), payee)).toMatchObject({
      ok: false,
      code: 'PAYMENT_ABROAD_QUOTE_FAILED',
    })
  })

  it('answers a refused quote, and a quote it could not keep, as PAYMENT_ABROAD_QUOTE_FAILED', async () => {
    const refused = fakeProvider({ createFxQuote: vi.fn().mockRejectedValue(new Error('down')) })
    const db = createTableMockSupabase({ payment_orders: { data: [{ id: 'o1' }] } })
    expect(await quoteAbroadOrder(db.supabase as never, { companyId: COMPANY, batchId: 'batch-1', log: log as never }, refused, {} as never, claimedOrder('o1', { currency: 'EUR' }), payee)).toMatchObject({
      ok: false,
      code: 'PAYMENT_ABROAD_QUOTE_FAILED',
    })
    const moved = createTableMockSupabase({ payment_orders: { data: [] } })
    expect(await quoteAbroadOrder(moved.supabase as never, { companyId: COMPANY, batchId: 'batch-1', log: log as never }, fakeProvider(), {} as never, claimedOrder('o1', { currency: 'EUR' }), payee)).toMatchObject({
      ok: false,
      code: 'PAYMENT_ABROAD_QUOTE_FAILED',
    })
  })
})
