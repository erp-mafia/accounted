/**
 * What the INK2 and INK3 pages say about a return sent to Skatteverket: the
 * underlag that waits for a signature, one whose return has been filed since,
 * an attempt that was not saved, and what is asked before sending. Allmänna
 * villkor Inkomstdeklaration 2-4 avsnitt 8 asks for it to be clear that
 * sending is not filing, when the underlag was saved, and when it was not and
 * why.
 */
import { describe, expect, it } from 'vitest'
import { createElement, type ComponentProps } from 'react'
import { renderInLocale, visibleText } from '@/tests/i18n-render'
import { FilingPanel, useSendQuestionsDialog } from '../income-tax-filing-parts'
import type { Attempt, Overview, SendQuestions, Upload } from '../income-tax-filing'

const LINK = 'https://www.skatteverket.se/minasidor/underlag'
const FILED = 'Deklaration inlämnad'
const DECIDED = 'Slutlig skatt fastställd'

const attempt = (overrides: Partial<Attempt> = {}): Attempt => ({
  outcome: 'saved',
  unclear: false,
  createdAt: '2026-05-04T10:00:00.000Z',
  signingUrl: LINK,
  errors: null,
  opensOn: null,
  state: 'waiting',
  ...overrides,
})

interface Shown {
  upload?: Partial<Upload>
  /** Skatteverket's words for the year, or null when it lists none. */
  status?: string | null
  form?: Overview['form']
  props?: Partial<ComponentProps<typeof FilingPanel>>
  locale?: 'sv' | 'en'
}

/** The panel as a person sees it. */
function panel({ upload = {}, status = null, form = 'INK2', props = {}, locale = 'sv' }: Shown = {}) {
  const overview: Overview = {
    raTom: '2025-12-31',
    form,
    stored: {
      current: status === null ? null : { raTom: '2025-12-31', deklarationstyp: form, status, statusDatum: '2026-05-04' },
      checkedAt: '2026-05-05T06:00:00.000Z',
      filed: status === FILED ? { statusDatum: '2026-05-04' } : null,
    },
    upload: { latest: null, latestSaved: null, latestUnclear: null, stale: null, refused: null, ...upload },
  }
  const html = renderInLocale(
    createElement(FilingPanel, {
      overview,
      sent: null,
      checkFailed: null,
      busy: null,
      unsaved: false,
      locked: false,
      lockedTitle: undefined,
      onSend: () => {},
      onCheck: () => {},
      ...props,
    }),
    locale,
  )
  const buttons = [...html.matchAll(/<button([^>]*)>(.*?)<\/button>/g)].map(([, attributes, content]) => ({
    label: visibleText(content).join(' '),
    disabled: attributes.includes('disabled=""'),
  }))
  return {
    text: visibleText(html).join(' '),
    links: [...html.matchAll(/<a [^>]*href="([^"]*)"/g)].map(([, href]) => href),
    button: (label: string) => buttons.find((button) => button.label === label),
    /** What the filled button, the next step, says. */
    nextStep: [...html.matchAll(/<(a|button) [^>]*class="[^"]*\bbg-primary\b[^>]*>(.*?)<\/\1>/g)].map(([, , content]) => visibleText(content).join(' ')),
  }
}
const saved = (overrides: Partial<Attempt> = {}, stale: boolean | null = false): Partial<Upload> => {
  const one = attempt(overrides)
  return { latest: one, latestSaved: one, stale }
}

