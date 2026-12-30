/**
 * What the INK2 and INK3 pages say about a return sent to Skatteverket: the
 * underlag that waits for a signature, one whose return has been filed since,
 * an attempt that was not saved, and what is asked before sending. Allmänna
 * villkor Inkomstdeklaration 2-4 avsnitt 8 asks for it to be clear that
 * sending is not filing, when the underlag was saved, and when it was not and
 * why. The rest stands behind the panel's "?" (FilingHelp).
 */
import { describe, expect, it } from 'vitest'
import { createElement, type ComponentProps } from 'react'
import { renderInLocale, visibleText } from '@/tests/i18n-render'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'
import { FilingHelp, FilingPanel, useSendQuestionsDialog } from '../income-tax-filing-parts'
import type { Attempt, Overview, SendQuestions, Upload } from '../income-tax-filing'

const LINK = 'https://www.skatteverket.se/minasidor/underlag'
const FILED = 'Deklaration inlämnad'
const DECIDED = 'Slutlig skatt fastställd'
const SENT_OUT = 'Deklaration utskickad'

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
  /** A signed return was seen for the year, whatever the status says now. */
  filedSeen?: boolean
  /** The status has never been read. */
  neverChecked?: boolean
  checkedAt?: string
  form?: Overview['form']
  props?: Partial<ComponentProps<typeof FilingPanel>>
  locale?: 'sv' | 'en'
}

/** The panel as a person sees it. */
function panel({ upload = {}, status = null, filedSeen = status === FILED, neverChecked = false, checkedAt = '2026-05-05T06:00:00.000Z', form = 'INK2', props = {}, locale = 'sv' }: Shown = {}) {
  const overview: Overview = {
    raTom: '2025-12-31',
    form,
    stored: neverChecked
      ? null
      : {
          current: status === null ? null : { raTom: '2025-12-31', deklarationstyp: form, status, statusDatum: '2026-05-04' },
          checkedAt,
          filed: filedSeen ? { statusDatum: '2026-05-04' } : null,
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
      onLogIn: () => {},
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
    /** The green check beside the heading. */
    checked: html.includes('fill-success'),
    /** What the filled button, the next step, says. */
    nextStep: [...html.matchAll(/<(a|button) [^>]*class="[^"]*\bbg-primary\b[^>]*>(.*?)<\/\1>/g)].map(([, , content]) => visibleText(content).join(' ')),
  }
}
const saved = (overrides: Partial<Attempt> = {}, stale: boolean | null = false): Partial<Upload> => {
  const one = attempt(overrides)
  return { latest: one, latestSaved: one, stale }
}

/** What the "?" says, as a person sees it once it is open. */
function help({ status = null, neverChecked = false, form = 'INK2', locale = 'sv' }: Pick<Shown, 'status' | 'neverChecked' | 'form' | 'locale'> = {}) {
  const stored: Overview['stored'] = neverChecked
    ? null
    : { current: status === null ? null : { raTom: '2025-12-31', deklarationstyp: form, status, statusDatum: null }, checkedAt: '2026-05-05T06:00:00.000Z', filed: null }
  return visibleText(renderInLocale(createElement(FilingHelp, { form, stored }), locale)).join(' ')
}

describe('whether the return is filed', () => {
  it('says "not filed" where Skatteverket says the form was sent out, and when that was read', () => {
    const { text } = panel({ status: SENT_OUT })
    expect(text).toContain('Inte inlämnad enligt Skatteverket')
    expect(text).toContain('Statusen hämtades 2026-05-05 08:00.')
    // Skatteverket's own words read as if the company had sent the return.
    expect(text).not.toContain(SENT_OUT)
    expect(help({ status: SENT_OUT })).toContain('Deklaration utskickad enligt Skatteverket')
    expect(panel({ status: SENT_OUT, locale: 'en' }).text).toContain('Not filed according to Skatteverket')
  })

  // Skatteverket loads the status once a night (Tjänstebeskrivning v1.04
  // avsnitt 4.4): whoever signed since sees "not filed", and must not be left
  // to think that the signature failed.
  it('says in view that a return just signed may not show, at whatever hour the status was read', () => {
    const may = 'En ny inlämning syns kanske inte ännu.'
    // Our own check runs at night too: at 00:40 in Sweden it may come before
    // Skatteverket's load, and yesterday's signature is not in yet.
    for (const checkedAt of [new Date().toISOString(), '2026-05-04T22:40:00.000Z', undefined]) {
      for (const upload of [{}, saved()]) {
        expect(panel({ status: SENT_OUT, upload, checkedAt }).text).toContain(may)
        expect(panel({ status: null, upload, checkedAt }).text).toContain(may)
      }
      expect(panel({ status: FILED, upload: saved(), checkedAt }).text).toContain(may)
      expect(panel({ status: SENT_OUT, checkedAt, locale: 'en' }).text).toContain('A recent filing may not show yet.')
    }
    // The return is in and nothing waits, the tax is decided, or no status was read.
    for (const shown of [{ status: FILED }, { status: DECIDED }, { status: DECIDED, upload: saved() }, { neverChecked: true }]) {
      expect(panel(shown).text).not.toContain(may)
    }
  })

  it('puts the green check on a filed return, and on nothing else', () => {
    expect(panel({ status: FILED }).checked).toBe(true)
    for (const shown of [{ status: SENT_OUT }, { status: SENT_OUT, filedSeen: true }, { status: DECIDED }, { status: null }, { neverChecked: true }] satisfies Shown[]) {
      expect(panel(shown).checked).toBe(false)
    }
  })

  it('never says "not filed" of a year with a signed return, or of one it knows nothing about', () => {
    for (const shown of [
      { status: SENT_OUT, filedSeen: true },
      { status: FILED },
      { status: DECIDED },
      { status: 'Ett nytt läge' },
      { status: null },
      { neverChecked: true },
    ] satisfies Shown[]) {
      expect(panel(shown).text).not.toContain('Inte inlämnad')
    }
    expect(panel({ status: FILED }).text).toContain('Deklaration inlämnad 2026-05-04')
    expect(panel({ status: DECIDED }).text).toContain('Slutlig skatt fastställd 2026-05-04')
    expect(panel({ status: 'Ett nytt läge' }).text).toContain('Ett nytt läge 2026-05-04')
    expect(panel().text).toContain('Ingen deklaration registrerad')
    const never = panel({ neverChecked: true }).text
    expect(never).toContain('Statusen är inte hämtad än')
    expect(never).not.toContain('Status hämtad')
  })
})

