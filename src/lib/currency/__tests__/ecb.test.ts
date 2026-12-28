import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fetchEcbEuroRate, fetchLastEcbEuroRates, parseEcbCsv, resetEcbRatesForTests } from '../ecb'

const HEADER = 'KEY,FREQ,CURRENCY,CURRENCY_DENOM,EXR_TYPE,EXR_SUFFIX,TIME_PERIOD,OBS_VALUE'

function csv(...rows: Array<[string, string]>): string {
  return [HEADER, ...rows.map(([date, value]) => `EXR.D.SEK.EUR.SP00.A,D,SEK,EUR,SP00,A,${date},${value}`)].join('\n')
}

const fetchMock = vi.fn()

beforeEach(() => {
  vi.clearAllMocks()
  resetEcbRatesForTests()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('parseEcbCsv', () => {
  it('takes the observation on the date', () => {
    expect(parseEcbCsv(csv(['2026-09-30', '11.331'], ['2026-10-01', '11.29']), 'SEK', '2026-09-30')).toEqual({
      currency: 'SEK',
      rate: 11.331,
      date: '2026-09-30',
    })
  })

  it('takes the next day of publication when the date has none (a quarter ending on a Sunday)', () => {
    expect(parseEcbCsv(csv(['2024-07-02', '11.417'], ['2024-07-01', '11.3675']), 'SEK', '2024-06-30')).toEqual({
      currency: 'SEK',
      rate: 11.3675,
      date: '2024-07-01',
    })
  })

  it('answers null for an empty answer, a missing column or a rate that is not a number', () => {
    expect(parseEcbCsv('', 'SEK', '2026-09-30')).toBeNull()
    expect(parseEcbCsv('KEY,TIME_PERIOD\nX,2026-09-30', 'SEK', '2026-09-30')).toBeNull()
    expect(parseEcbCsv(csv(['2026-09-30', 'NaN']), 'SEK', '2026-09-30')).toBeNull()
  })

  it('never takes an observation before the date', () => {
    expect(parseEcbCsv(csv(['2026-09-29', '11.4']), 'SEK', '2026-09-30')).toBeNull()
  })
})

describe('fetchEcbEuroRate', () => {
  it('answers 1 for euro without asking the ECB', async () => {
    await expect(fetchEcbEuroRate('eur', '2026-09-30')).resolves.toEqual({
      ok: true,
      rate: { currency: 'EUR', rate: 1, date: '2026-09-30' },
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('asks for the date and the ten days after it, and remembers a published rate', async () => {
    fetchMock.mockResolvedValue(new Response(csv(['2026-09-30', '11.331']), { status: 200 }))

    const first = await fetchEcbEuroRate('SEK', '2026-09-30')
    const second = await fetchEcbEuroRate('SEK', '2026-09-30')

    expect(first).toEqual({ ok: true, rate: { currency: 'SEK', rate: 11.331, date: '2026-09-30' } })
    expect(second).toEqual(first)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const url = String(fetchMock.mock.calls[0][0])
    expect(url).toContain('/EXR/D.SEK.EUR.SP00.A?')
    expect(url).toContain('startPeriod=2026-09-30&endPeriod=2026-10-10')
    expect(url).toContain('detail=dataonly&format=csvdata')
  })

  it('answers no rate when the ECB has none yet, and asks again next time', async () => {
    fetchMock.mockImplementation(async () => new Response('', { status: 200 }))

    await expect(fetchEcbEuroRate('SEK', '2026-12-31')).resolves.toEqual({ ok: true, rate: null })
    await fetchEcbEuroRate('SEK', '2026-12-31')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('reads 404 as no rate (a currency the ECB does not quote)', async () => {
    fetchMock.mockResolvedValue(new Response('No results found.', { status: 404 }))
    await expect(fetchEcbEuroRate('XAU', '2026-09-30')).resolves.toEqual({ ok: true, rate: null })
  })

  it('answers unavailable when the ECB fails or cannot be reached', async () => {
    fetchMock.mockResolvedValueOnce(new Response('', { status: 503 }))
    await expect(fetchEcbEuroRate('SEK', '2026-09-30')).resolves.toEqual({ ok: false })

    fetchMock.mockRejectedValueOnce(new Error('ECONNRESET'))
    await expect(fetchEcbEuroRate('SEK', '2026-09-30')).resolves.toEqual({ ok: false })
  })

  it('does not wait on an ECB that never answers, and an answer cut off midway is no answer', async () => {
    fetchMock.mockResolvedValueOnce(new Response(csv(['2026-09-30', '11.331']), { status: 200 }))
    await fetchEcbEuroRate('SEK', '2026-09-30')
    expect((fetchMock.mock.calls[0][1] as RequestInit).signal).toBeInstanceOf(AbortSignal)

    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, text: () => Promise.reject(new TypeError('terminated')) })
    await expect(fetchEcbEuroRate('SEK', '2026-09-29')).resolves.toEqual({ ok: false })
  })

  it('never builds a URL from a currency or date that is not one', async () => {
    await expect(fetchEcbEuroRate('SEK/../x', '2026-09-30')).resolves.toEqual({ ok: true, rate: null })
    await expect(fetchEcbEuroRate('SEK', '30/09/2026')).resolves.toEqual({ ok: true, rate: null })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('fetchLastEcbEuroRates', () => {
  it('asks once for every day, from ten days before the first', async () => {
    fetchMock.mockResolvedValue(new Response(csv(['2026-08-20', '11.4725'], ['2026-09-10', '11.44']), { status: 200 }))
    const answer = await fetchLastEcbEuroRates('SEK', ['2026-09-10', '2026-08-20'])
    expect(answer).toEqual({
      ok: true,
      rates: new Map([
        ['2026-08-20', { currency: 'SEK', rate: 11.4725, date: '2026-08-20' }],
        ['2026-09-10', { currency: 'SEK', rate: 11.44, date: '2026-09-10' }],
      ]),
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][0]).toContain('startPeriod=2026-08-10&endPeriod=2026-09-10')
  })

  it('takes the last rate published before a weekend, never the next one', async () => {
    fetchMock.mockResolvedValue(new Response(csv(['2026-08-24', '11.6'], ['2026-08-21', '11.5'], ['2026-08-20', '11.4']), { status: 200 }))
    const answer = await fetchLastEcbEuroRates('SEK', ['2026-08-23'])
    expect(answer.ok && answer.rates.get('2026-08-23')).toEqual({ currency: 'SEK', rate: 11.5, date: '2026-08-21' })
  })

  it('has no rate for a day more than ten days after the last publication', async () => {
    fetchMock.mockResolvedValue(new Response(csv(['2026-08-01', '11.5']), { status: 200 }))
    await expect(fetchLastEcbEuroRates('SEK', ['2026-08-05', '2026-08-30'])).resolves.toMatchObject({
      ok: true, rates: new Map([['2026-08-05', { rate: 11.5 }]]),
    })
  })

  it('tells an ECB that did not answer from one with no rate', async () => {
    fetchMock.mockRejectedValueOnce(new Error('timeout'))
    await expect(fetchLastEcbEuroRates('SEK', ['2026-08-05'])).resolves.toEqual({ ok: false })
    fetchMock.mockResolvedValueOnce(new Response('', { status: 503 }))
    await expect(fetchLastEcbEuroRates('SEK', ['2026-08-05'])).resolves.toEqual({ ok: false })
    fetchMock.mockResolvedValueOnce(new Response('', { status: 404 }))
    await expect(fetchLastEcbEuroRates('SEK', ['2026-08-05'])).resolves.toEqual({ ok: true, rates: new Map() })
  })

  it('has a limit on its wait, and takes an answer cut off midway for none', async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, text: () => Promise.reject(new TypeError('terminated')) })
    await expect(fetchLastEcbEuroRates('SEK', ['2026-08-05'])).resolves.toEqual({ ok: false })
    expect((fetchMock.mock.calls[0][1] as RequestInit).signal).toBeInstanceOf(AbortSignal)
  })

  it('asks nothing for no days, or for euro itself', async () => {
    await expect(fetchLastEcbEuroRates('SEK', [])).resolves.toEqual({ ok: true, rates: new Map() })
    await expect(fetchLastEcbEuroRates('EUR', ['2026-08-05'])).resolves.toMatchObject({ rates: new Map([['2026-08-05', { rate: 1 }]]) })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
