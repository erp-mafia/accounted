import { afterEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderInLocale } from '@/tests/i18n-render'
import { useFormat } from '../use-format'

type Format = ReturnType<typeof useFormat>

/** What a client component gets from useFormat(), rendered as the app renders it. */
function written(locale: 'sv' | 'en', write: (format: Format) => string): string {
  function Probe() {
    return write(useFormat())
  }
  return renderInLocale(createElement(Probe), locale)
}

// Half past midnight on 2 December in Sweden, still 1 December in UTC.
const JUST_AFTER_MIDNIGHT = new Date('2026-12-01T23:30:00Z')

describe('useFormat().dateTime', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  // The signing page is written on the server (UTC) and again in the browser
  // (the reader's own zone); the mail and the signed copy say Swedish time.
  it.each(['UTC', 'Europe/Stockholm', 'America/New_York', 'Asia/Tokyo'])('writes a moment in Swedish time when the runtime is in %s', (zone) => {
    vi.stubEnv('TZ', zone)
    const moment = (format: Format) => format.dateTime(JUST_AFTER_MIDNIGHT, { dateStyle: 'long', timeStyle: 'short' })
    expect(written('sv', moment)).toBe('2 december 2026 kl. 00:30')
    expect(written('en', moment)).toBe('2 December 2026 at 00:30')
    const day = (format: Format) => format.dateTime(JUST_AFTER_MIDNIGHT, { day: 'numeric', month: 'long' })
    expect(written('sv', day)).toBe('2 december')
    expect(written('en', day)).toBe('2 December')
  })

  it('follows the Swedish clock over both changes', () => {
    vi.stubEnv('TZ', 'UTC')
    const time = (iso: string) => written('sv', (format) => format.dateTime(new Date(iso), { timeStyle: 'short' }))
    expect(time('2026-03-29T00:30:00Z')).toBe('01:30')
    expect(time('2026-03-29T01:30:00Z')).toBe('03:30')
    expect(time('2026-10-25T00:30:00Z')).toBe('02:30')
    expect(time('2026-10-25T01:30:00Z')).toBe('02:30')
  })

  it('leaves a zone the caller names alone', () => {
    vi.stubEnv('TZ', 'America/New_York')
    expect(written('sv', (format) => format.dateTime(new Date('2026-10-01T00:00:00Z'), { day: 'numeric', month: 'long', timeZone: 'UTC' }))).toBe('1 oktober')
  })
})
