import { describe, expect, it } from 'vitest'
import {
  declarationReminderHtml,
  declarationReminderSubject,
  declarationReminderText,
  type DeclarationReminderMailData,
} from '../lib/declaration-reminder-mail'

const VAT_LINK = 'https://app.accounted.se/oppna/c1?next=%2Freports%2Fvat-declaration'
const AGI_LINK = 'https://app.accounted.se/oppna/c1?next=%2Fsalary'
const CONNECT_LINK = 'https://app.accounted.se/oppna/c1?next=%2Fapi%2Fextensions%2Fext%2Fskatteverket%2Fauthorize'

function data(overrides: Partial<DeclarationReminderMailData> = {}): DeclarationReminderMailData {
  return {
    companyName: 'Bygg & Co AB',
    dueDate: '2027-02-12',
    declarations: ['agi', 'vat'],
    links: { vat: VAT_LINK, agi: AGI_LINK },
    connectUrl: CONNECT_LINK,
    appName: 'Accounted',
    ...overrides,
  }
}

describe('declaration reminder mail', () => {
  it('names what is due, by when, where it is sent from, and links straight to the BankID login that sending needs', () => {
    expect(declarationReminderSubject(data())).toBe(
      'Momsdeklarationen och arbetsgivardeklarationen för Bygg & Co AB ska vara inne 12 februari',
    )
    expect(declarationReminderText(data())).toBe(
      [
        'Momsdeklarationen och arbetsgivardeklarationen för Bygg & Co AB ska vara inne hos Skatteverket senast 12 februari 2027.',
        '',
        `Momsdeklarationen skickas från momssidan: ${VAT_LINK}`,
        `Arbetsgivardeklarationen skickas från lönekörningen: ${AGI_LINK}`,
        '',
        'Din koppling till Skatteverket i Accounted behöver en ny inloggning med BankID innan du kan skicka in därifrån. Inloggningen gäller i ungefär tio timmar, så gör den när du ska skicka in.',
        '',
        `Anslut till Skatteverket med BankID: ${CONNECT_LINK}`,
        '',
        'Har du redan lämnat in båda kan du bortse från det här mejlet. Du får det för att du har kopplat Bygg & Co AB till Skatteverket i Accounted.',
      ].join('\n'),
    )
  })

  it('says only what is due when one declaration is', () => {
    const agiOnly = data({ declarations: ['agi'] })

    expect(declarationReminderSubject(agiOnly)).toBe('Arbetsgivardeklarationen för Bygg & Co AB ska vara inne 12 februari')
    expect(declarationReminderText(agiOnly)).not.toContain('omsdeklaration')
    expect(declarationReminderText(agiOnly)).not.toContain(VAT_LINK)
    expect(declarationReminderHtml(agiOnly)).toContain(`<a href="${AGI_LINK}" style="color: #111;">Öppna lönekörningarna</a>`)
    expect(declarationReminderHtml(agiOnly)).not.toContain('vat-declaration')
    expect(declarationReminderText(agiOnly)).toContain('Har du redan lämnat in den kan du bortse från det här mejlet.')
  })

  it('makes the BankID login the button, right after what it is for, and each declaration a link above it', () => {
    const html = declarationReminderHtml(data())
    const button = html.indexOf('font-weight: 500;">Anslut till Skatteverket med BankID</a>')

    expect(html).toContain(`<a href="${CONNECT_LINK}" style="display: inline-block;`)
    expect(html).toContain(`Momsdeklarationen skickas från momssidan: <a href="${VAT_LINK}" style="color: #111;">Öppna momsdeklarationen</a>`)
    expect(html).toContain(`Arbetsgivardeklarationen skickas från lönekörningen: <a href="${AGI_LINK}" style="color: #111;">Öppna lönekörningarna</a>`)
    expect(button).toBeGreaterThan(html.indexOf('behöver en ny inloggning med BankID'))
    expect(html.indexOf('behöver en ny inloggning med BankID')).toBeGreaterThan(html.indexOf('>Öppna lönekörningarna</a>'))
    // The button's address in clear text, as before.
    expect(html).toContain(`Länken går till: <a href="${CONNECT_LINK}"`)
  })

  it('escapes the company name in the HTML, and uses the brand name', () => {
    const html = declarationReminderHtml(data({ companyName: 'A <b>&</b> B', appName: 'Byrån' }))

    expect(html).toContain('A &lt;b&gt;&amp;&lt;/b&gt; B')
    expect(html).not.toContain('<b>&</b>')
    expect(html).toContain('BYRÅN')
    expect(html).toContain('Din koppling till Skatteverket i Byrån')
  })
})