describe('what stands on the page and what stands behind the "?"', () => {
  const states: Shown[] = [
    { neverChecked: true },
    {},
    { status: SENT_OUT },
    { status: FILED },
    { status: DECIDED },
    ...(['waiting', 'filed', 'unknown'] as const).flatMap((state) =>
      [null, SENT_OUT, FILED, DECIDED].flatMap((status) =>
        [LINK, null].map((signingUrl) => ({ status, upload: { latest: attempt({ state, signingUrl }), latestSaved: attempt({ state, signingUrl }), stale: false } })),
      ),
    ),
  ]

  // Allmänna villkor avsnitt 8 a.a and a.b: these two are to be highlighted.
  it('always says that sending is not filing, and that the return is signed with e-legitimation on Mina sidor', () => {
    for (const form of ['INK2', 'INK3'] as const) {
      for (const state of states) {
        const { text } = panel({ ...state, form })
        expect(text).toMatch(/Det är inlämnat först när|inte inlämnad förrän|inte inlämnat förrän/)
        expect(text).toContain('eget utrymme')
        expect(text).toContain('e-legitimation')
        expect(text).toContain('Mina sidor')
      }
    }
  })

  it('says it once: not again above an underlag that says so itself', () => {
    expect(panel({ status: SENT_OUT }).text).toContain(sv.income_tax_filing.send_intro)
    expect(panel({ status: SENT_OUT, upload: saved() }).text).not.toContain(sv.income_tax_filing.send_intro)
  })

  it('keeps what can be looked up behind the "?"', () => {
    const { text } = panel({ status: SENT_OUT })
    const behind = help({ status: SENT_OUT })
    for (const key of ['roles', 'send_signers', 'nobody_is_told', 'send_content_ink2', 'send_replace', 'send_audit'] as const) {
      expect(text).not.toContain(sv.income_tax_filing[key])
      expect(behind).toContain(sv.income_tax_filing[key])
      expect(help({ status: SENT_OUT, locale: 'en' })).toContain(en.income_tax_filing[key])
    }
    // Avsnitt 8 d: that the calls are logged, and for how long.
    expect(behind).toContain('Skatteverket loggar varje anrop och sparar loggarna i upp till fem år')
  })

  it('says behind the "?" how often Skatteverket updates the status, whatever it is', () => {
    for (const shown of [{ status: SENT_OUT }, { status: FILED }, { status: null }, { neverChecked: true }]) {
      expect(help(shown)).toContain('uppdaterar statusen en gång per natt.')
      expect(help({ ...shown, locale: 'en' })).toContain('updates the status once a night.')
    }
  })

  it('names no product: a byrå with its own brand shows these texts too', () => {
    for (const texts of [sv.income_tax_filing, en.income_tax_filing]) expect(JSON.stringify(texts)).not.toContain('Accounted')
  })
})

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
    expect(text).not.toContain(sv.income_tax_filing.send_replace)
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
    const english = panel({ upload: saved(), locale: 'en' }).text
    expect(english).toContain('The return is not filed until it is signed.')
    // One date format: 04/05/2026 beside 2026-05-05 would read as another day.
    expect(english).toContain('2026-05-04 12:00')
    expect(panel({ upload: saved({ state: 'filed' }), status: FILED, locale: 'en' }).text).toContain(
      'Skatteverket has received a signed return for the fiscal year.',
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
    expect(failed({ outcome: 'request_refused' })).toContain('inte i deklarationen. Kontakta supporten.')
  })

  it('never says it was not saved when no answer says so: where to look, and that a new one replaces it', () => {
    const unclear = attempt({ outcome: 'unknown', unclear: true, signingUrl: null })
    const upload = { latest: unclear, latestUnclear: unclear }
    for (const shown of [panel({ upload }), panel({ upload: { ...upload, latestUnclear: { ...unclear, state: 'unknown' } }, status: FILED })]) {
      expect(shown.text).toContain(
        'Det är oklart om underlaget som skickades 2026-05-04 12:00 sparades hos Skatteverket. En behörig företrädare ser på Mina sidor om det väntar på underskrift.',
      )
      expect(shown.text).toContain('Ett nytt underlag ersätter ett som redan väntar.')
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
  const SEND = 'Skicka för underskrift'
  const CHECK = 'Hämta status'
  const LOG_IN = 'Logga in med BankID'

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
    expect(text).toContain('Spara dina ändringar innan du skickar.')
    expect(panel().text).not.toContain('Spara dina ändringar')
  })

  it('says what went wrong with the send and with the check, each for itself', () => {
    const refusal = { error: 'Skatteverkets kontroll hittade fel, så inget är sparat.', errors: ['Fält 7011 saknas.'] }
    const { text, nextStep } = panel({ props: { sent: { outcome: { kind: 'refused', refusal }, before: null }, checkFailed: {} } })
    expect(text).toContain('Skatteverkets kontroll hittade fel, så inget är sparat. Fält 7011 saknas.')
    expect(text).toContain('Statusen kunde inte hämtas.')
    // Nothing a login would fix: no way to BankID is offered.
    expect(text).not.toContain(LOG_IN)
    expect(nextStep).toEqual(['Skicka för underskrift'])
  })

  // The connection lasts about ten hours: once it has ended, logging in with
  // BankID is the one thing to do, on the page, and nothing sends past it.
  it('asks for BankID here when the connection has ended, and makes it the one filled button', () => {
    const expired = { error: 'Anslut igen med BankID.', code: 'SESSION_EXPIRED' }
    const { text, links, button, nextStep } = panel({ props: { checkFailed: expired } })
    expect(text).toContain('Anslut igen med BankID.')
    expect(links).toEqual([])
    expect(button(LOG_IN)?.disabled).toBe(false)
    expect(nextStep).toEqual([LOG_IN])
    expect(button(SEND)?.disabled).toBe(false)
    for (const code of ['NOT_CONNECTED', 'REFRESH_EXHAUSTED', 'TOKEN_REVOKED', 'MISSING_SCOPE']) {
      expect(panel({ props: { checkFailed: { error: 'x', code } } }).nextStep).toEqual([LOG_IN])
    }
    expect(panel({ props: { checkFailed: { error: 'x', code: 'SCOPE_NOT_GRANTED', connect: true } } }).nextStep).toEqual([LOG_IN])
    expect(panel({ props: { checkFailed: expired }, locale: 'en' }).button('Log in with BankID')).toBeDefined()
  })

  it('says why a login it came back from did not work, and offers it again', () => {
    const { text, nextStep } = panel({ props: { loginFailed: 'Inloggningen avbröts.' } })
    expect(text).toContain('Inloggningen avbröts.')
    expect(nextStep).toEqual([LOG_IN])
  })

  it('logs in only when it may act and nothing waits to be saved', () => {
    const expired = { error: 'Anslut igen med BankID.', code: 'SESSION_EXPIRED' }
    expect(panel({ props: { checkFailed: expired, unsaved: true } }).button(LOG_IN)?.disabled).toBe(true)
    expect(panel({ props: { checkFailed: expired, locked: true, lockedTitle: 'Du har läsbehörighet.' } }).button(LOG_IN)?.disabled).toBe(true)
    expect(panel({ props: { checkFailed: expired, busy: 'sending' } }).button(LOG_IN)?.disabled).toBe(true)
  })

  it('shows the other way to file beside the send, and where the unsaved figures are', () => {
    const { text, button } = panel({
      props: {
        unsaved: true,
        otherWay: createElement('button', { type: 'button' }, 'Ladda ner SRU-filer'),
        unsavedHint: createElement('button', { type: 'button' }, 'Visa'),
      },
    })
    expect(button('Ladda ner SRU-filer')).toBeDefined()
    expect(text).toContain('Spara dina ändringar innan du skickar. Visa')
  })

  it('says it is unclear when no answer came to the send', () => {
    expect(panel({ props: { sent: { outcome: { kind: 'lost' }, before: null } } }).text).toContain(
      'Inget svar kom tillbaka, så det är oklart om underlaget sparades hos Skatteverket.',
    )
  })

  it('says behind the "?" what each underlag holds and who may sign it', () => {
    const ink3 = help({ form: 'INK3' })
    expect(ink3).toContain('utom punkterna 1.5 och 1.6 om avkastningsskatt')
    expect(ink3).toContain('kan bara en ensam firmatecknare skriva under')
    expect(ink3).not.toContain('SRU')
    const ink2 = help()
    expect(ink2).toContain('Samma som SRU-filen.')
    expect(ink2).not.toContain('särskilda uppgifter')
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
