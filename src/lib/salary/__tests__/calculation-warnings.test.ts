import { describe, expect, it } from 'vitest'
import { calculationWarningsIn } from '../calculation-warnings'

const SV = 'Den här lönekörningen läser inga avvikelser, men timmar som angetts som ett totalt antal betalas ändå: Tim Testsson (26 tim).'
const EN = 'This salary run reads no deviations, but hours entered as one total are still paid: Tim Testsson (26 h).'
const SWEDISH_ONLY = 'Läkarintyg krävs från och med dag 8: Vera Testsson.'

describe('calculationWarningsIn', () => {
  const payload = { data: { id: 'run-1' }, warnings: [SWEDISH_ONLY, SV], warnings_en: [SWEDISH_ONLY, EN] }

  it('gives the Swedish list in Swedish', () => {
    expect(calculationWarningsIn(payload, 'sv')).toEqual([SWEDISH_ONLY, SV])
  })

  it('gives the English list in English, a warning without English text in Swedish', () => {
    expect(calculationWarningsIn(payload, 'en')).toEqual([SWEDISH_ONLY, EN])
  })

  it('falls back to the Swedish list when the answer has no English one', () => {
    expect(calculationWarningsIn({ warnings: [SV] }, 'en')).toEqual([SV])
  })

  it('gives no warnings for an answer without any, or one that is not JSON', () => {
    expect(calculationWarningsIn({ data: {} }, 'sv')).toEqual([])
    expect(calculationWarningsIn({}, 'en')).toEqual([])
    expect(calculationWarningsIn(null, 'en')).toEqual([])
  })
})
