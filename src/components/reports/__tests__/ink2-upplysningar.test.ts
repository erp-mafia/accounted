/**
 * The INK2 Granska step shows the upplysningar om årsredovisningen the SRU
 * file ticks (INK2S 8040/8041, 8044/8045): each answered pair as its box and
 * its answer, nothing for an unanswered one, in Swedish and in English.
 */
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderInLocale, visibleText } from '@/tests/i18n-render'
import { Ink2Upplysningar } from '../Ink2Upplysningar'
import type { ArsredovisningUpplysningar } from '@/lib/reports/ink2/arsredovisning-upplysningar'

function shown(upplysningar: ArsredovisningUpplysningar, locale: 'sv' | 'en' = 'sv'): string {
  return visibleText(renderInLocale(createElement(Ink2Upplysningar, { upplysningar }), locale)).join(' | ')
}

describe('Ink2Upplysningar', () => {
  it('shows the ticked box of each answered pair with its answer', () => {
    expect(shown({ uppdragstagare: true, revision: false })).toBe(
      'Upplysningar om årsredovisningen | 8040 | Uppdragstagare (t.ex. redovisningskonsult) har biträtt vid upprättandet av årsredovisningen | Ja | 8045 | Årsredovisningen har varit föremål för revision | Nej',
    )
    expect(shown({ uppdragstagare: false, revision: true })).toBe(
      'Upplysningar om årsredovisningen | 8041 | Uppdragstagare (t.ex. redovisningskonsult) har biträtt vid upprättandet av årsredovisningen | Nej | 8044 | Årsredovisningen har varit föremål för revision | Ja',
    )
  })

  it('leaves out an unanswered pair, as the file does', () => {
    expect(shown({ uppdragstagare: null, revision: true })).toBe(
      'Upplysningar om årsredovisningen | 8044 | Årsredovisningen har varit föremål för revision | Ja',
    )
  })

  it('shows nothing when neither pair is answered', () => {
    expect(renderInLocale(createElement(Ink2Upplysningar, { upplysningar: { uppdragstagare: null, revision: null } }), 'sv')).toBe('')
  })

  it('speaks English in the English locale', () => {
    expect(shown({ uppdragstagare: true, revision: false }, 'en')).toBe(
      'Disclosures about the annual report | 8040 | A paid accounting professional (e.g. an accounting consultant) assisted in preparing the annual report | Yes | 8045 | The annual report has been audited | No',
    )
  })
})
