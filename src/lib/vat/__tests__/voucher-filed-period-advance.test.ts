/**
 * The booking-time warning for a verifikat on 242x, through the real reading of
 * the declaration with only the database faked: an advance from a customer
 * changes what other verifikat put in ruta 05, so the filed periods it reaches
 * are more than its own date's.
 */
import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import { filedVatPeriodsOfDates } from '../filed-period-for-date'
import { filedPeriodVouchersWarning, filedPeriodVoucherWarning } from '../voucher-filed-period-warning'

type Line = [account: string, debit: number, credit: number]
const toLines = (rows: Line[]) => rows.map(([account_number, debit_amount, credit_amount]) => ({ account_number, debit_amount, credit_amount }))
const posted = (id: string, entry_date: string, lines: Line[]) => ({
  id, entry_date, voucher_series: 'A', voucher_number: 1, description: id, status: 'posted', source_type: 'manual', source_id: null,
  reverses_id: null, correction_of_id: null, lines: toLines(lines),
})
type Posted = ReturnType<typeof posted>

/** Q3 2026 is filed, Q2 is not. */
function company(books: Posted[] | 'unreadable'): SupabaseClient {
  const { supabase } = createTableMockSupabase({
    company_settings: { data: { entity_type: 'aktiebolag', fiscal_year_start_month: 1, vat_registered: true, moms_period: 'quarterly' } },
    fiscal_periods: { data: [{ period_start: '2026-01-01', period_end: '2026-12-31' }] },
    deadlines: { data: [{
      id: 'd-q3', tax_deadline_type: 'moms_quarterly', tax_period: '2026-Q3', is_completed: true,
      completed_at: '2026-11-11T12:00:00.000Z', status: 'submitted', notes: null, due_date: '2026-11-12',
    }] },
    chart_of_accounts: { data: [] },
    'rpc:skattekonto_shape_accounts': { data: ['1630'] },
    'rpc:get_entries_with_account_lines': books === 'unreadable' ? { data: null, error: { message: 'canceling statement due to statement timeout' } } : { data: books },
    'rpc:vat_declaration_special_entries': { data: [] },
    'rpc:vat_invoice_deferral_shares': { data: [] },
  })
  return supabase as unknown as SupabaseClient
}

const PAYMENT: Line[] = [['1930', 10000, 0], ['2420', 0, 8000], ['2611', 0, 2000]]
const DELIVERY: Line[] = [['2420', 8000, 0], ['3001', 0, 8000]]
const inJune = '2026-06-20'
const inAugust = '2026-08-10'
const inSeptember = '2026-09-10'

const periods = (warning: Awaited<ReturnType<typeof filedPeriodVoucherWarning>>) =>
  (warning?.details.filed_periods as Array<{ tax_period: string; rutor_change: object }> | undefined)?.map((p) => [p.tax_period, p.rutor_change]) ?? null

describe('one verifikat', () => {
  const warned = async (books: Parameters<typeof company>[0], input: Parameters<typeof filedPeriodVoucherWarning>[2]) =>
    periods(await filedPeriodVoucherWarning(company(books), 'c-1', input))

  it('names a later filed period whose delivery is no sale once the advance is booked in an open one', async () => {
    const delivered = posted('delivered', inAugust, DELIVERY)
    expect(await warned([delivered], { entry_date: inJune, lines: toLines(PAYMENT) })).toEqual([['2026-Q3', { ruta05: -8000 }]])
    expect(await warned([], { entry_date: inJune, lines: toLines(PAYMENT) })).toBeNull()
  })

  it('counts a delivery in the same filed period', async () => {
    expect(await warned([posted('delivered', inSeptember, DELIVERY)], { entry_date: inAugust, lines: toLines(PAYMENT) }))
      .toEqual([['2026-Q3', { ruta10: 2000, ruta49: 2000 }]])
  })

  describe('a rättelse that takes the moms off the advance', () => {
    const without = toLines([['1930', 10000, 0], ['2420', 0, 10000]])

    it('changes ruta 10 alone when the delivery is in the same filed period: its price is there either way', async () => {
      const books = [posted('paid', inAugust, PAYMENT), posted('delivered', inSeptember, DELIVERY)]
      expect(await warned(books, { entry_date: inAugust, lines: without, replaces: { id: 'paid', entry_date: inAugust, lines: toLines(PAYMENT) } }))
        .toEqual([['2026-Q3', { ruta10: -2000, ruta49: -2000 }]])
    })

    it('names the filed period of the delivery when the advance is in an open one', async () => {
      const books = [posted('paid', inJune, PAYMENT), posted('delivered', inAugust, DELIVERY)]
      expect(await warned(books, { entry_date: inJune, lines: without, replaces: { entry_date: inJune, lines: toLines(PAYMENT) } }))
        .toEqual([['2026-Q3', { ruta05: 8000 }]])
    })
  })

  it('says what its lines change also when the advances cannot be read, and fails when they change nothing', async () => {
    expect(await warned('unreadable', { entry_date: inAugust, lines: toLines(PAYMENT) })).toEqual([['2026-Q3', { ruta10: 2000, ruta49: 2000 }]])
    await expect(warned('unreadable', { entry_date: inJune, lines: toLines(PAYMENT) })).rejects.toThrow()
  })

  it('asks nothing of an ingående balans', async () => {
    const delivered = posted('delivered', inAugust, DELIVERY)
    expect(await warned([delivered], { entry_date: inJune, lines: toLines(PAYMENT), opening_balance: true })).toBeNull()
  })
})

describe('the many verifikat of one approval', () => {
  const warned = async (books: Parameters<typeof company>[0], postings: Array<[string, Line[]]>) => {
    const supabase = company(books)
    const filed = await filedVatPeriodsOfDates(supabase, 'c-1', postings.map(([date]) => date))
    return periods(await filedPeriodVouchersWarning(supabase, 'c-1', postings.map(([entry_date, lines]) => ({ entry_date, lines: toLines(lines) })), filed))
  }

  it('reads a delivery with the advance of an open period that comes with it', async () => {
    expect(await warned([], [[inJune, PAYMENT], [inAugust, DELIVERY]])).toBeNull()
    expect(await warned([], [[inAugust, DELIVERY]])).toEqual([['2026-Q3', { ruta05: 8000 }]])
  })

  it('counts the delivery that is posted already', async () => {
    const delivered = posted('delivered', inSeptember, DELIVERY)
    expect(await warned([delivered], [[inAugust, PAYMENT]])).toEqual([['2026-Q3', { ruta10: 2000, ruta49: 2000 }]])
    expect(await warned([delivered], [[inJune, PAYMENT]])).toEqual([['2026-Q3', { ruta05: -8000 }]])
  })

  it('says what their lines change also when the advances cannot be read', async () => {
    expect(await warned('unreadable', [[inJune, PAYMENT], [inAugust, PAYMENT]])).toEqual([['2026-Q3', { ruta10: 2000, ruta49: 2000 }]])
  })

  it('follows no momsredovisning among them as an advance', async () => {
    const settlement: Line[] = [['2650', 10000, 0], ['2420', 0, 8000], ['2611', 0, 2000]]
    expect(await warned([], [[inAugust, settlement], [inSeptember, DELIVERY]])).toEqual([['2026-Q3', { ruta05: 8000 }]])
  })
})
