/**
 * The new supplier invoice form fills in the rate the server would read, and
 * keeps none that belongs to another date or currency: a rate the form sends
 * is booked as the user's own.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { prefillInvoiceRate } from '../invoice-rate-prefill'

/** Riksbanken's answers by the day asked for; a day without one answers as the route does. */
const RATES: Record<string, number> = { '2026-12-18': 11.1, '2026-12-27': 11.20456 }
let field: string
let typed: boolean

const prefill = (invoiceDate: string) =>
  prefillInvoiceRate({
    currency: 'EUR',
    invoiceDate,
    setRate: (rate) => { field = rate },
    stopped: () => typed,
  })

beforeEach(() => {
  field = ''
  typed = false
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-27T09:00:00Z') })
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const rate = RATES[new URL(String(input), 'https://x.test').searchParams.get('date') ?? '']
    return rate
      ? new Response(JSON.stringify({ data: { rate } }), { status: 200 })
      : new Response(JSON.stringify({ error: 'Could not fetch exchange rate' }), { status: 502 })
  })
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('fills in the rate of the invoice date', async () => {
  await prefill('2026-12-18')
  expect(field).toBe('11.1')
})

it('asks for the day the server reads: a few days ahead takes the latest known rate', async () => {
  await prefill('2026-12-31')
  expect(field).toBe('11.2046')
})

it('leaves the field empty when the new date has no rate, never the rate of the date before', async () => {
  await prefill('2026-12-27')
  expect(field).toBe('11.2046')

  await prefill('2027-01-10')
  expect(field).toBe('')
})

it('leaves the field to the lookup that was asked last', async () => {
  let answerFirst = (_: Response) => {}
  vi.mocked(fetch).mockImplementationOnce(() => new Promise((resolve) => { answerFirst = resolve }))
  let overtaken = false
  const first = prefillInvoiceRate({
    currency: 'EUR',
    invoiceDate: '2027-01-10',
    setRate: (rate) => { field = rate },
    stopped: () => overtaken,
  })

  overtaken = true
  await prefill('2026-12-18')
  answerFirst(new Response(JSON.stringify({ error: 'Could not fetch exchange rate' }), { status: 502 }))
  await first
  expect(field).toBe('11.1')
})

it('answers the rate it found to a registration that waits for it', async () => {
  await expect(prefill('2026-12-27')).resolves.toBe('11.2046')
  await expect(prefill('2027-01-10')).resolves.toBe('')
})

it('leaves it empty when the lookup fails', async () => {
  await prefill('2026-12-18')
  vi.mocked(fetch).mockRejectedValue(new Error('network error'))

  await prefill('2026-12-27')
  expect(field).toBe('')
})

it('gives up a lookup that does not answer, since a registration waits for it', async () => {
  await prefill('2026-12-18')

  expect(vi.mocked(fetch).mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal)
})

it('keeps what the user typed while it was asking', async () => {
  vi.mocked(fetch).mockImplementation(async () => {
    field = '11.5'
    typed = true
    return new Response(JSON.stringify({ data: { rate: 11.2 } }), { status: 200 })
  })

  await prefill('2026-12-18')
  expect(field).toBe('11.5')
})

// Components are not rendered in this suite (vitest runs in `node`), so the
// form's part is pinned on its source.
it('is what the form fills the field with, and a new currency empties it at once', () => {
  const form = fs.readFileSync(path.resolve(__dirname, '../NewSupplierInvoiceForm.tsx'), 'utf8')
  const switched = form.slice(form.indexOf('if (lastFxCurrencyRef.current !== watchedCurrency)'))

  expect(switched.slice(0, switched.indexOf('}'))).toContain("setValue('exchange_rate', '')")
  expect(form).toContain('prefillInvoiceRate({')
  expect(form).not.toContain('/api/currency/rate')
})

it('is what the form waits for before it registers, unless the rate is the user\'s own', () => {
  const form = fs.readFileSync(path.resolve(__dirname, '../NewSupplierInvoiceForm.tsx'), 'utf8')

  expect(form).toContain('rateLookupRef.current = prefillInvoiceRate({')
  expect(form).toContain('stopped: () => cancelled || userTouchedRateRef.current')
  // Typed while it waits, a rate would show and another one be registered.
  expect(form).toMatch(/readOnly=\{isSubmitting\}\s+\{\.\.\.register\('exchange_rate'/)
  expect(form).toContain('rateFor: async (data) => (userTouchedRateRef.current ? data.exchange_rate : rateLookupRef.current)')
})