describe('the saved underlag', () => {
  it('waits: says when it was saved, that it is not filed until signed, and links to the signature', () => {
    const { text, links, button } = panel({ upload: saved() })
    expect(text).toContain('2026-05-04 12:00')
    expect(text).toContain('inte inlämnad förrän den är underskriven')
    expect(text).toContain('Granska och skriv under på Mina sidor')
    expect(links).toEqual([LINK])
    expect(button('Skicka igen')).toBeDefined()
    expect(panel({ upload: saved({ signingUrl: null }) }).text).toContain('Skatteverket skickade ingen länk')
  })

  it('waits beside a return already filed: says which one applies, not that the year is not filed', () => {
    const { text, links } = panel({ upload: saved(), status: FILED })
    expect(text).toContain('Det är inte inlämnat förrän det är underskrivet: till dess gäller den deklaration som redan är inlämnad.')
    expect(text).not.toContain('Deklarationen är inte inlämnad')
    expect(text).toContain('Granska och skriv under på Mina sidor')
    expect(links).toEqual([LINK])
    expect(panel({ upload: saved(), status: FILED, locale: 'en' }).text).toContain('until then the return already filed applies')
  })

  it('is filed since: no longer says it is not filed, and links only to look', () => {
    const { text, links } = panel({ upload: saved({ state: 'filed' }), status: FILED })
    expect(text).toContain('Skatteverket har tagit emot en underskriven deklaration för räkenskapsåret.')
    expect(text).not.toContain('inte inlämnad')
    expect(text).not.toContain('Granska och skriv under')
    expect(text).not.toContain('ersätter det nya underlaget det förra')
    // The status names a day and no underlag: Mina sidor shows whether a newer one waits.
    expect(text).toContain('om något underlag fortfarande väntar på underskrift')
    expect(links).toEqual([LINK])
    // A filed return is corrected by a new one, signed again: not "before it is signed".
    const changed = panel({ upload: saved({ state: 'filed' }, true), status: FILED }).text
    expect(changed).toContain('skriver under på nytt')
    expect(changed).not.toContain('innan deklarationen skrivs under')
    // Still so once the tax is decided.
    const decided = panel({ upload: saved({ state: 'filed' }), status: DECIDED }).text
    expect(decided).toContain('Skatteverket har tagit emot en underskriven deklaration')
    expect(decided).not.toContain('omprövning')
  })

  it('cannot tell which return was signed: says so, and keeps the way to look', () => {
    const { text, links } = panel({ upload: saved({ state: 'unknown' }), status: FILED })
    expect(text).toContain('statusen visar inte om det är den här')
    expect(text).not.toContain('inte inlämnad')
    expect(text).toContain('Öppna Mina sidor')
    expect(links).toEqual([LINK])
    expect(panel({ upload: saved({ state: 'unknown', signingUrl: null }), status: FILED }).text).toContain(
      'En behörig företrädare ser på Mina sidor hos Skatteverket',
    )
  })

  it.each([
    ['unknown', 'Öppna Mina sidor'],
    ['waiting', 'Granska och skriv under på Mina sidor'],
  ] as const)('says a signature after the decided tax is a begäran om omprövning (%s)', (state, link) => {
    const { text } = panel({ upload: saved({ state }), status: DECIDED })
    expect(text).toContain('Skrivs underlaget under först nu ses det som en begäran om omprövning')
    expect(text).toContain(link)
  })

  it('asks for a new one before the signature when the figures have changed, and says nothing when that is unknown', () => {
    const changed = panel({ upload: saved({}, true) })
    expect(changed.text).toContain(
      'Uppgifterna har ändrats sedan underlaget skickades. Skicka igen så att Skatteverket får de nya uppgifterna innan deklarationen skrivs under',
    )
    expect(changed.nextStep).toEqual(['Skicka igen'])
    for (const stale of [false, null]) {
      const { text, nextStep } = panel({ upload: saved({}, stale) })
      expect(text).not.toContain('har ändrats')
      expect(nextStep).toEqual(['Granska och skriv under på Mina sidor'])
    }
    // A return is in: there is nothing left to do first.
    expect(panel({ upload: saved({ state: 'filed' }), status: FILED }).nextStep).toEqual([])
  })

  it("says why today's figures are refused, never that they have changed, and puts neither signing nor sending first", () => {
    const reason = 'INK3R stämmer inte mot bokföringen.'
    for (const state of ['waiting', 'filed'] as const) {
      const { text, nextStep } = panel({ upload: { ...saved({ state }, null), refused: [reason] }, status: state === 'filed' ? FILED : null })
      expect(text).toContain('Ett nytt underlag kan inte skapas av dagens uppgifter, så det går inte att se om de har ändrats')
      expect(text).toContain(reason)
      expect(text).not.toContain('Uppgifterna har ändrats')
      expect(nextStep).toEqual([])
    }
    const english = panel({ upload: { ...saved({}, null), refused: [reason] }, locale: 'en' }).text
    expect(english).toContain("A new underlag cannot be built from today's figures")
    expect(english).not.toContain('The figures have changed')
  })

  it('says the same in English', () => {
    expect(panel({ upload: saved(), locale: 'en' }).text).toContain('The return is not filed until it is signed.')
    expect(panel({ upload: saved({ state: 'filed' }), status: FILED, locale: 'en' }).text).toContain(
      'Skatteverket has received a signed return for the financial year.',
    )
    expect(panel({ upload: saved({ state: 'unknown' }), status: DECIDED, locale: 'en' }).text).toContain('request for reassessment')
  })
})

