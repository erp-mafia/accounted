import type { SupabaseClient } from '@supabase/supabase-js'
import { describe, expect, it } from 'vitest'
import { createRowsMockSupabase } from '@/tests/helpers'
import { rateSourcesOf, type DatedInvoice } from '../rate-days'

const COMPANY = 'company-1'
type Row = Record<string, unknown>
type Stored = DatedInvoice & { company_id?: string }

const verifikat = (id: string, entry_date: string, over: { status?: string; reverses_id?: string; correction_of_id?: string } = {}) =>
  ({ id, entry_date, status: 'posted', reverses_id: null, correction_of_id: null, ...over })
const invoice = (id: string, invoice_date: string, over: Partial<DatedInvoice> = {}): DatedInvoice =>
  ({ id, invoice_date, credited_invoice_id: null, ...over })

async function sourcesOf(
  entries: ReturnType<typeof verifikat>[],
  books: { sales?: Record<string, DatedInvoice[]>; purchases?: Record<string, DatedInvoice[]>; invoices?: Stored[]; supplier_invoices?: Stored[]; journal_entries?: Row[]; journal_entry_lines?: Row[] } = {},
) {
  const own = (rows: ReadonlyArray<object> = []) => rows.map((row): Row => ({ company_id: COMPANY, ...row }))
  const { supabase } = createRowsMockSupabase({
    invoices: own(books.invoices), supplier_invoices: own(books.supplier_invoices), journal_entries: own([...entries, ...(books.journal_entries ?? [])]),
    journal_entry_lines: books.journal_entry_lines ?? [],
  })
  const { rates, days } = await rateSourcesOf(supabase as unknown as SupabaseClient, COMPANY, 'EUR', entries,
    new Map(Object.entries(books.sales ?? {})), new Map(Object.entries(books.purchases ?? {})))
  return { rates: Object.fromEntries(rates), days: Object.fromEntries(days) }
}
const daysOf = async (...books: Parameters<typeof sourcesOf>) => (await sourcesOf(...books)).days

