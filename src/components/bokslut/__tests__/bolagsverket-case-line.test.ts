import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderInLocale, visibleText } from '@/tests/i18n-render'
import { BolagsverketCaseLine, type BolagsverketCase } from '../BolagsverketCaseLine'

/** Every ärendestatus Bolagsverket's specification lists (hamta-arsredovisningsinformation 1.4). */
const CODES = [
  'arsred_inkommen',
  'arsred_registrerad',
  'arsred_avslutad_ej_registrerad',
  'arsred_forelaggande_skickat',
  'arsred_komplettering_inkommen',
  'arsred_saknas',
]

function line(value: BolagsverketCase, locale: 'sv' | 'en' = 'sv'): string {
  return visibleText(renderInLocale(createElement(BolagsverketCaseLine, { value }), locale)).join(' ')
}

describe('BolagsverketCaseLine', () => {
  it.each(['sv', 'en'] as const)('says each status in words of its own, never as the code (%s)', (locale) => {
    const lines = CODES.map((typ) => line({ typ }, locale))
    expect(lines.filter((text) => text.includes('arsred_'))).toEqual([])
    expect(new Set(lines).size).toBe(CODES.length)
  })

  it('names the fiscal year before the status, and the case: the latest case may be an earlier year\'s', () => {
    const value = { typ: 'arsred_registrerad', arendenummer: '12345/2027', rakenskapsperiod: { from: '2026-01-01', tom: '2026-12-31' } }
    expect(line(value)).toBe(
      'Senast hos Bolagsverket för räkenskapsåret 2026-01-01 till 2026-12-31: årsredovisningen är registrerad. Ärende 12345/2027.',
    )
    expect(line(value, 'en')).toBe(
      'Latest at Bolagsverket for the fiscal year 2026-01-01 to 2026-12-31: the annual report is registered. Case 12345/2027.',
    )
  })

  it('shows a status it does not know as Bolagsverket wrote it', () => {
    expect(line({ typ: 'arsred_ny_status', arendenummer: null, rakenskapsperiod: null })).toBe('Senast hos Bolagsverket: arsred_ny_status.')
  })
})