describe('an attempt that was not saved', () => {
  const failed = (overrides: Partial<Attempt>, more: Shown = {}) =>
    panel({ ...more, upload: { latest: attempt({ signingUrl: null, ...overrides }) } }).text

  it("says it was not saved and why, with Skatteverket's own findings", () => {
    const refused = failed({ outcome: 'refused', errors: ['Fält 7011 saknas.', 'Summan stämmer inte.'] })
    expect(refused).toContain('2026-05-04 12:00 sparades inte hos Skatteverket.')
    expect(refused).toContain('Fält 7011 saknas.')
    expect(refused).toContain('Summan stämmer inte.')
    expect(failed({ outcome: 'not_found' })).toContain('som slutar 2025-12-31')
    expect(failed({ outcome: 'not_open', opensOn: '2026-10-01' })).toContain('tar emot deklarationen från 2026-10-01')
    expect(failed({ outcome: 'not_open' })).toContain('tar inte emot deklarationer för perioden ännu')
    expect(failed({ outcome: 'request_refused' })).toContain('inte i deklarationen. Kontakta support.')
  })

  it('never says it was not saved when no answer says so: where to look, and that a new one replaces it', () => {
    const unclear = attempt({ outcome: 'unknown', unclear: true, signingUrl: null })
    const upload = { latest: unclear, latestUnclear: unclear }
    for (const shown of [panel({ upload }), panel({ upload: { ...upload, latestUnclear: { ...unclear, state: 'unknown' } }, status: FILED })]) {
      expect(shown.text).toContain(
        'Det är oklart om underlaget som skickades 2026-05-04 12:00 sparades hos Skatteverket. En behörig företrädare ser på Mina sidor om det väntar på underskrift.',
      )
      expect(shown.text).toContain('Skickar du igen ersätter det nya underlaget det förra hos Skatteverket.')
      expect(shown.text).not.toContain('sparades inte')
    }
    expect(panel({ upload, locale: 'en' }).text).toContain('It is unclear whether the underlag sent on')
  })

  it('says both when the attempt after an unclear one was refused', () => {
    const unclear = attempt({ outcome: 'unknown', unclear: true, signingUrl: null })
    const refused = attempt({ outcome: 'refused', createdAt: '2026-05-04T12:00:00.000Z', signingUrl: null, errors: ['Fält 7011 saknas.'] })
    const { text } = panel({ upload: { latest: refused, latestUnclear: unclear } })
    expect(text).toContain('Det är oklart om underlaget som skickades 2026-05-04 12:00 sparades')
    expect(text).toContain('Det senaste försöket 2026-05-04 14:00 sparades inte hos Skatteverket.')
    expect(text).toContain('Fält 7011 saknas.')
  })
})

describe('what can be done', () => {
  const SEND = 'Skicka till Skatteverket'
  const CHECK = 'Hämta status'

  it('sends and asks, unless the person may only look or something is running', () => {
    const both = (props: Shown['props']) => {
      const { button } = panel({ props })
      return [button(SEND)?.disabled, button(CHECK)?.disabled]
    }
    expect(both({})).toEqual([false, false])
    expect(both({ locked: true, lockedTitle: 'Du har läsbehörighet.' })).toEqual([true, true])
    for (const busy of ['sending', 'checking'] as const) {
      const { text } = panel({ props: { busy } })
      expect(text).toContain(SEND)
      expect(both({ busy }).filter((disabled) => disabled === false)).toEqual([])
    }
  })

  it('sends only what is saved, and says so', () => {
    const { text, button } = panel({ props: { unsaved: true } })
    expect(button(SEND)?.disabled).toBe(true)
    expect(button(CHECK)?.disabled).toBe(false)
    expect(text).toContain('Spara dina ändringar innan du skickar. Det som skickas är det som är sparat.')
    expect(panel().text).not.toContain('Spara dina ändringar')
  })

  it('says what went wrong with the send and with the check, each for itself, and how to connect again', () => {
    const refusal = { error: 'Skatteverkets kontroll hittade fel, så inget är sparat.', errors: ['Fält 7011 saknas.'] }
    const expired = { error: 'Anslut igen med BankID.', code: 'SESSION_EXPIRED' }
    const { text, links } = panel({ props: { sent: { outcome: { kind: 'refused', refusal }, before: null }, checkFailed: expired } })
    expect(text).toContain('Skatteverkets kontroll hittade fel, så inget är sparat. Fält 7011 saknas.')
    expect(text).toContain('Anslut igen med BankID.')
    expect(links).toEqual(['/settings/skatteverket'])
    expect(panel({ props: { checkFailed: {} } }).text).toContain('Statusen kunde inte hämtas.')
  })

  it('says it is unclear when no answer came to the send', () => {
    expect(panel({ props: { sent: { outcome: { kind: 'lost' }, before: null } } }).text).toContain(
      'Inget svar kom tillbaka, så det är oklart om underlaget sparades hos Skatteverket.',
    )
  })

  it('says what each underlag holds and who may sign it', () => {
    const ink3 = panel({ form: 'INK3' }).text
    expect(ink3).toContain('utom punkterna 1.5 och 1.6 om avkastningsskatt')
    expect(ink3).toContain('kan bara en ensam firmatecknare skriva under')
    expect(ink3).not.toContain('SRU')
    expect(panel().text).toContain('Underlaget har samma innehåll som SRU-filen.')
  })
})

