/**
 * An invoice we receive, dated a few days ahead over a long holiday. The rate
 * lookup counts its week back from the day it is asked for: on 27 December
 * nothing had been published since the 23rd, so an invoice dated the 31st had
 * no rate and was refused, though one dated the 30th got the 23rd's. Read
 * through the real lookup, with Riksbanken's answers and the clock set. The
 * rates are made up, one per day.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { resetExchangeRateStateForTests } from '@/lib/currency/riksbanken'
import { resolveSupplierInvoiceExchangeRate } from '@/lib/currency/supplier-invoice-rate'
import { resolveSelfBilledSaleDraft } from '../self-billed-sale'

const RATES: Record<string, number> = {
  '2026-12-17': 11.05,
  '2026-12-18': 11.1,
  '2026-12-22': 11.15,
  '2026-12-23': 11.2,
}

const supabase = () =>
  createTableMockSupabase({
    customers: {
      data: { id: 'cust-1', name: 'Testkund AB', customer_type: 'swedish_business', vat_number_validated: null, country: 'SE' },
    },
    exchange_rates: { data: null },
  }).supabase as never

/** What each kind of invoice is converted at, or the refusal. */
const DOORS = {
  'a supplier invoice': async (invoiceDate: string) => {
    const found = await resolveSupplierInvoiceExchangeRate(supabase(), { currency: 'EUR', invoiceDate })
    return found.ok ? { rate: found.rate.exchangeRate, of: found.rate.exchangeRateDate } : 'refused'
  },
  'a received self-billed invoice': async (invoiceDate: string) => {
    const found = await resolveSelfBilledSaleDraft(supabase(), 'company-1', {
      customer_id: 'cust-1',
      external_invoice_number: 'SB-1',
      invoice_date: invoiceDate,
      received_date: '2026-12-27',
      due_date: '2027-01-30',
      currency: 'EUR',
      items: [{ description: 'Uppdrag', quantity: 1, unit: 'st', unit_price: 1000, vat_rate: 25 }],
    })
    if (!found.ok) return 'refused'
    // The kronor follow the rate: 1 250 EUR with VAT.
    expect(found.draft.totalSek).toBe(1250 * found.draft.exchangeRate!)
    return { rate: found.draft.exchangeRate, of: found.draft.exchangeRateDate }
  },
}

beforeEach(() => {
  resetExchangeRateStateForTests()
  // The Sunday after Christmas: the last bank day was the 23rd, the next is the 28th.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-27T09:00:00Z') })
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const [from, to] = String(input).split('/').slice(-2)
    const days = Object.keys(RATES).filter((day) => day >= from && day <= to)
    return days.length > 0
      ? new Response(JSON.stringify(days.map((date) => ({ date, value: RATES[date] }))), { status: 200 })
      : new Response(null, { status: 204 })
  })
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe.each(Object.entries(DOORS))('%s', (_name, convertedAt) => {
  it.each(['2026-12-31', '2027-01-03'])('dated up to a week ahead (%s) takes the latest known rate', async (day) => {
    expect(await convertedAt(day)).toEqual({ rate: 11.2, of: '2026-12-23' })
  })

  it('dated three days ahead takes it too, as before', async () => {
    expect(await convertedAt('2026-12-30')).toEqual({ rate: 11.2, of: '2026-12-23' })
  })

  it('dated further ahead has no rate yet', async () => {
    expect(await convertedAt('2027-01-04')).toBe('refused')
  })

  it('dated today or earlier keeps its own day', async () => {
    expect(await convertedAt('2026-12-27')).toEqual({ rate: 11.2, of: '2026-12-23' })
    expect(await convertedAt('2026-12-18')).toEqual({ rate: 11.1, of: '2026-12-18' })
  })
})

describe('a supplier invoice staged for a later approval', () => {
  const staged = async (invoiceDate: string) => {
    const found = await resolveSupplierInvoiceExchangeRate(supabase(), { currency: 'EUR', invoiceDate, staged: true })
    return found.ok ? { rate: found.rate.exchangeRate, of: found.rate.exchangeRateDate } : 'none staged'
  }

  it('keeps no stand-in where the lookup has none, so the approval reads the rate', async () => {
    expect(await staged('2026-12-31')).toBe('none staged')
    expect(await staged('2027-01-03')).toBe('none staged')

    // Approved in January, once the last bank day before the invoice date has its rate.
    vi.setSystemTime(new Date('2027-01-05T09:00:00Z'))
    resetExchangeRateStateForTests()
    RATES['2026-12-30'] = 11.5
    try {
      expect(await DOORS['a supplier invoice']('2027-01-03')).toEqual({ rate: 11.5, of: '2026-12-30' })
    } finally {
      delete RATES['2026-12-30']
    }
  })

  it('keeps the rate it has always kept nearer in time', async () => {
    expect(await staged('2026-12-30')).toEqual({ rate: 11.2, of: '2026-12-23' })
    expect(await staged('2026-12-18')).toEqual({ rate: 11.1, of: '2026-12-18' })
  })
})
