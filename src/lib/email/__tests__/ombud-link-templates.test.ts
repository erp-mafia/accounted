import { describe, expect, it } from 'vitest'
import { ombudLinkEmail, type OmbudLinkEmailData } from '../ombud-link-templates'

const LINK = 'https://sso.skatteverket.se/ombud?x=1&y=2'
const mail = (over: Partial<OmbudLinkEmailData> = {}) =>
  ombudLinkEmail({
    locale: 'sv',
    requester: 'Kim Holm',
    requesterEmail: 'kim@example.com',
    companyName: 'Testbolaget AB',
    appName: 'Accounted',
    url: LINK,
    lastDay: '2027-01-19',
    ...over,
  })

/** What a reader sees of the HTML. */
const visible = (html: string) =>
  html
    .replace(/<head>[\s\S]*?<\/head>/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim()

const addresses = (text: string) => [...new Set(text.match(/https?:\/\/[^\s"<]+/g) ?? [])]

describe('the mail with the ombud link', () => {
  it('says in Swedish who asks, for which company, what it is about and how long the link holds', () => {
    const { subject, html, text } = mail()
    expect(subject).toBe('Utse Accounted som ombud för Testbolaget AB hos Skatteverket')
    expect(html).toContain('<html lang="sv">')
    for (const body of [visible(html), text]) {
      expect(body).toContain('Kim Holm (kim@example.com) ber dig utse Accounted som ombud för Testbolaget AB hos Skatteverket.')
      expect(body).toContain('signerar där med BankID, som firmatecknare (i enskild firma som ägare)')
      expect(body).toContain('Du behöver inget konto i Accounted.')
      expect(body).toContain('”Skattekonto, bara läsbehörighet” och ”Momsdeklaration, ombud”')
      expect(body).toContain('Länken gäller till 19 jan. 2027.')
      expect(body).toContain('Känner du inte den som frågar, eller väntade du dig inte det här, ska du inte signera.')
    }
  })

  it('says the same in English, with no Swedish left but the names at Skatteverket', () => {
    const { subject, html, text } = mail({ locale: 'en' })
    expect(subject).toBe('Appoint Accounted as ombud for Testbolaget AB at Skatteverket')
    expect(html).toContain('<html lang="en">')
    for (const body of [visible(html), text]) {
      expect(body).toContain('Kim Holm (kim@example.com) asks you to appoint Accounted as ombud (agent) for Testbolaget AB at Skatteverket, the Swedish Tax Agency.')
      expect(body).toContain("sign there with BankID as the company's authorised signatory (the owner of a sole trader business, an enskild firma)")
      expect(body).toContain('You do not need an account in Accounted.')
      expect(body).toContain('The link is valid until 19 Jan 2027.')
      expect(body).toContain('If you do not know the person asking, or did not expect this, do not sign.')
      expect(body).not.toMatch(/Länken|\bDu\b|ber dig|inte signera/)
    }
  })

  it.each(['sv', 'en'] as const)('holds one address, the link: behind the button and in clear text beside it (%s)', (locale) => {
    const { html, text } = mail({ locale })
    expect(html.split('href="https://sso.skatteverket.se/ombud?x=1&amp;y=2"')).toHaveLength(3)
    expect(visible(html)).toContain(LINK)
    expect(addresses(html)).toEqual([LINK.replace('&', '&amp;')])
    expect(addresses(text)).toEqual([LINK])
  })

  it('before the link is made, the same mail with nothing to press', () => {
    const { subject, html, text } = mail({ url: null })
    expect(subject).toBe(mail().subject)
    expect(html).not.toContain('href')
    expect(addresses(html + text)).toEqual([])
    expect(visible(html)).toBe(visible(mail().html).replace(` Länken går till: ${LINK}`, ''))
  })

  it('shows names as text, never as markup', () => {
    const { html } = mail({ requester: '<b>Kim</b>', companyName: '<a href="https://evil.example">Bolaget</a> "AB"', requesterEmail: 'kim+"x"@example.com' })
    expect(html).not.toContain('<b>Kim')
    expect(html).not.toContain('<a href="https://evil')
    expect(html).toContain('&lt;b&gt;Kim&lt;/b&gt;')
    expect(html).toContain('kim+&quot;x&quot;@example.com')
  })
})
