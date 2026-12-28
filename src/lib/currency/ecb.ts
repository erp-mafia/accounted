import { ISO_DATE_RE } from '@/lib/invariants'
import { createLogger } from '@/lib/logger'

const log = createLogger('ecb')

/**
 * ECB euro reference rates, for the two places the law names them. They look
 * in opposite directions when the ECB publishes nothing on the day:
 *
 *  - The OSS declaration (unionsordningen) is made out in euro at the rate of
 *    the last day of the period, or of the ECB's NEXT day of publication (VAT
 *    Directive art. 369h(2); Skatteverket, "Deklarera och betala moms i One
 *    Stop Shop"): fetchEcbEuroRate.
 *  - A VAT return in another EU country may take an amount in another
 *    currency at the rate LAST published when the VAT falls due, and between
 *    two currencies other than the euro through the euro rate of each (VAT
 *    Directive art. 91(2)): fetchLastEcbEuroRates.
 *
 * Bookkeeping rates stay Riksbanken's (riksbanken.ts). This module answers
 * one question: how many units of a currency one euro was on a given day.
 */

const ECB_EXR_URL = 'https://data-api.ecb.europa.eu/service/data/EXR'

/**
 * How far from the date a publication is looked for. The longest gap in the
 * TARGET calendar is Good Friday to Easter Monday plus a weekend.
 */
const PUBLICATION_GAP_DAYS = 10

/** Never the Next.js data cache: a day with no rate yet must not stay cached as "none". */
const ECB_REQUEST: RequestInit = { headers: { Accept: 'text/csv' }, cache: 'no-store' }

/** An answer takes about a second. A service that stays silent is a failed one, so nobody waits on it for minutes. */
const ANSWER_LIMIT_MS = 10_000

const DAY_MS = 86_400_000

export interface EcbEuroRate {
  currency: string
  /** Units of `currency` per one euro. */
  rate: number
  /** The day the ECB published the rate: the date asked for, or its next day of publication. */
  date: string
}

/**
 * `rate` is null when the ECB has published nothing for the currency on or
 * after the date yet (a period not over, a currency it does not quote).
 * `ok: false` means the ECB could not be reached: a temporary state.
 */
export type EcbRateLookup = { ok: true; rate: EcbEuroRate | null } | { ok: false }

/** Settled answers only: a published rate never changes. */
const settled = new Map<string, EcbEuroRate>()

function shiftDay(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10)
}

/**
 * The observations of an ECB csvdata answer (detail=dataonly: KEY,FREQ,
 * CURRENCY,CURRENCY_DENOM,EXR_TYPE,EXR_SUFFIX,TIME_PERIOD,OBS_VALUE), oldest
 * first. Columns are found by header name.
 */
function ecbObservations(csv: string, currency: string): EcbEuroRate[] {
  const lines = csv.split(/\r?\n/).filter((line) => line.trim() !== '')
  if (lines.length < 2) return []
  const header = lines[0].split(',')
  const dateCol = header.indexOf('TIME_PERIOD')
  const valueCol = header.indexOf('OBS_VALUE')
  if (dateCol < 0 || valueCol < 0) return []

  const observations: EcbEuroRate[] = []
  for (const line of lines.slice(1)) {
    const cells = line.split(',')
    const date = cells[dateCol]
    const rate = Number.parseFloat(cells[valueCol])
    if (!ISO_DATE_RE.test(date ?? '') || !Number.isFinite(rate) || rate <= 0) continue
    observations.push({ currency, rate, date })
  }
  return observations.sort((a, b) => (a.date < b.date ? -1 : 1))
}

/** The first observation on or after `onOrAfter` in an ECB csvdata answer. */
export function parseEcbCsv(csv: string, currency: string, onOrAfter: string): EcbEuroRate | null {
  return ecbObservations(csv, currency).find((observation) => observation.date >= onOrAfter) ?? null
}

/** Clears the settled-rate memo. */
export function resetEcbRatesForTests(): void {
  settled.clear()
}

/**
 * The ECB euro reference rate for `currency` on `date`, or on the ECB's next
 * day of publication after it. Euro itself is 1.
 */
export async function fetchEcbEuroRate(currency: string, date: string): Promise<EcbRateLookup> {
  const code = currency.toUpperCase()
  if (code === 'EUR') return { ok: true, rate: { currency: code, rate: 1, date } }
  if (!/^[A-Z]{3}$/.test(code) || !ISO_DATE_RE.test(date)) return { ok: true, rate: null }

  const key = `${code}:${date}`
  const memo = settled.get(key)
  if (memo) return { ok: true, rate: memo }

  const csv = await requestObservations(code, date, shiftDay(date, PUBLICATION_GAP_DAYS))
  if (csv === null) return { ok: false }
  const rate = parseEcbCsv(csv, code, date)
  if (rate) settled.set(key, rate)
  return { ok: true, rate }
}

/**
 * The ECB euro reference rate for `currency` last published on each of the
 * days, by day: its own, or the one before it on a day without publication.
 * One request for the whole span. A day is missing from the answer when
 * nothing was published in the ten days up to it.
 */
export async function fetchLastEcbEuroRates(
  currency: string,
  dates: readonly string[],
): Promise<{ ok: true; rates: Map<string, EcbEuroRate> } | { ok: false }> {
  const code = currency.toUpperCase()
  const days = dates.filter((date) => ISO_DATE_RE.test(date)).sort()
  if (days.length === 0 || !/^[A-Z]{3}$/.test(code)) return { ok: true, rates: new Map() }
  if (code === 'EUR') return { ok: true, rates: new Map(days.map((date) => [date, { currency: code, rate: 1, date }])) }

  const csv = await requestObservations(code, shiftDay(days[0], -PUBLICATION_GAP_DAYS), days[days.length - 1])
  if (csv === null) return { ok: false }
  const observations = ecbObservations(csv, code)
  const rates = new Map<string, EcbEuroRate>()
  for (const day of days) {
    const last = observations.findLast((observation) => observation.date <= day)
    if (last && last.date >= shiftDay(day, -PUBLICATION_GAP_DAYS)) rates.set(day, last)
  }
  return { ok: true, rates }
}

/** The csvdata answer for the span, empty when the ECB has none; null when it could not be reached. */
async function requestObservations(code: string, from: string, to: string): Promise<string | null> {
  const url =
    `${ECB_EXR_URL}/D.${code}.EUR.SP00.A` +
    `?startPeriod=${from}&endPeriod=${to}&detail=dataonly&format=csvdata`
  let response: Response
  let body = ''
  try {
    response = await fetch(url, { ...ECB_REQUEST, signal: AbortSignal.timeout(ANSWER_LIMIT_MS) })
    if (response.ok) body = await response.text()
  } catch (error) {
    log.warn('ECB rate request failed', { currency: code, from, to, reason: error instanceof Error ? error.message : String(error) })
    return null
  }
  // 404: no series or no observation in the range. An answer, not a failure.
  if (response.status === 404) return ''
  if (!response.ok) {
    log.warn('ECB rate request refused', { currency: code, from, to, status: response.status })
    return null
  }
  return body
}
