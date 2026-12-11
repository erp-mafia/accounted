import { describe, expect, it, vi } from 'vitest'
import { createMockSupabase } from '@/tests/helpers'
import { ENTRY_PREVIEW_NOTE, toEntryPreview, toEntryPreviewWithSeries, type EntryPreviewInput } from '../entry-preview'

/** A 200 EUR purchase at 11.50: the builder stamps the currency on the skuld only. */
const FOREIGN: EntryPreviewInput = {
  fiscal_period_id: 'fp-1',
  entry_date: '2026-04-10',
  description: 'Leverantörsfaktura EU-31',
  source_type: 'supplier_invoice_registered',
  lines: [
    { account_number: '6540', debit_amount: 2300, credit_amount: 0, line_description: 'Hosting', dimensions: { '1': 'KS10' } },
    { account_number: '2440', debit_amount: 0, credit_amount: 2300, currency: 'EUR', amount_in_currency: 200, exchange_rate: 11.5 },
  ],
}

describe('toEntryPreview', () => {
  it('answers the lines without any currency unless asked: every dry run that does not ask is as it was', () => {
    expect(toEntryPreview(FOREIGN)).toEqual({
      fiscal_period_id: 'fp-1',
      entry_date: '2026-04-10',
      description: 'Leverantörsfaktura EU-31',
      lines: [
        { account_number: '6540', debit_amount: 2300, credit_amount: 0, line_description: 'Hosting', dimensions: { '1': 'KS10' } },
        { account_number: '2440', debit_amount: 0, credit_amount: 2300, line_description: null },
      ],
      total_debit: 2300,
      total_credit: 2300,
      balanced: true,
      note: ENTRY_PREVIEW_NOTE,
    })
  })

  it('with originalAmounts, names the currency and the amount in it on the line that stores one, and on no other', () => {
    expect(toEntryPreview(FOREIGN, { originalAmounts: true }).lines).toEqual([
      { account_number: '6540', debit_amount: 2300, credit_amount: 0, line_description: 'Hosting', dimensions: { '1': 'KS10' } },
      { account_number: '2440', debit_amount: 0, credit_amount: 2300, line_description: null, currency: 'EUR', amount_in_currency: 200 },
    ])
  })

  it('with originalAmounts, a verifikat in kronor previews exactly as without it', () => {
    const domestic: EntryPreviewInput = {
      entry_date: '2026-03-01',
      description: 'Leverantörsfaktura 881',
      source_type: 'supplier_invoice_registered',
      lines: [
        { account_number: '6540', debit_amount: 10000, credit_amount: 0, line_description: 'Kontor' },
        // Labelled SEK or not at all: either way the line stores kronor and nothing beside it.
        { account_number: '2641', debit_amount: 2500, credit_amount: 0, currency: 'SEK' },
        { account_number: '2440', debit_amount: 0, credit_amount: 12500, currency: 'SEK', amount_in_currency: 0 },
      ],
    }
    expect(toEntryPreview(domestic, { originalAmounts: true })).toEqual(toEntryPreview(domestic))
  })

  it('with originalAmounts, says the amount as journal_entry_lines stores it', () => {
    const lines = toEntryPreview(
      {
        entry_date: '2026-04-10',
        description: 'x',
        source_type: 'manual',
        lines: [
          // roundOre's half-öre: 100.005 stores as 100.01.
          { account_number: '2440', debit_amount: 0, credit_amount: 1150.06, currency: 'EUR', amount_in_currency: 100.005 },
          // A foreign line that moves no currency keeps its 0 (line-side.ts amountInCurrencyToStore).
          { account_number: '1940', debit_amount: 1150.06, credit_amount: 0, currency: 'USD', amount_in_currency: 0 },
          // A foreign line the builder gave no amount: the currency, and no amount.
          { account_number: '1941', debit_amount: 0, credit_amount: 0, currency: 'NOK' },
        ],
      },
      { originalAmounts: true },
    ).lines
    expect(lines.map((line) => [line.account_number, line.currency, line.amount_in_currency])).toEqual([
      ['2440', 'EUR', 100.01],
      ['1940', 'USD', 0],
      ['1941', 'NOK', null],
    ])
  })

  it('with originalAmounts, says a foreign bank row\'s own figure on the line that books it, as the engine stamps it', () => {
    // A 100 EUR payment from an EUR account, booked at 1 150 kr: the builder
    // names no currency on the bank line; the engine stamps the row's figure
    // from bank_booking_context (withBankLegCurrency) before it stores.
    const payment: EntryPreviewInput = {
      entry_date: '2026-04-20',
      description: 'Betalning',
      source_type: 'supplier_invoice_paid',
      lines: [
        { account_number: '2440', debit_amount: 1150, credit_amount: 0 },
        { account_number: '1932', debit_amount: 0, credit_amount: 1150 },
      ],
      bank_booking_context: [
        { transaction_id: 'tx-1', cash_account_id: null, settlement_account: '1932', date: '2026-04-20', amount: -100, currency: 'EUR' },
      ],
    }
    expect(toEntryPreview(payment, { originalAmounts: true }).lines).toEqual([
      { account_number: '2440', debit_amount: 1150, credit_amount: 0, line_description: null },
      { account_number: '1932', debit_amount: 0, credit_amount: 1150, line_description: null, currency: 'EUR', amount_in_currency: 100 },
    ])
    // Not asked: as every such dry run answers today.
    expect(toEntryPreview(payment).lines).toEqual([
      { account_number: '2440', debit_amount: 1150, credit_amount: 0, line_description: null },
      { account_number: '1932', debit_amount: 0, credit_amount: 1150, line_description: null },
    ])
  })
})

describe('toEntryPreviewWithSeries', () => {
  const SALE: EntryPreviewInput = {
    entry_date: '2026-10-14',
    description: 'Order #1042',
    source_type: 'webshop_order',
    lines: [
      { account_number: '1686', debit_amount: 125, credit_amount: 0 },
      { account_number: '3001', debit_amount: 0, credit_amount: 125 },
    ],
  }
  const preview = async (input: EntryPreviewInput, settings: { data?: unknown; error?: unknown }) => {
    const { supabase, mockResult } = createMockSupabase()
    mockResult(settings)
    const from = vi.spyOn(supabase, 'from')
    const result = await toEntryPreviewWithSeries(supabase as never, 'company-1', input)
    return { result, reads: from.mock.calls.map(([table]) => table) }
  }

  it('states the series the caller drafts the verifikat in, without reading the settings', async () => {
    const input = { ...SALE, voucher_series: 'O' }
    const { result, reads } = await preview(input, { data: { default_voucher_series_per_source_type: { webshop_order: 'L' } } })
    expect(result).toEqual({ ...toEntryPreview(input), voucher_series: 'O' })
    expect(reads).toEqual([])
  })

  it('states the company\'s series for the source type when the caller names none', async () => {
    const { result, reads } = await preview(SALE, { data: { default_voucher_series_per_source_type: { webshop_order: 'L' } } })
    expect(result).toEqual({ ...toEntryPreview(SALE), voucher_series: 'L' })
    expect(reads).toEqual(['company_settings'])
  })

  it('states A for a company without a series for the source type', async () => {
    expect((await preview(SALE, { data: { default_voucher_series_per_source_type: {} } })).result.voucher_series).toBe('A')
    expect((await preview(SALE, { data: null })).result.voucher_series).toBe('A')
  })

  it('states no series when the setting could not be read', async () => {
    const { result } = await preview(SALE, { data: null, error: { message: 'timeout' } })
    expect(result).toEqual(toEntryPreview(SALE))
  })
})