describe('what is asked before sending', () => {
  /** The dialog's texts and its list, as DestructiveConfirmDialog shows them. */
  function Dialog({ questions, form }: { questions: SendQuestions; form: 'INK2' | 'INK3' }) {
    const { title, description, confirmLabel, cancelLabel, children } = useSendQuestionsDialog()(questions, form)
    return createElement('div', null, createElement('h2', null, title), createElement('p', null, description), children, createElement('b', null, `[${confirmLabel}] [${cancelLabel}]`))
  }
  const asked = (questions: SendQuestions, form: 'INK2' | 'INK3' = 'INK2', locale: 'sv' | 'en' = 'sv') =>
    visibleText(renderInLocale(createElement(Dialog, { questions, form }), locale)).join(' ')

  it('shows every warning in full, and what an INK2 underlag lacks', () => {
    const text = asked({ filed: null, warnings: ['Konto 1110 visar byggnader eller mark.', 'Räkenskapsåret är inte stängt.'] })
    expect(text).toContain('Deklarationen har 2 varningar. Det som saknas i SRU-filen saknas även i underlaget.')
    expect(text).toContain('Konto 1110 visar byggnader eller mark.')
    expect(text).toContain('Räkenskapsåret är inte stängt.')
    expect(asked({ filed: null, warnings: ['En.'] })).toContain('Deklarationen har en varning.')
  })

  it('never names an SRU file for an INK3, which has none', () => {
    const text = asked({ filed: null, warnings: ['En.', 'Två.'] }, 'INK3')
    expect(text).toContain('Deklarationen har 2 saker att kontrollera innan den skickas.')
    expect(text).not.toContain('SRU')
  })

  it('says what a new return does when Skatteverket has one or has decided the tax, and when the status could not be read', () => {
    const filed = asked({ filed: 'filed', warnings: [] })
    expect(filed).toContain('gäller den deklaration som kom in sist')
    expect(filed).not.toContain('varning')
    expect(asked({ filed: 'final_tax', warnings: [] })).toContain('begäran om omprövning')
    expect(asked({ filed: 'unread', warnings: [] })).toContain('oklart om en deklaration redan är inlämnad')
    expect(asked({ filed: 'unread', warnings: [] }, 'INK3', 'en')).toContain('it is unclear whether a return has already been filed')
  })

  it.each(['filed', 'final_tax', 'unread', null] as const)(
    'asks whether to send anyway, and never claims that something was sent before (%s)',
    (filed) => {
      const text = asked({ filed, warnings: ['Konto 1110 visar byggnader eller mark.'] })
      expect(text).toContain('Skicka ändå?')
      expect(text).toContain('Konto 1110 visar byggnader eller mark.')
      expect(text).toContain('[Skicka ändå] [Avbryt]')
      expect(text).not.toContain('Skicka igen')
    },
  )

  it('asks in English, with the Swedish warnings as they are', () => {
    const text = asked({ filed: 'final_tax', warnings: ['Konto 1110 visar byggnader eller mark.'] }, 'INK2', 'en')
    expect(text).toContain('Send anyway?')
    expect(text).toContain('request for reassessment')
    expect(text).toContain('The return has one warning. What the SRU file lacks, the underlag lacks too.')
    expect(text).toContain('[Send anyway] [Cancel]')
  })
})
