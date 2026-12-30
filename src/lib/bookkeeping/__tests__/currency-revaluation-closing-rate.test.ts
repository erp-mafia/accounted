/**
 * Whose day the closing rate is of. Receivables and liabilities in foreign
 * currency are valued at the exchange rate of the balance sheet day (ÅRL
 * 4 kap. 13 §; BFNAR 2016:10 p. 11.8; BFNAR 2012:1 p. 30.3), and a day
 * without one takes the nearest Swedish bank day's before it (17 § lag
 * 2000:46). The other suites hand the revaluation a rate; here it reads one
 * through the real lookup, with Riksbanken's answers and the clock set, so a
 * test sees which day's rate reached the verifikat.
 *
 * Around New Year 2026 the bank days are 23, 28, 29 and 30 December and
 * 4 January: 31 December has no rate of its own. The rates are made up, one
 * per day.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { resetExchangeRateStateForTests } from '@/lib/currency/riksbanken'
import { getErrorMessage } from '@/lib/errors/get-error-message'

vi.mock('@/lib/bookkeeping/engine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/engine')>()),
  createJournalEntry: vi.fn(),
}))

const { createJournalEntry } = await import('@/lib/bookkeeping/engine')
const { executeCurrencyRevaluation, previewCurrencyRevaluation } = await import('../currency-revaluation')

const COMPANY = '00000000-0000-4000-8000-00000000c001'
const USER = '00000000-0000-4000-8000-00000000a001'
const FISCAL_PERIOD = '00000000-0000-4000-8000-00000000f001'

const RATES: Record<string, number> = {
  '2026-11-27': 11.05,
  '2026-11-30': 11.1,
  '2026-12-22': 11.15,
  '2026-12-23': 11.2,
  '2026-12-28': 11.3,
  '2026-12-29': 11.4,
  '2026-12-30': 11.5,
  '2027-01-04': 11.6,
}

/** The clock, and what Riksbanken has published by then; null when it does not answer. */
function at(now: string, publishedThrough: string | null) {
  vi.setSystemTime(new Date(now))
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    if (publishedThrough === null) throw new Error('network error')
    const [from, to] = String(input).split('/').slice(-2)
    const days = Object.keys(RATES).filter((day) => day >= from && day <= to && day <= publishedThrough)
    return days.length > 0
      ? new Response(JSON.stringify(days.map((date) => ({ date, value: RATES[date] }))), { status: 200 })
      : new Response(null, { status: 204 })
  })
}

/** One open receivable of 1 000 EUR booked at 11.00; `cached` is the newest day in the shared rate cache. */
function books(cached?: string) {
  return createTableMockSupabase({
    journal_entries: { count: 0 },
    company_settings: { data: { accounting_method: 'accrual', defer_invoice_booking: false } },
    invoices: {
      data: [
        {
          id: '00000000-0000-4000-8000-0000000b0001',
          invoice_number: 'F-1',
          invoice_date: '2026-11-20',
          status: 'sent',
          document_type: 'invoice',
          currency: 'EUR',
          exchange_rate: 11,
          total: 1000,
          paid_amount: 0,
          paid_at: null,
          journal_entry_id: '00000000-0000-4000-8000-0000000e0001',
        },
      ],
    },
    supplier_invoices: { data: [] },
    invoice_payments: { data: [] },
    supplier_invoice_payments: { data: [] },
    // The date's own row is never there; the fallback asks for the newest on or before it.
    exchange_rates: (chain) => ({
      data:
        cached && chain.some((call) => call.method === 'lte')
          ? { rate: RATES[cached], observation_date: cached }
          : null,
    }),
  }).supabase as never
}

const revalue = (supabase: never, closingDate: string) =>
  executeCurrencyRevaluation(supabase, COMPANY, closingDate, FISCAL_PERIOD, USER)

/** The kursvinst the verifikat books: 1 000 EUR times (closing rate minus 11). */
const bookedGains = () =>
  vi.mocked(createJournalEntry).mock.calls.flatMap(([, , , input]) =>
    input.lines.filter((line) => line.account_number === '3960').map((line) => line.credit_amount),
  )

const refusedFor = (date: string) => ({
  code: 'FX_CLOSING_RATE_UNAVAILABLE',
  missingRates: [{ currency: 'EUR', date }],
})

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('POSTING_EVENTS', '')
  vi.useFakeTimers({ toFake: ['Date'] })
  resetExchangeRateStateForTests()
  vi.mocked(createJournalEntry).mockImplementation(async (_sb, _c, _u, input) => ({ id: 'je-1', ...input }) as never)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('the closing rate is the balance sheet day\'s', () => {
  it('leaves the currency out of the preview, and names it', async () => {
    at('2026-12-29T09:00:00Z', '2026-12-28')

    const preview = await previewCurrencyRevaluation(books(), COMPANY, '2026-12-31')

    expect(preview).toMatchObject({ items: [], lines: [], closingRates: {}, missingClosingRates: refusedFor('2026-12-31').missingRates })
  })

  it('books 31 December, no bank day, at the rate of 30 December', async () => {
    at('2027-01-02T09:00:00Z', '2026-12-30')

    await revalue(books(), '2026-12-31')

    expect(bookedGains()).toEqual([500])
  })

  it('books a bank day at its own rate', async () => {
    at('2026-12-01T09:00:00Z', '2026-11-30')

    await revalue(books(), '2026-11-30')

    expect(bookedGains()).toEqual([100])
  })

  it('does not take an older day\'s rate from the cache when Riksbanken does not answer', async () => {
    at('2027-01-02T09:00:00Z', null)

    await expect(revalue(books('2026-12-28'), '2026-12-31')).rejects.toMatchObject(refusedFor('2026-12-31'))
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('takes the last bank day\'s from the cache then', async () => {
    at('2027-01-02T09:00:00Z', null)

    await revalue(books('2026-12-30'), '2026-12-31')

    expect(bookedGains()).toEqual([500])
  })
})

// The rate for 31 December is out from the afternoon of 30 December, but a
// payment or an invoice of the days left still changes what is valued.
describe('a day is revalued once it is over in Sweden', () => {
  it.each([
    ['before its rate is out', '2026-12-29T09:00:00Z', '2026-12-28'],
    ['from the afternoon of 30 December, when its rate is out', '2026-12-30T17:00:00Z', '2026-12-30'],
    ['on the day itself, to its last minute', '2026-12-31T22:59:00Z', '2026-12-30'],
  ])('posts nothing %s, and says from which day it can be run', async (_when, now, published) => {
    at(now, published)

    const refusal = await revalue(books(), '2026-12-31').catch((err: unknown) => err)

    expect(refusal).toMatchObject({ code: 'FX_REVALUATION_DAY_NOT_OVER', closingDate: '2026-12-31', firstDay: '2027-01-01' })
    expect(getErrorMessage(refusal)).toContain('från och med 2027-01-01')
    expect(getErrorMessage(refusal, { locale: 'en' })).toContain('from 2027-01-01')
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('books it from the first minute of the next day', async () => {
    at('2026-12-31T23:00:00Z', '2026-12-30')

    await revalue(books(), '2026-12-31')

    expect(bookedGains()).toEqual([500])
  })

  it('still previews it before then', async () => {
    at('2026-12-30T17:00:00Z', '2026-12-30')

    const preview = await previewCurrencyRevaluation(books(), COMPANY, '2026-12-31')

    expect(preview).toMatchObject({ totalGain: 500, missingClosingRates: [] })
  })
})