describe('the day an amount without a rate of its own is translated on', () => {
  it('is its document’s, not the day it was booked', async () => {
    expect(await daysOf([verifikat('sale', '2026-07-02'), verifikat('bought', '2026-07-03')], {
      sales: { sale: [invoice('i', '2026-06-30')] },
      purchases: { bought: [invoice('s', '2026-06-29')] },
    })).toEqual({ sale: '2026-06-30', bought: '2026-06-29' })
  })

  it('is that of the invoice a credit note credits', async () => {
    expect(await daysOf([verifikat('credit', '2026-08-10'), verifikat('supplier-credit', '2026-08-11')], {
      sales: { credit: [invoice('k', '2026-08-10', { credited_invoice_id: 'i' })] },
      purchases: { 'supplier-credit': [invoice('t', '2026-08-11', { credited_invoice_id: 's', registration_purchase: 'eu_acquisition' })] },
      invoices: [invoice('i', '2026-05-02')],
      // Delivered in January: its VAT fell due on 15 February.
      supplier_invoices: [invoice('s', '2026-04-20', { delivery_date: '2026-01-10', registration_purchase: 'eu_acquisition' })],
    })).toEqual({ credit: '2026-05-02', 'supplier-credit': '2026-02-15' })
  })

  it('is the credit note’s own when what it credits cannot be read, or is another company’s', async () => {
    const credit = { sales: { credit: [invoice('k', '2026-08-10', { credited_invoice_id: 'i' })] } }
    expect(await daysOf([verifikat('credit', '2026-08-12')], credit)).toEqual({ credit: '2026-08-10' })
    expect(await daysOf([verifikat('credit', '2026-08-12')], { ...credit, invoices: [{ ...invoice('i', '2026-05-02'), company_id: 'company-2' }] })).toEqual({ credit: '2026-08-10' })
  })

  it('is the verifikat’s own when its invoices are of different days, and one when they share it', async () => {
    const two = (date: string) => ({ sales: { both: [invoice('i', '2026-06-30'), invoice('j', date)] } })
    expect(await daysOf([verifikat('both', '2026-07-02')], two('2026-06-29'))).toEqual({})
    expect(await daysOf([verifikat('both', '2026-07-02')], two('2026-06-30'))).toEqual({ both: '2026-06-30' })
  })

  it('is that of the first verifikat a storno or a rättelse goes back to', async () => {
    expect(await daysOf([
      verifikat('storno', '2026-08-10', { reverses_id: 'typed' }),
      verifikat('corrected-twice', '2026-08-12', { correction_of_id: 'corrected' }),
      verifikat('its-storno', '2026-08-13', { reverses_id: 'corrected-twice' }),
      verifikat('typed-again', '2026-08-14'),
      verifikat('lost', '2026-08-15', { reverses_id: 'gone' }),
    ], {
      journal_entries: [
        verifikat('typed', '2026-05-02'),
        verifikat('corrected', '2026-06-20', { correction_of_id: 'typed' }),
      ],
    })).toEqual({ storno: '2026-05-02', 'corrected-twice': '2026-05-02', 'its-storno': '2026-05-02' })
  })

  it('is the invoice’s for the storno of an invoice, whatever day the invoice was booked on', async () => {
    expect(await daysOf([verifikat('storno', '2026-08-10', { reverses_id: 'sale' })], {
      sales: { storno: [invoice('i', '2026-06-30')] }, journal_entries: [verifikat('sale', '2026-07-02')],
    })).toEqual({ storno: '2026-06-30' })
  })

  it('is its own for one that was moved to its right day, and for what goes back to it', async () => {
    const wrongDay = verifikat('typed', '2026-07-10', { status: 'reversed' })
    const moved = verifikat('moved', '2026-10-05', { correction_of_id: 'typed' })
    expect(await daysOf([moved], { journal_entries: [wrongDay] })).toEqual({})
    // Corrected again on that day, and then reversed past a lock.
    expect(await daysOf([
      verifikat('again', '2026-10-05', { correction_of_id: 'moved' }),
      verifikat('storno', '2027-01-04', { reverses_id: 'moved' }),
    ], { journal_entries: [wrongDay, { ...moved, status: 'reversed' }] })).toEqual({ again: '2026-10-05', storno: '2026-10-05' })
  })

  it('is the first verifikat’s for one corrected past a lock, which only stands on another day because it had to', async () => {
    expect(await daysOf([verifikat('corrected', '2026-08-10', { correction_of_id: 'typed' })], {
      journal_entries: [verifikat('typed', '2026-05-02')],
    })).toEqual({ corrected: '2026-05-02' })
  })

  it('ends on links that go round in a ring', async () => {
    expect(Object.keys(await daysOf([verifikat('a', '2026-08-10', { correction_of_id: 'b' })], {
      journal_entries: [verifikat('b', '2026-08-09', { correction_of_id: 'a' })],
    }))).toEqual(['a'])
  })

  it('reads nothing when every verifikat states its rate', async () => {
    expect(await daysOf([])).toEqual({})
  })
})

describe('the rate stated on what a storno or a rättelse goes back to', () => {
  const line = (journal_entry_id: string, exchange_rate: number | null, over: Row = {}) => ({
    id: `line-${journal_entry_id}`, journal_entry_id, currency: 'EUR', amount_in_currency: 1_000, exchange_rate, debit_amount: 11_300, credit_amount: 0, ...over,
  })
  const typed = verifikat('typed', '2026-05-02', { status: 'reversed' })
  const corrected = verifikat('corrected', '2026-05-02', { correction_of_id: 'typed' })

  it('is used before a published one: the correction dialog sends none', async () => {
    expect(await sourcesOf([corrected], { journal_entries: [typed], journal_entry_lines: [line('typed', 11.3)] })).toEqual({ rates: { corrected: 11.3 }, days: {} })
    // What the amounts say, where the line states none.
    expect(await sourcesOf([corrected], { journal_entries: [typed], journal_entry_lines: [line('typed', null)] })).toEqual({ rates: { corrected: 11.3 }, days: {} })
  })

  it('is the nearest one', async () => {
    expect(await sourcesOf([verifikat('again', '2026-05-02', { correction_of_id: 'corrected' })], {
      journal_entries: [typed, { ...corrected, status: 'reversed' }], journal_entry_lines: [line('typed', 11.3), line('corrected', 11.5)],
    })).toMatchObject({ rates: { again: 11.5 } })
  })

  it('is none in another currency, and none of a verifikat that stood on the wrong day', async () => {
    expect(await sourcesOf([corrected], { journal_entries: [typed], journal_entry_lines: [line('typed', 10.1, { currency: 'USD' })] }))
      .toEqual({ rates: {}, days: { corrected: '2026-05-02' } })
    expect(await sourcesOf([{ ...corrected, entry_date: '2026-07-02' }], { journal_entries: [typed], journal_entry_lines: [line('typed', 11.3)] }))
      .toEqual({ rates: {}, days: {} })
  })
})
